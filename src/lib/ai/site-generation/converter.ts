import { sanitizeSecretText } from "../errors";
import { deepRedactPii } from "../privacy";
import { sanitizeContextVariable } from "../prompts/sanitizer";
import { computeProposalIntegrityHash } from "./hash";
import { CANONICAL_THEMES } from "@/lib/websites/defaults";
import {
  approvedBlockTypeSchema,
  hexColorSchema,
  websiteConfigurationSchema,
} from "@/lib/websites/schemas";
import type {
  ApprovedBlockType,
  PageConfig,
  SectionConfig,
  ThemeConfig,
  WebsiteConfiguration,
} from "@/lib/websites/types";
import type {
  ConvertProposalContext,
  ProposalConversionIssue,
  ProposalToWebsiteConversionResult,
} from "./types";

const CODE_MARKUP_RE = /<\s*script\b|javascript:|on[a-z]+\s*=|<iframe\b/i;

function sanitizeWebsiteCopy(raw: string | null | undefined, maxLength: number): string {
  if (!raw || typeof raw !== "string") {
    return "";
  }
  const noSecret = sanitizeSecretText(raw);
  const noPii = deepRedactPii(noSecret).data;
  return sanitizeContextVariable(noPii, maxLength, { redactPersonalData: true });
}

function normalizePageSlug(rawSlug: string, index: number): string {
  const cleaned = rawSlug
    .trim()
    .toLowerCase()
    .replace(/^\/+/, "")
    .replace(/[^a-z0-9/_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-/]+|[-/]+$/g, "");

  if (index === 0 && (!cleaned || cleaned === "home" || cleaned === "index")) {
    return "/";
  }
  if (!cleaned) {
    return index === 0 ? "/" : `/page-${index + 1}`;
  }
  return `/${cleaned}`;
}

function normalizeSubdomain(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned.length >= 3 ? cleaned.slice(0, 63) : "vyapone-store";
}

function buildSectionId(pageIdx: number, secIdx: number, blockType: ApprovedBlockType): string {
  return `sec_p${pageIdx + 1}_${secIdx + 1}_${blockType}`.slice(0, 64);
}

export { computeProposalIntegrityHash };

/**
 * Deterministically translates an approved `BusinessProposal` into a strict VO-040/VO-041
 * `WebsiteConfiguration`, validating every block, theme token, module capability, and media ID.
 * Never invents prices, tax rates, or unverified facts, and never leaves an invalid config.
 */
