import { z } from "zod";
import type { AiProviderId, AiUsageMetadata } from "../types";
import { PromptChannelSchema, SupportedLanguageSchema } from "../prompts/types";

export const PROPOSAL_SCHEMA_VERSION = "v1" as const;
export const PROPOSAL_PROMPT_VERSION = "vya.proposal.v1" as const;

export const APPROVED_PROPOSAL_BLOCK_TYPES = [
  "hero",
  "about",
  "menu",
  "catalogue_grid",
  "gallery",
  "booking_form",
  "pricing",
  "reviews",
  "offers",
  "location_map",
  "contact",
  "faq",
  "footer",
] as const;

export type ApprovedProposalBlockType = (typeof APPROVED_PROPOSAL_BLOCK_TYPES)[number];

export const APPROVED_PROPOSAL_CTA_ACTIONS = [
  "whatsapp_order",
  "enquiry",
  "booking",
  "catalogue",
  "phone_call",
  "custom_link",
] as const;

const HexColorSchema = z
  .string()
  .trim()
  .regex(/^#[0-9A-Fa-f]{6}$/, "Color must be a 6-digit hex code like #0B6E4F");

/**
 * Validated request contract for Vya Proposal Generation (VO-054).
 * Security: Never accepts client-supplied workspaceId, userId, role, or tax/price overrides.
 */
export const ProposalSuppliedFactsSchema = z
  .object({
    businessName: z.string().trim().max(160).optional(),
    city: z.string().trim().max(80).optional(),
    taglineNote: z.string().trim().max(200).optional(),
    keyOfferings: z.array(z.string().trim().min(1).max(120)).max(30).optional(),
    desiredModules: z.array(z.string().trim().min(1).max(64)).max(25).optional(),
    desiredActions: z.array(z.string().trim().min(1).max(64)).max(15).optional(),
    preferredColors: z.array(HexColorSchema).max(4).optional(),
    preferredThemeId: z.string().trim().max(64).optional(),
    timelineNotes: z.string().trim().max(240).optional(),
    validityDays: z.number().int().min(1).max(365).optional(),
    whatsappNumber: z.string().trim().max(32).optional(),
    hasLogo: z.boolean().optional(),
  })
  .strict();

export type ProposalSuppliedFacts = z.input<typeof ProposalSuppliedFactsSchema>;

export const ProposalGenerationRequestSchema = z
  .object({
    businessId: z.string().uuid("Valid businessId UUID is required"),
    locationId: z.string().uuid("Valid locationId UUID is required").optional(),
    nicheSlug: z.string().trim().min(1).max(80).optional(),
    language: SupportedLanguageSchema.optional(),
    channel: PromptChannelSchema.optional().default("app"),
    tone: z
      .enum(["professional", "warm", "vibrant", "minimal", "traditional"])
      .optional()
      .default("warm"),
    targetAudience: z.string().trim().max(400).optional(),
    customerRequirements: z.string().trim().max(1500).optional(),
    suppliedFacts: ProposalSuppliedFactsSchema.optional(),
    includeCatalogueContext: z.boolean().optional().default(true),
    saveDraft: z.boolean().optional().default(false),
    promptVersion: z.string().trim().max(64).optional(),
    personaVersion: z.string().trim().max(64).optional(),
    timeoutMs: z.number().int().min(1000).max(60_000).optional(),
    requestId: z.string().trim().max(80).optional(),
    traceId: z.string().trim().max(80).optional(),
  })
  .strict();

export type ProposalGenerationRequestInput = z.input<typeof ProposalGenerationRequestSchema>;
export type ProposalGenerationRequest = z.infer<typeof ProposalGenerationRequestSchema>;

/**
 * Validated structured sections for BusinessProposalSchema (PRD §5.3 & VO-054).
 */
export const ProposalConfirmedFactSchema = z.object({
  field: z.string().min(1),
  value: z.string().min(1),
  source: z.enum(["confirmed_db", "supplied_onboarding", "tool_grounded"]),
});

export const ProposalPagePlanSchema = z.object({
  slug: z.string().min(1).max(80),
  title: z.string().min(1).max(120),
  purpose: z.string().min(1).max(400),
  sections: z.array(z.enum(APPROVED_PROPOSAL_BLOCK_TYPES)).min(1),
  isRequired: z.boolean(),
});

export const ProposalModuleRecommendationSchema = z.object({
  key: z.string().min(1),
  name: z.string().min(1),
  category: z.string().min(1),
  reason: z.string().min(1),
  enabledByDefault: z.boolean(),
  alreadyEnabled: z.boolean(),
  entitlementIncluded: z.boolean(),
});

export const ProposalCustomerActionSchema = z.object({
  actionKey: z.string().min(1),
  label: z.string().min(1),
  channel: z.enum(["website", "whatsapp", "qr", "phone"]),
  requiresSetup: z.boolean(),
});

export const ProposalDashboardFunctionSchema = z.object({
  moduleKey: z.string().min(1),
  label: z.string().min(1),
  description: z.string().min(1),
});

export const ProposalDesignDirectionSchema = z.object({
  themeId: z.string().min(1),
  colorMode: z.enum(["light", "dark", "auto"]),
  primaryColor: HexColorSchema,
  secondaryColor: HexColorSchema,
  accentColor: HexColorSchema,
  headingFont: z.string().min(1),
  bodyFont: z.string().min(1),
  tone: z.string().min(1),
  rationale: z.string().min(1),
});

const CurrencyCodeSchema = z
  .string()
  .trim()
  .regex(/^[A-Z]{3}$/, "Currency code must be a 3-letter uppercase ISO 4217 code");

export const ProposalGroundedOfferingSchema = z.object({
  itemId: z.string().optional(),
  title: z.string().min(1),
  priceMinor: z.number().int().nonnegative().nullable(),
  currencyCode: CurrencyCodeSchema,
  priceSource: z.enum(["catalogue_db", "unpriced_requires_confirmation"]),
  isAvailable: z.boolean().nullable(),
});

export const ProposalMissingFactSchema = z.object({
  field: z.string().min(1),
  label: z.string().min(1),
  severity: z.enum(["blocking", "recommended"]),
  followUpQuestion: z.string().min(1),
  affectedAreas: z.array(z.string()).min(1),
});

export const ProposalPlanImpactSchema = z.object({
  currentPlanId: z.string().min(1),
  currentPlanName: z.string().min(1),
  recommendedPlanId: z.string().min(1),
  recommendedPlanName: z.string().min(1),
  upgradeRequired: z.boolean(),
  missingFeatures: z.array(z.string()),
  capacityWarnings: z.array(z.string()),
  recommendedPlanMonthlyMinor: z.number().int().nonnegative(),
  currencyCode: CurrencyCodeSchema,
  isPricingHypothesis: z.literal(true),
  explanation: z.string().min(1),
});

export const ProposalSetupDependencySchema = z.object({
  key: z.string().min(1),
  category: z.enum(["payments", "domain", "whatsapp", "tax_kyc", "catalogue", "profile"]),
  title: z.string().min(1),
  description: z.string().min(1),
  blockingForPublish: z.boolean(),
  required: z.boolean(),
});

export const BusinessProposalSchema = z.object({
  schemaVersion: z.literal(PROPOSAL_SCHEMA_VERSION),
  status: z.literal("draft_pending_review"),
  requiresUserReview: z.literal(true),
  isIssuedDocument: z.literal(false),
  businessId: z.string().uuid(),
  workspaceId: z.string().uuid(),
  title: z.string().min(1).max(160),
  tagline: z.string().min(1).max(220),
  summary: z.string().min(1).max(1000),
  businessIntroduction: z.string().min(1).max(1000),
  confirmedFactsUsed: z.array(ProposalConfirmedFactSchema),
  pages: z.array(ProposalPagePlanSchema).min(1),
  modules: z.array(ProposalModuleRecommendationSchema).min(1),
  actions: z.object({
    customerActions: z.array(ProposalCustomerActionSchema).min(1),
    dashboardFunctions: z.array(ProposalDashboardFunctionSchema).min(1),
  }),
  designDirection: ProposalDesignDirectionSchema,
  groundedOfferings: z.array(ProposalGroundedOfferingSchema),
  taxAndTermsNote: z.object({
    gstRegistered: z.boolean().nullable(),
    taxScheme: z.string().nullable(),
    taxRateSource: z.literal("server_tax_engine_only"),
    paymentTermsNote: z.string().min(1),
    unconfirmedPricingOrTaxCount: z.number().int().nonnegative(),
  }),
  missingFacts: z.array(ProposalMissingFactSchema),
  planImpact: ProposalPlanImpactSchema,
  setupDependencies: z.array(ProposalSetupDependencySchema),
  timelineNote: z.string().optional(),
  validityDays: z.number().int().min(1).max(365).optional(),
  assumptionsAndExclusions: z.array(z.string()),
  reviewActions: z
    .array(z.enum(["confirm_build", "edit_fields", "ask_vya_to_modify", "save_draft"]))
    .min(1),
  nextSteps: z.array(z.string()).min(1),
});

export type BusinessProposal = z.infer<typeof BusinessProposalSchema>;

export interface ProposalGenerationResult {
  readonly proposal: BusinessProposal;
  readonly provider: AiProviderId;
  readonly model: string;
  readonly usage: AiUsageMetadata;
  readonly latencyMs: number;
  readonly fallbackTriggered: boolean;
  readonly attempts: number;
  readonly piiRedacted: boolean;
  readonly promptVersion: string;
  readonly personaVersion: string;
  readonly promptFingerprint: string;
  readonly requestId: string;
  readonly traceId: string;
  readonly persistedDraftId?: string;
}

export interface PersistedProposalDraftRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly businessId: string;
  readonly createdByUserId: string;
  readonly proposal: BusinessProposal;
  readonly promptVersion: string;
  readonly personaVersion: string;
  readonly promptFingerprint: string;
  readonly createdAt: string;
}
