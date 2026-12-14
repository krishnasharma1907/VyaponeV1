import type { SupabaseClient } from "@supabase/supabase-js";
import { CANONICAL_MODULES, DEFAULT_NICHE_MANIFESTS } from "@/lib/niches/constants";
import { PLANS, normalizePlanId } from "@/lib/plans/constants";
import { resolveWorkspacePlan } from "@/lib/plans/service";
import { PlanEntitlementError, type PlanDefinition, type PlanId } from "@/lib/plans/types";
import type { Database } from "@/lib/supabase/types";
import { CANONICAL_THEMES } from "@/lib/websites/defaults";
import { AiInvalidRequestError, sanitizeSecretText } from "../errors";
import type { AuthorizedConversationActor } from "../orchestrator/types";
import { deepRedactPii } from "../privacy";
import { sanitizeContextVariable } from "../prompts/sanitizer";
import type { ReadOnlyToolRegistry } from "../tools/registry";
import type {
  GetBusinessProfileOutput,
  SearchCatalogueOutput,
  ToolExecutionContext,
} from "../tools/types";
import type { SitePlanJobResult } from "../types";
import {
  APPROVED_PROPOSAL_BLOCK_TYPES,
  BusinessProposalSchema,
  PROPOSAL_SCHEMA_VERSION,
  type ApprovedProposalBlockType,
  type BusinessProposal,
  type ProposalGenerationRequest,
} from "./types";

const HEX_COLOR_RE = /^#[0-9A-Fa-f]{6}$/;

const APPROVED_BLOCK_SET = new Set<string>(APPROVED_PROPOSAL_BLOCK_TYPES);

/**
 * Known legacy block names emitted by the deterministic mock site_plan adapter
 * mapped strictly to canonical VyapOne approved block IDs (`PRD §15.3`).
 * Any other unknown or unapproved block name (e.g. `custom_iframe_widget`, `script_widget`)
 * is rejected cleanly rather than silently mapped.
 */
const CANONICAL_MOCK_BLOCK_ALIASES: Record<string, ApprovedProposalBlockType> = {
  offerings: "offers",
  product_grid: "catalogue_grid",
  pricing_table: "pricing",
};

const CODE_OR_SCRIPT_PATTERN = /<\s*script\b|javascript:|import\s+React\b|<style\b/i;

const UNEXECUTED_CLAIM_PATTERNS: readonly RegExp[] = [
  /\b(?:site|website)\s+(?:has been|is now|was)\s+published\b/i,
  /\binvoice\s+(?:has been|was)\s+(?:issued|created)\b/i,
  /\bpayment\s+(?:has been|was)\s+collected\b/i,
  /\bwhatsapp\s+(?:broadcast|message)\s+(?:has been|was)\s+sent\b/i,
];

export interface GroundedProposalFacts {
  readonly businessId: string;
  readonly workspaceId: string;
  readonly businessName: string;
  readonly nicheSlug: string;
  readonly city: string;
  readonly language: string;
  readonly currencyCode: string;
  readonly timingsSummary: string;
  readonly gstRegistered: boolean | null;
  readonly taxScheme: string | null;
  readonly profile: GetBusinessProfileOutput;
  readonly catalogueItems: SearchCatalogueOutput["items"];
  readonly currentPlan: PlanDefinition;
  readonly recommendedPlan: PlanDefinition;
  readonly upgradeRequired: boolean;
  readonly missingFeatures: string[];
  readonly capacityWarnings: string[];
  readonly modules: BusinessProposal["modules"];
  readonly customerActions: BusinessProposal["actions"]["customerActions"];
  readonly dashboardFunctions: BusinessProposal["actions"]["dashboardFunctions"];
  readonly missingFacts: BusinessProposal["missingFacts"];
  readonly setupDependencies: BusinessProposal["setupDependencies"];
  readonly confirmedFactsUsed: BusinessProposal["confirmedFactsUsed"];
}

const PLAN_UPGRADE_ORDER: readonly PlanId[] = ["starter", "growth", "agency", "scale"];