export function convertApprovedProposalToWebsiteConfig(
  ctx: ConvertProposalContext,
): ProposalToWebsiteConversionResult {
  const issues: ProposalConversionIssue[] = [];
  const warnings: string[] = [];
  const skippedIncompatibleModules: string[] = [];

  if (ctx.proposal.businessId !== ctx.businessId) {
    return {
      ok: false,
      code: "TENANT_MISMATCH",
      message: "Proposal businessId does not match target authorized business",
      recoverableIssues: [
        {
          path: "proposal.businessId",
          message: "Proposal belongs to a different business tenant",
          suggestion: "Generate a fresh proposal for the currently selected business",
        },
      ],
    };
  }

  // Validate against raw code / script injection inside proposal strings
  const serializedCheck = JSON.stringify({
    title: ctx.proposal.title,
    tagline: ctx.proposal.tagline,
    summary: ctx.proposal.summary,
    intro: ctx.proposal.businessIntroduction,
    pages: ctx.proposal.pages,
  });
  if (CODE_MARKUP_RE.test(serializedCheck)) {
    return {
      ok: false,
      code: "UNSAFE_CONTENT_DETECTED",
      message: "Proposal contains disallowed script tags or executable URI markup",
      recoverableIssues: [
        {
          path: "proposal",
          message: "Inline HTML/script markup is strictly prohibited",
          suggestion: "Edit or regenerate the proposal using plain text descriptions",
        },
      ],
    };
  }

  // Evaluate theme & design direction strictly against VO-040 hex & preset contracts
  const baseTheme =
    CANONICAL_THEMES[ctx.proposal.designDirection.themeId] ?? CANONICAL_THEMES["emerald-marigold"];

  const primaryOk = hexColorSchema.safeParse(ctx.proposal.designDirection.primaryColor);
  const accentOk = hexColorSchema.safeParse(ctx.proposal.designDirection.accentColor);
  const secondaryOk = hexColorSchema.safeParse(ctx.proposal.designDirection.secondaryColor);

  const theme: ThemeConfig = {
    themeId: baseTheme.themeId,
    colorMode: ctx.proposal.designDirection.colorMode ?? "light",
    colors: {
      primary: primaryOk.success ? primaryOk.data : baseTheme.colors.primary,
      accent: accentOk.success ? accentOk.data : baseTheme.colors.accent,
      secondary: secondaryOk.success ? secondaryOk.data : baseTheme.colors.secondary,
      background: baseTheme.colors.background,
      surface: baseTheme.colors.surface,
      text: baseTheme.colors.text,
      muted: baseTheme.colors.muted,
    },
    fonts: {
      heading:
        sanitizeWebsiteCopy(ctx.proposal.designDirection.headingFont, 80) ||
        baseTheme.fonts.heading,
      body: sanitizeWebsiteCopy(ctx.proposal.designDirection.bodyFont, 80) || baseTheme.fonts.body,
    },
    radii: baseTheme.radii,
  };

  // Check module compatibility against business/platform state
  const modulesMap: WebsiteConfiguration["modules"] = {
    website_engine: { enabled: true },
  };
  const enabledModuleKeys = new Set<string>(["website_engine"]);

  for (const mod of ctx.proposal.modules) {
    const platformAllows =
      !ctx.availablePlatformModuleKeys ||
      ctx.availablePlatformModuleKeys.size === 0 ||
      ctx.availablePlatformModuleKeys.has(mod.key);

    const businessEnables =
      !ctx.enabledBusinessModuleKeys ||
      ctx.enabledBusinessModuleKeys.size === 0 ||
      ctx.enabledBusinessModuleKeys.has(mod.key) ||
      mod.alreadyEnabled ||
      mod.enabledByDefault;

    const entitlementAllows = mod.entitlementIncluded;

    if (!platformAllows || !entitlementAllows) {
      skippedIncompatibleModules.push(mod.key);
      warnings.push(
        `Module '${mod.name}' (${mod.key}) requires plan entitlement or platform activation and was left disabled in draft.`,
      );
      modulesMap[mod.key] = { enabled: false };
      continue;
    }

    const active = businessEnables;
    modulesMap[mod.key] = { enabled: active };
    if (active) {
      enabledModuleKeys.add(mod.key);
    }
  }

  const safeBusinessTitle = sanitizeWebsiteCopy(ctx.businessName, 120) || "VyapOne Business Store";
  const safeTagline =
    sanitizeWebsiteCopy(ctx.proposal.tagline, 240) ||
    sanitizeWebsiteCopy(ctx.description, 240) ||
    "Quality local products & services";
  const safeIntro =
    sanitizeWebsiteCopy(ctx.proposal.businessIntroduction, 2800) ||
    `${safeBusinessTitle} serves local customers with verified offerings.`;

  const whatsappEnabled = Boolean(ctx.whatsappNumber);
  const phoneEnabled = Boolean(ctx.primaryPhone || ctx.whatsappNumber);
  const galleryImages = (ctx.mediaReferences?.galleryImageMediaIds ?? []).map((mediaId, i) => ({
    mediaId,
    altText: `${safeBusinessTitle} showcase image ${i + 1}`,
  }));

  const appliedBlocksSet = new Set<ApprovedBlockType>();
  const usedSlugs = new Set<string>();
  const pages: PageConfig[] = [];

  for (let pIdx = 0; pIdx < ctx.proposal.pages.length; pIdx++) {
    const p = ctx.proposal.pages[pIdx];
    if (!p) continue;

    let slug = normalizePageSlug(p.slug, pIdx);
    if (usedSlugs.has(slug)) {
      slug = slug === "/" ? `/page-${pIdx + 1}` : `${slug}-${pIdx + 1}`;
    }
    usedSlugs.add(slug);

    const sections: SectionConfig[] = [];
    for (let sIdx = 0; sIdx < p.sections.length; sIdx++) {
      const rawBlock = p.sections[sIdx];
      const blockCheck = approvedBlockTypeSchema.safeParse(rawBlock);
      if (!blockCheck.success) {
        issues.push({
          path: `proposal.pages[${pIdx}].sections[${sIdx}]`,
          message: `Unapproved block type '${String(rawBlock)}' is not allowed`,
          suggestion:
            "Replace with one of the 13 canonical VyapOne blocks (e.g. hero, catalogue_grid, contact)",
        });
        continue;
      }

      const blockType = blockCheck.data;

      // Enforce module compatibility for interactive appointment booking
      if (blockType === "booking_form" && !enabledModuleKeys.has("appointments")) {
        if (skippedIncompatibleModules.includes("appointments")) {
          warnings.push(
            `Skipped 'booking_form' section on page '${slug}' because 'appointments' module is not entitled/enabled.`,
          );
          continue;
        }
      }

      const props = buildValidatedBlockProps({
        blockType,
        businessTitle: safeBusinessTitle,
        tagline: safeTagline,
        intro: safeIntro,
        phoneEnabled,
        whatsappEnabled,
        hasConfirmedLocation: ctx.hasConfirmedLocation ?? true,
        heroImageMediaId: ctx.mediaReferences?.heroImageMediaId,
        aboutImageMediaId: ctx.mediaReferences?.aboutImageMediaId,
        galleryImages,
        missingFactsWarnings: ctx.proposal.missingFacts.map((m) => m.label),
      });

      appliedBlocksSet.add(blockType);
      sections.push({
        id: buildSectionId(pIdx, sIdx, blockType),
        type: blockType,
        isEnabled: true,
        props,
      });
    }

    if (sections.length === 0) {
      issues.push({
        path: `proposal.pages[${pIdx}].sections`,
        message: `Page '${p.title}' has zero valid approved sections after compatibility checks`,
        suggestion:
          "Ensure the page includes at least one approved block such as 'hero' or 'about'",
      });
      continue;
    }

    pages.push({
      id: `page_${pIdx + 1}_${slug === "/" ? "home" : slug.replace(/[^a-z0-9]+/gi, "_")}`.slice(
        0,
        64,
      ),
      slug,
      title: sanitizeWebsiteCopy(p.title, 100) || `Page ${pIdx + 1}`,
      isPublished: true,
      seo: {
        title: `${safeBusinessTitle} — ${sanitizeWebsiteCopy(p.title, 40)}`.slice(0, 70),
        metaDescription: sanitizeWebsiteCopy(p.purpose, 155) || safeTagline.slice(0, 155),
      },
      sections,
    });
  }

  if (issues.length > 0 || pages.length === 0) {
    return {
      ok: false,
      code: "PROPOSAL_CONVERSION_FAILED",
      message: "Proposal contains invalid blocks or incomplete page definitions",
      recoverableIssues:
        issues.length > 0
          ? issues
          : [
              {
                path: "proposal.pages",
                message: "No valid pages could be converted",
                suggestion: "Add at least one page with approved sections to the proposal",
              },
            ],
    };
  }

  const locale =
    ctx.preferredLanguage && ctx.preferredLanguage.length >= 2
      ? ctx.preferredLanguage.slice(0, 10)
      : "en";

  const candidateConfig: WebsiteConfiguration = {
    schemaVersion: "v1",
    siteId: ctx.siteId,
    businessId: ctx.businessId,
    presetId: ctx.proposal.confirmedFactsUsed.find((f) => f.field === "niche")?.value
      ? `${ctx.proposal.confirmedFactsUsed.find((f) => f.field === "niche")?.value}.v1`
      : undefined,
    metadata: {
      title: safeBusinessTitle,
      description: safeTagline.slice(0, 300),
      subdomain: normalizeSubdomain(ctx.subdomain),
      primaryDomain: null,
      faviconMediaId: ctx.mediaReferences?.faviconMediaId ?? null,
      defaultLocale: locale,
      supportedLocales: locale === "en" ? ["en", "hi"] : [locale, "en"],
    },
    theme,
    header: {
      logoMediaId: ctx.mediaReferences?.logoMediaId,
      logoText: safeBusinessTitle.slice(0, 80),
      navLinks: pages.slice(0, 6).map((pg) => ({
        label: pg.title.slice(0, 40),
        href: pg.slug,
      })),
      cta: whatsappEnabled
        ? { label: "Order on WhatsApp", action: "whatsapp_order" }
        : { label: "Enquire Now", action: "enquiry" },
    },
    footer: {
      copyright: `© ${new Date().getFullYear()} ${safeBusinessTitle}`.slice(0, 120),
      showPoweredBy: true,
      ...(whatsappEnabled && ctx.whatsappNumber
        ? {
            socialLinks: [
              {
                platform: "whatsapp" as const,
                url: `https://wa.me/${ctx.whatsappNumber.replace(/[^0-9]/g, "")}`,
              },
            ],
          }
        : {}),
    },
    pages,
    modules: modulesMap,
  };

  const schemaValidation = websiteConfigurationSchema.safeParse(candidateConfig);
  if (!schemaValidation.success) {
    return {
      ok: false,
      code: "WEBSITE_CONFIG_VALIDATION_FAILED",
      message: "Converted website configuration failed canonical VO-040 schema validation",
      recoverableIssues: schemaValidation.error.issues.map((iss) => ({
        path: iss.path.join(".") || "configuration",
        message: iss.message,
        suggestion: "Review the corresponding proposal field and retry draft generation",
      })),
    };
  }

  const referencedMediaIds = Array.from(
    new Set(
      [
        ctx.mediaReferences?.logoMediaId,
        ctx.mediaReferences?.heroImageMediaId,
        ctx.mediaReferences?.aboutImageMediaId,
        ctx.mediaReferences?.faviconMediaId,
        ...(ctx.mediaReferences?.galleryImageMediaIds ?? []),
      ].filter((id): id is string => Boolean(id)),
    ),
  );

  return {
    ok: true,
    configuration: schemaValidation.data,
    warnings,
    appliedBlockTypes: Array.from(appliedBlocksSet),
    referencedMediaIds,
    skippedIncompatibleModules,
  };
}

