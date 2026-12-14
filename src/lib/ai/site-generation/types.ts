import { z } from "zod";
import { BusinessProposalSchema, type BusinessProposal } from "../proposals/types";
import type {
  ApprovedBlockType,
  SiteRow,
  SiteVersionRow,
  WebsiteConfiguration,
} from "@/lib/websites/types";

export const SITE_GENERATION_SCHEMA_VERSION = "v1" as const;

export const ProposalMediaReferencesSchema = z
  .object({
    logoMediaId: z.string().uuid("Invalid logoMediaId UUID").optional(),
    heroImageMediaId: z.string().uuid("Invalid heroImageMediaId UUID").optional(),
    aboutImageMediaId: z.string().uuid("Invalid aboutImageMediaId UUID").optional(),
    galleryImageMediaIds: z
      .array(z.string().uuid("Invalid gallery image mediaId UUID"))
      .max(20)
      .optional(),
    faviconMediaId: z.string().uuid("Invalid faviconMediaId UUID").optional(),
  })
  .strict();

export type ProposalMediaReferences = z.input<typeof ProposalMediaReferencesSchema>;

export const ProposalApprovalSchema = z
  .object({
    approvedByUser: z.boolean(),
    rejected: z.boolean().optional().default(false),
    approvalSource: z.enum(["explicit_user_ui", "ai_output", "tool_result", "auto"]),
    approvedProposalHash: z.string().trim().min(8, "Approved proposal hash is required").max(128),
    pendingActionId: z.string().trim().min(1).max(120).optional(),
  })
  .strict();

export type ProposalApprovalInput = z.input<typeof ProposalApprovalSchema>;

export const ProposalSiteGenerationRequestSchema = z
  .object({
    businessId: z.string().uuid("Valid businessId UUID required"),
    siteId: z.string().uuid("Valid siteId UUID required"),
    expectedBaseVersionNumber: z.number().int().positive().nullable(),
    proposal: BusinessProposalSchema,
    proposalApproval: ProposalApprovalSchema,
    mediaReferences: ProposalMediaReferencesSchema.optional(),
    changeSummary: z.string().trim().max(255).optional(),
    idempotencyKey: z.string().trim().min(4, "Idempotency key is required").max(128),
    requestId: z.string().trim().max(80).optional(),
    traceId: z.string().trim().max(80).optional(),
  })
  .strict();

export type ProposalSiteGenerationRequestInput = z.input<
  typeof ProposalSiteGenerationRequestSchema
>;
export type ProposalSiteGenerationRequest = z.infer<typeof ProposalSiteGenerationRequestSchema>;

export interface ProposalConversionIssue {
  readonly path: string;
  readonly message: string;
  readonly suggestion: string;
}

export type ProposalToWebsiteConversionResult =
  | {
      readonly ok: true;
      readonly configuration: WebsiteConfiguration;
      readonly warnings: readonly string[];
      readonly appliedBlockTypes: readonly ApprovedBlockType[];
      readonly referencedMediaIds: readonly string[];
      readonly skippedIncompatibleModules: readonly string[];
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
      readonly recoverableIssues: readonly ProposalConversionIssue[];
    };

export interface GenerateSiteDraftFromProposalResult {
  readonly status: "draft_created";
  readonly isPublished: false;
  readonly site: SiteRow;
  readonly version: SiteVersionRow;
  readonly configuration: WebsiteConfiguration;
  readonly warnings: readonly string[];
  readonly skippedIncompatibleModules: readonly string[];
  readonly proposalHash: string;
  readonly idempotencyKey: string;
  readonly deduplicated: boolean;
  readonly requestId: string;
  readonly traceId: string;
  readonly editorRoute: "/dashboard/website";
}

export interface ConvertProposalContext {
  readonly siteId: string;
  readonly businessId: string;
  readonly businessName: string;
  readonly subdomain: string;
  readonly description?: string | null;
  readonly preferredLanguage?: string;
  readonly primaryPhone?: string | null;
  readonly whatsappNumber?: string | null;
  readonly hasConfirmedLocation?: boolean;
  readonly enabledBusinessModuleKeys?: ReadonlySet<string>;
  readonly availablePlatformModuleKeys?: ReadonlySet<string>;
  readonly mediaReferences?: ProposalMediaReferences;
  readonly proposal: BusinessProposal;
}