export async function collectGroundedProposalFacts(params: {
  supabase: SupabaseClient<Database>;
  actor: AuthorizedConversationActor;
  request: ProposalGenerationRequest;
  toolRegistry: ReadOnlyToolRegistry;
  requestId: string;
  traceId: string;
  skipSupabaseSessionAssertion?: boolean;
}): Promise<GroundedProposalFacts> {
  const { supabase, actor, request, toolRegistry, requestId, traceId } = params;

  const toolCtx: ToolExecutionContext = {
    userId: actor.userId,
    workspaceId: actor.workspaceId,
    businessId: actor.businessId,
    effectiveRole: actor.effectiveRole,
    locationId: request.locationId ?? actor.locationId,
    channel: request.channel,
    requestId,
    traceId,
    supabase,
    skipSupabaseSessionAssertion: params.skipSupabaseSessionAssertion,
  };

  const profileRes = await toolRegistry.execute(
    "get_business_profile",
    { includeLocations: true, includeEnabledServices: true },
    toolCtx,
  );

  if (!profileRes.ok) {
    throw new AiInvalidRequestError(profileRes.message, "mock", {
      code: profileRes.code,
      statusCode: profileRes.statusCode,
    });
  }

  const profile = profileRes.data as GetBusinessProfileOutput;

  let catalogueItems: SearchCatalogueOutput["items"] = [];
  if (request.includeCatalogueContext !== false) {
    const catRes = await toolRegistry.execute(
      "search_catalogue",
      { availableOnly: true, limit: 25, offset: 0 },
      toolCtx,
    );
    if (catRes.ok) {
      catalogueItems = (catRes.data as SearchCatalogueOutput).items;
    }
  }

  // Query non-public tax registration flags strictly server-side
  let gstRegistered: boolean | null = null;
  let taxScheme: string | null = null;
  const { data: bizTaxRow } = await supabase
    .from("businesses")
    .select("gst_number, tax_scheme")
    .eq("id", actor.businessId)
    .maybeSingle();

  if (bizTaxRow) {
    gstRegistered = Boolean(bizTaxRow.gst_number && bizTaxRow.gst_number.trim().length > 0);
    taxScheme = bizTaxRow.tax_scheme ?? null;
  }

  // Resolve authoritative workspace subscription & entitlements
  let currentPlan: PlanDefinition = PLANS[normalizePlanId(actor.planId)];
  try {
    const resolved = await resolveWorkspacePlan(supabase, actor.workspaceId);
    currentPlan = resolved.plan;
  } catch (err) {
    if (err instanceof PlanEntitlementError) {
      if (err.code === "INVALID_PLAN_IDENTIFIER") {
        throw err;
      }
      if (!params.skipSupabaseSessionAssertion) {
        throw err;
      }
    } else {
      throw err;
    }
  }

  const resolvedBusinessName =
    request.suppliedFacts?.businessName?.trim() || profile.tradeName || actor.businessName;
  const resolvedNicheSlug =
    request.nicheSlug?.trim() || actor.niche || profile.category || "other_business";
  const resolvedCity =
    request.suppliedFacts?.city?.trim() || profile.locations?.[0]?.city || actor.city || "India";
  const resolvedLanguage = request.language ?? actor.preferredLanguage ?? profile.preferredLanguage;

  const manifest =
    DEFAULT_NICHE_MANIFESTS[resolvedNicheSlug] ?? DEFAULT_NICHE_MANIFESTS["other_business"];
  const enabledKeys = new Set<string>(profile.enabledModules ?? []);
  const desiredKeys = new Set<string>([
    ...(manifest?.modules?.defaultEnabled ?? [
      "website_engine",
      "catalogue_services",
      "enquiries_leads",
    ]),
    ...(request.suppliedFacts?.desiredModules ?? []),
  ]);

  const moduleCatalogMap = new Map(CANONICAL_MODULES.map((m) => [m.key, m]));
  const modules: BusinessProposal["modules"] = [];
  const missingFeatures: string[] = [];

  for (const key of desiredKeys) {
    const modDef = moduleCatalogMap.get(key);
    if (!modDef) {
      continue;
    }
    const entitlementIncluded = modDef.entitlementFeatureKey
      ? Boolean(currentPlan.features[modDef.entitlementFeatureKey])
      : true;
    if (!entitlementIncluded && modDef.entitlementFeatureKey) {
      missingFeatures.push(modDef.entitlementFeatureKey);
    }
    modules.push({
      key: modDef.key,
      name: modDef.name,
      category: modDef.category,
      reason: modDef.description,
      enabledByDefault: Boolean(manifest?.modules?.defaultEnabled.includes(key)),
      alreadyEnabled: enabledKeys.has(modDef.key) || enabledKeys.has(modDef.name),
      entitlementIncluded,
    });
  }

  if (modules.length === 0) {
    const core = CANONICAL_MODULES[0];
    if (core) {
      modules.push({
        key: core.key,
        name: core.name,
        category: core.category,
        reason: core.description,
        enabledByDefault: true,
        alreadyEnabled: false,
        entitlementIncluded: true,
      });
    }
  }

  // Determine lowest plan tier satisfying all recommended modules
  let recommendedPlan: PlanDefinition = currentPlan;
  if (missingFeatures.length > 0) {
    for (const candidateId of PLAN_UPGRADE_ORDER) {
      const candidate = PLANS[candidateId];
      const satisfiesAll = modules.every((m) => {
        const def = moduleCatalogMap.get(m.key);
        return def?.entitlementFeatureKey
          ? Boolean(candidate.features[def.entitlementFeatureKey])
          : true;
      });
      if (satisfiesAll) {
        recommendedPlan = candidate;
        break;
      }
    }
  }

  const upgradeRequired = recommendedPlan.id !== currentPlan.id && missingFeatures.length > 0;

  const capacityWarnings: string[] = [];
  const locationCount = profile.locations?.length ?? 0;
  if (locationCount > currentPlan.capacities.locations_per_business) {
    capacityWarnings.push(
      `Business has ${locationCount} location(s), exceeding ${currentPlan.name} capacity (${currentPlan.capacities.locations_per_business})`,
    );
  }
  if (catalogueItems.length >= currentPlan.capacities.catalogue_items_per_business) {
    capacityWarnings.push(
      `Catalogue reaches ${catalogueItems.length} items against ${currentPlan.name} limit (${currentPlan.capacities.catalogue_items_per_business})`,
    );
  }

  const customerActions = buildCustomerActions({
    modules,
    hasWhatsapp: Boolean(
      profile.publicContact.whatsappConfigured || request.suppliedFacts?.whatsappNumber,
    ),
    desiredActions: request.suppliedFacts?.desiredActions,
  });

  const dashboardFunctions = modules.map((m) => ({
    moduleKey: m.key,
    label: m.name,
    description: m.reason,
  }));

  const missingFacts = evaluateMissingFacts({
    profile,
    catalogueCount: catalogueItems.length,
    suppliedFacts: request.suppliedFacts,
    modules,
    gstRegistered,
  });

  const setupDependencies = evaluateSetupDependencies({
    profile,
    catalogueCount: catalogueItems.length,
    modules,
    gstRegistered,
    upgradeRequired,
    recommendedPlanName: recommendedPlan.name,
  });

  const confirmedFactsUsed: BusinessProposal["confirmedFactsUsed"] = [
    { field: "businessName", value: resolvedBusinessName, source: "confirmed_db" },
    { field: "niche", value: resolvedNicheSlug, source: "confirmed_db" },
    { field: "city", value: resolvedCity, source: "confirmed_db" },
    { field: "currencyCode", value: profile.currencyCode || "INR", source: "confirmed_db" },
  ];

  if (catalogueItems.length > 0) {
    confirmedFactsUsed.push({
      field: "catalogueCount",
      value: `${catalogueItems.length} available item(s) loaded via read-only tool`,
      source: "tool_grounded",
    });
  }

  if (request.suppliedFacts?.keyOfferings && request.suppliedFacts.keyOfferings.length > 0) {
    confirmedFactsUsed.push({
      field: "suppliedOfferings",
      value: `${request.suppliedFacts.keyOfferings.length} supplied offering(s)`,
      source: "supplied_onboarding",
    });
  }

  const timingsSummary =
    Object.keys(profile.timings).length > 0
      ? JSON.stringify(profile.timings)
      : "No confirmed store timings yet";

  return {
    businessId: actor.businessId,
    workspaceId: actor.workspaceId,
    businessName: resolvedBusinessName,
    nicheSlug: resolvedNicheSlug,
    city: resolvedCity,
    language: resolvedLanguage,
    currencyCode: (profile.currencyCode || "INR").trim().toUpperCase(),
    timingsSummary,
    gstRegistered,
    taxScheme,
    profile,
    catalogueItems,
    currentPlan,
    recommendedPlan,
    upgradeRequired,
    missingFeatures,
    capacityWarnings,
    modules,
    customerActions,
    dashboardFunctions,
    missingFacts,
    setupDependencies,
    confirmedFactsUsed,
  };
}