function buildValidatedBlockProps(params: {
  blockType: ApprovedBlockType;
  businessTitle: string;
  tagline: string;
  intro: string;
  phoneEnabled: boolean;
  whatsappEnabled: boolean;
  hasConfirmedLocation: boolean;
  heroImageMediaId?: string;
  aboutImageMediaId?: string;
  galleryImages: Array<{ mediaId: string; altText: string }>;
  missingFactsWarnings: string[];
}): Record<string, unknown> {
  switch (params.blockType) {
    case "hero":
      return {
        title: params.businessTitle.slice(0, 120),
        subtitle: params.tagline.slice(0, 255),
        ...(params.heroImageMediaId ? { imageMediaId: params.heroImageMediaId } : {}),
        cta: params.whatsappEnabled
          ? { label: "Order on WhatsApp", action: "whatsapp_order" }
          : { label: "Enquire Now", action: "enquiry" },
      };

    case "about":
      return {
        title: `About ${params.businessTitle}`.slice(0, 100),
        story: params.intro.slice(0, 3000),
        ...(params.aboutImageMediaId ? { imageMediaId: params.aboutImageMediaId } : {}),
      };

    case "menu":
      return {
        title: "Our Menu",
        source: "catalogue",
      };

    case "catalogue_grid":
      return {
        title: "Our Products & Services",
        source: "catalogue",
        columns: 3,
        featuredOnly: false,
      };

    case "pricing":
      return {
        title: "Pricing",
        source: "catalogue",
      };

    case "gallery":
      return {
        title: "Gallery",
        images: params.galleryImages,
        columns: 3,
      };

    case "booking_form":
      return {
        title: "Book Appointment",
        requirePhone: true,
        notice: "Booking request subject to store confirmation.",
      };

    case "reviews":
      return {
        title: "Customer Reviews",
        source: "verified_reviews",
      };

    case "offers":
      return {
        title: "Current Offers",
        offers: [],
      };

    case "location_map":
      return {
        title: "Visit Our Store",
        addressRef: "business.primary_location",
        showTimings: true,
        showMap: params.hasConfirmedLocation,
      };

    case "contact":
      return {
        title: "Contact Us",
        showPhone: params.phoneEnabled,
        showWhatsapp: params.whatsappEnabled,
        showEmail: false,
        enableForm: true,
      };

    case "faq":
      return {
        title: "Frequently Asked Questions",
        items:
          params.missingFactsWarnings.length > 0
            ? [
                {
                  question: `How can I contact ${params.businessTitle}?`,
                  answer: "Use the contact form or WhatsApp option shown on this page.",
                },
              ]
            : [],
      };

    case "footer":
      return {
        copyright: `© ${new Date().getFullYear()} ${params.businessTitle}`.slice(0, 120),
        showPoweredBy: true,
      };
  }
}