function buildCustomerActions(params: {
  modules: BusinessProposal["modules"];
  hasWhatsapp: boolean;
  desiredActions?: readonly string[];
}): BusinessProposal["actions"]["customerActions"] {
  const keys = new Set(params.modules.map((m) => m.key));
  const actions: BusinessProposal["actions"]["customerActions"] = [
    {
      actionKey: "view_catalogue",
      label: "Browse Offerings & Confirmed Prices",
      channel: "website",
      requiresSetup: false,
    },
  ];

  if (keys.has("orders") || params.desiredActions?.includes("whatsapp_order")) {
    actions.push({
      actionKey: "whatsapp_order",
      label: "Order / Enquire via WhatsApp",
      channel: "whatsapp",
      requiresSetup: !params.hasWhatsapp,
    });
  }

  if (keys.has("appointments") || params.desiredActions?.includes("booking")) {
    actions.push({
      actionKey: "booking_request",
      label: "Request Appointment / Booking Slot",
      channel: "website",
      requiresSetup: false,
    });
  }

  if (keys.has("enquiries_leads") || actions.length < 2) {
    actions.push({
      actionKey: "submit_enquiry",
      label: "Send Customer Enquiry",
      channel: "website",
      requiresSetup: false,
    });
  }

  if (keys.has("qr_management")) {
    actions.push({
      actionKey: "scan_store_qr",
      label: "Scan Storefront QR Code",
      channel: "qr",
      requiresSetup: false,
    });
  }

  return actions;
}

function evaluateMissingFacts(params: {
  profile: GetBusinessProfileOutput;
  catalogueCount: number;
  suppliedFacts?: ProposalGenerationRequest["suppliedFacts"];
  modules: BusinessProposal["modules"];
  gstRegistered: boolean | null;
}): BusinessProposal["missingFacts"] {
  const missing: BusinessProposal["missingFacts"] = [];
  const hasWhatsapp = Boolean(
    params.profile.publicContact.whatsappConfigured || params.suppliedFacts?.whatsappNumber,
  );
  const hasPhone = Boolean(params.profile.publicContact.phoneMasked || hasWhatsapp);

  if (!hasPhone) {
    missing.push({
      field: "contact_phone",
      label: "Business Phone / WhatsApp Number",
      severity: "blocking",
      followUpQuestion:
        "Customers ko order ya call ke liye kaunsa phone/WhatsApp number dikhana hai?",
      affectedAreas: ["contact", "whatsapp_order"],
    });
  }

  if ((params.profile.locations?.length ?? 0) === 0 && !params.suppliedFacts?.city) {
    missing.push({
      field: "primary_location",
      label: "Store Address & City",
      severity: "recommended",
      followUpQuestion: "Aapki dukaan ka poora pata aur city kya hai?",
      affectedAreas: ["location_map", "contact"],
    });
  }

  if (params.catalogueCount === 0 && (params.suppliedFacts?.keyOfferings?.length ?? 0) === 0) {
    missing.push({
      field: "catalogue_items",
      label: "Confirmed Products or Services",
      severity: "blocking",
      followUpQuestion:
        "Website par dikhane ke liye kam se kam 3 mukhya products ya services batayein.",
      affectedAreas: ["catalogue_grid", "pricing"],
    });
  }

  if (!params.profile.description) {
    missing.push({
      field: "description",
      label: "Business Story / Description",
      severity: "recommended",
      followUpQuestion: "Apne business ke baare mein 1-2 line batayein jo grahakon ko dikhe.",
      affectedAreas: ["about"],
    });
  }

  const wantsBilling = params.modules.some(
    (m) => m.key === "gst_billing" || m.key === "udhaar_balances",
  );
  if (wantsBilling && params.gstRegistered === false) {
    missing.push({
      field: "gst_number",
      label: "GSTIN Statutory Registration",
      severity: "recommended",
      followUpQuestion:
        "Kya aapke paas GSTIN hai? Billing se pehle Settings mein verify karna hoga.",
      affectedAreas: ["gst_billing"],
    });
  }

  return missing;
}

function evaluateSetupDependencies(params: {
  profile: GetBusinessProfileOutput;
  catalogueCount: number;
  modules: BusinessProposal["modules"];
  gstRegistered: boolean | null;
  upgradeRequired: boolean;
  recommendedPlanName: string;
}): BusinessProposal["setupDependencies"] {
  const deps: BusinessProposal["setupDependencies"] = [];
  const moduleKeys = new Set(params.modules.map((m) => m.key));

  if (params.upgradeRequired) {
    deps.push({
      key: "plan_upgrade",
      category: "profile",
      title: `Upgrade workspace plan to ${params.recommendedPlanName}`,
      description: `Selected operational modules require ${params.recommendedPlanName} entitlements before live activation.`,
      blockingForPublish: false,
      required: true,
    });
  }

  if (params.catalogueCount === 0) {
    deps.push({
      key: "catalogue_confirmation",
      category: "catalogue",
      title: "Add & confirm catalogue prices in INR minor units",
      description:
        "Server-side product prices must be confirmed before online ordering is enabled.",
      blockingForPublish: true,
      required: true,
    });
  }

  if (
    !params.profile.publicContact.whatsappConfigured &&
    (moduleKeys.has("customer_broadcasts") || moduleKeys.has("whatsapp_layer"))
  ) {
    deps.push({
      key: "whatsapp_bsp_onboarding",
      category: "whatsapp",
      title: "Connect WhatsApp Business number & opt-in templates",
      description: "Requires Business WhatsApp onboarding and customer opt-in compliance.",
      blockingForPublish: false,
      required: true,
    });
  }

  if (moduleKeys.has("orders") || moduleKeys.has("gst_billing")) {
    deps.push({
      key: "payment_gateway_kyc",
      category: "payments",
      title: "Configure merchant UPI / payment gateway verification",
      description: "Verified payment status requires trusted webhook or staff confirmation.",
      blockingForPublish: false,
      required: true,
    });
  }

  if (params.gstRegistered === false && moduleKeys.has("gst_billing")) {
    deps.push({
      key: "gst_kyc",
      category: "tax_kyc",
      title: "Confirm GSTIN & HSN/SAC rates in Settings",
      description: "Statutory GST is calculated strictly on the server after tax verification.",
      blockingForPublish: false,
      required: false,
    });
  }

  return deps;
}

function cleanSafeText(raw: string, maxLength: number): string {
  const secretScrubbed = sanitizeSecretText(raw);
  const piiRedacted = deepRedactPii(secretScrubbed).data;
  return sanitizeContextVariable(piiRedacted, maxLength, { redactPersonalData: true });
}

function assertNoCodeOrFalseActionClaims(text: string): void {
  if (CODE_OR_SCRIPT_PATTERN.test(text)) {
    throw new AiInvalidRequestError(
      "Generated proposal text contained disallowed raw code or script markup",
      "mock",
    );
  }
  for (const pattern of UNEXECUTED_CLAIM_PATTERNS) {
    if (pattern.test(text)) {
      throw new AiInvalidRequestError(
        "Generated proposal falsely claimed an unexecuted business action occurred",
        "mock",
      );
    }
  }
}

export function reconcileAndValidateProposal(params: {
  aiResult: SitePlanJobResult;
  grounded: GroundedProposalFacts;
  request: ProposalGenerationRequest;
}): BusinessProposal {
  const { aiResult, grounded, request } = params;

  if (!aiResult || !Array.isArray(aiResult.pages) || aiResult.pages.length === 0) {
    throw new AiInvalidRequestError("AI Gateway did not return any proposed website pages", "mock");
  }

  // Validate and map page sections strictly against canonical 13 approved blocks
  const pages: BusinessProposal["pages"] = aiResult.pages.map((page, index) => {
    const rawSections = Array.isArray(page.suggestedSections) ? page.suggestedSections : [];
    if (rawSections.length === 0) {
      throw new AiInvalidRequestError(
        `Proposed page '${page.slug || index}' lacks required website sections`,
        "mock",
      );
    }

    const mappedSections: ApprovedProposalBlockType[] = rawSections.map((sec) => {
      const normalized = sec.trim().toLowerCase();
      if (APPROVED_BLOCK_SET.has(normalized)) {
        return normalized as ApprovedProposalBlockType;
      }
      const mockAlias = CANONICAL_MOCK_BLOCK_ALIASES[normalized];
      if (mockAlias) {
        return mockAlias;
      }
      throw new AiInvalidRequestError(
        `Generated proposal references unapproved block type '${sanitizeSecretText(sec)}'`,
        "mock",
      );
    });

    const cleanTitle = cleanSafeText(page.title || `Page ${index + 1}`, 120);
    const cleanPurpose = cleanSafeText(page.description || `Structured ${cleanTitle} page`, 400);
    assertNoCodeOrFalseActionClaims(cleanTitle);
    assertNoCodeOrFalseActionClaims(cleanPurpose);

    return {
      slug: sanitizeContextVariable(page.slug || `page-${index + 1}`, 80)
        .toLowerCase()
        .replace(/[^a-z0-9-_]/g, "-"),
      title: cleanTitle,
      purpose: cleanPurpose,
      sections: mappedSections,
      isRequired: index === 0 || mappedSections.includes("hero"),
    };
  });

  const cleanTagline = cleanSafeText(
    aiResult.tagline || `${grounded.businessName} — Digital Storefront Draft`,
    220,
  );
  const cleanRationale = cleanSafeText(
    aiResult.rationale || "Prepared from confirmed business facts pending owner review.",
    1000,
  );
  assertNoCodeOrFalseActionClaims(cleanTagline);
  assertNoCodeOrFalseActionClaims(cleanRationale);

  // Resolve visual design direction grounded in approved VyapOne themes
  const themePreset =
    (request.suppliedFacts?.preferredThemeId &&
      CANONICAL_THEMES[request.suppliedFacts.preferredThemeId]) ||
    (request.tone === "warm" || request.tone === "traditional"
      ? CANONICAL_THEMES["warm-terracotta"]
      : CANONICAL_THEMES["emerald-marigold"]) ||
    CANONICAL_THEMES["emerald-marigold"];

  const primaryColor = HEX_COLOR_RE.test(aiResult.primaryColorRecommendation)
    ? aiResult.primaryColorRecommendation
    : themePreset.colors.primary;
  const secondaryColor = HEX_COLOR_RE.test(aiResult.secondaryColorRecommendation)
    ? aiResult.secondaryColorRecommendation
    : (themePreset.colors.secondary ?? themePreset.colors.accent);
  const accentColor = themePreset.colors.accent;

  // Ground offerings strictly in server DB catalogue items (never AI-invented prices!)
  const groundedOfferings: BusinessProposal["groundedOfferings"] = grounded.catalogueItems.map(
    (item) => ({
      itemId: item.id,
      title: cleanSafeText(item.title, 120),
      priceMinor: Math.max(0, Math.trunc(item.priceMinor)),
      currencyCode: item.currencyCode || grounded.currencyCode,
      priceSource: "catalogue_db" as const,
      isAvailable: item.isAvailable,
    }),
  );

  const dbTitleSet = new Set(groundedOfferings.map((o) => o.title.toLowerCase()));
  for (const supplied of request.suppliedFacts?.keyOfferings ?? []) {
    const cleanTitle = cleanSafeText(supplied, 120);
    if (cleanTitle && !dbTitleSet.has(cleanTitle.toLowerCase())) {
      groundedOfferings.push({
        title: cleanTitle,
        priceMinor: null,
        currencyCode: grounded.currencyCode,
        priceSource: "unpriced_requires_confirmation",
        isAvailable: null,
      });
    }
  }

  const unpricedCount = groundedOfferings.filter(
    (o) => o.priceSource === "unpriced_requires_confirmation",
  ).length;

  const proposalCandidate: BusinessProposal = {
    schemaVersion: PROPOSAL_SCHEMA_VERSION,
    status: "draft_pending_review",
    requiresUserReview: true,
    isIssuedDocument: false,
    businessId: grounded.businessId,
    workspaceId: grounded.workspaceId,
    title: cleanSafeText(`${grounded.businessName} — Pre-Build System Proposal`, 160),
    tagline: cleanTagline,
    summary: cleanRationale,
    businessIntroduction: cleanSafeText(
      grounded.profile.description ||
        `${grounded.businessName} (${grounded.nicheSlug}) serving customers in ${grounded.city}.`,
      1000,
    ),
    confirmedFactsUsed: grounded.confirmedFactsUsed,
    pages,
    modules: grounded.modules,
    actions: {
      customerActions: grounded.customerActions,
      dashboardFunctions: grounded.dashboardFunctions,
    },
    designDirection: {
      themeId: themePreset.themeId,
      colorMode: themePreset.colorMode,
      primaryColor,
      secondaryColor,
      accentColor,
      headingFont: themePreset.fonts.heading,
      bodyFont: themePreset.fonts.body,
      tone: request.tone,
      rationale: cleanRationale,
    },
    groundedOfferings,
    taxAndTermsNote: {
      gstRegistered: grounded.gstRegistered,
      taxScheme: grounded.taxScheme,
      taxRateSource: "server_tax_engine_only",
      paymentTermsNote:
        "All product prices, discounts, statutory GST rates, and payment statuses remain server-owned facts; nothing is issued or charged until confirmed.",
      unconfirmedPricingOrTaxCount: unpricedCount + (grounded.gstRegistered === false ? 1 : 0),
    },
    missingFacts: grounded.missingFacts,
    planImpact: {
      currentPlanId: grounded.currentPlan.id,
      currentPlanName: grounded.currentPlan.name,
      recommendedPlanId: grounded.recommendedPlan.id,
      recommendedPlanName: grounded.recommendedPlan.name,
      upgradeRequired: grounded.upgradeRequired,
      missingFeatures: grounded.missingFeatures,
      capacityWarnings: grounded.capacityWarnings,
      recommendedPlanMonthlyMinor: grounded.recommendedPlan.priceMonthlyMinor,
      currencyCode: grounded.recommendedPlan.currencyCode,
      isPricingHypothesis: true,
      explanation: grounded.upgradeRequired
        ? `Upgrade from ${grounded.currentPlan.name} to ${grounded.recommendedPlan.name} is suggested to unlock: ${grounded.missingFeatures.join(", ")}.`
        : `All proposed features fit cleanly within your active ${grounded.currentPlan.name} plan.`,
    },
    setupDependencies: grounded.setupDependencies,
    ...(request.suppliedFacts?.timelineNotes
      ? { timelineNote: cleanSafeText(request.suppliedFacts.timelineNotes, 240) }
      : {}),
    ...(request.suppliedFacts?.validityDays !== undefined
      ? { validityDays: request.suppliedFacts.validityDays }
      : {}),
    assumptionsAndExclusions: [
      "This is an unconfirmed draft proposal pending explicit user review ('Looks good, build it' or manual edits).",
      "No website draft has been built, published, billed, or messaged to customers yet.",
    ],
    reviewActions: ["confirm_build", "edit_fields", "ask_vya_to_modify", "save_draft"],
    nextSteps: [
      "Review pages, modules, design direction, and missing facts above.",
      "Tap 'Looks good, build it' to generate a private editable website draft, or tap 'Make changes' / ask Vya to adjust.",
    ],
  };

  const validated = BusinessProposalSchema.safeParse(proposalCandidate);
  if (!validated.success) {
    const issue = validated.error.issues[0];
    throw new AiInvalidRequestError(
      `Generated proposal failed schema validation: ${issue?.path.join(".") || "proposal"} ${
        issue?.message ?? "invalid structure"
      }`,
      "mock",
    );
  }

  return validated.data;
}
