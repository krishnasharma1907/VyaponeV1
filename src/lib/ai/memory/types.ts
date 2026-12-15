import { z } from "zod";
import {
  AddressFormSchema,
  PromptChannelSchema,
  SupportedLanguageSchema,
  type PromptChannel,
} from "../prompts/types";
import type { EffectiveOrchestratorRole } from "../orchestrator/types";

export const MEMORY_SCHEMA_VERSION = "v1" as const;
export const MAX_MEMORY_KEY_CHARS = 80;
export const MAX_MEMORY_LABEL_CHARS = 120;
export const MAX_MEMORY_VALUE_CHARS = 500;
export const MAX_MEMORY_SUMMARY_CHARS = 1200;
export const MAX_RETRIEVED_MEMORIES = 8;
export const MAX_MEMORY_CONTEXT_CHARS = 1800;

export const MEMORY_CATEGORIES = [
  "shop_profile",
  "brand_preference",
  "product_service_note",
  "business_policy",
  "terminology",
  "website_preference",
  "operational_fact",
  "customer_pattern",
  "conversation_summary",
] as const;

export type MemoryCategory = (typeof MEMORY_CATEGORIES)[number];

export const MEMORY_PROVENANCE_SOURCES = [
  "confirmed_db",
  "explicit_user_confirmed",
  "user_unverified",
  "temporary_context",
  "ai_inferred",
  "nightly_job",
] as const;

export type MemoryProvenance = (typeof MEMORY_PROVENANCE_SOURCES)[number];

export const MEMORY_VERIFICATION_STATUSES = ["verified", "awaiting_approval", "rejected"] as const;
export type MemoryVerificationStatus = (typeof MEMORY_VERIFICATION_STATUSES)[number];

export const MEMORY_LIFECYCLE_STATUSES = ["active", "archived", "deleted", "expired"] as const;
export type MemoryLifecycleStatus = (typeof MEMORY_LIFECYCLE_STATUSES)[number];

export const MEMORY_APPROVAL_SOURCES = [
  "explicit_user_ui",
  "verified_db_sync",
  "ai_output",
  "tool_result",
  "none",
] as const;
export type MemoryApprovalSource = (typeof MEMORY_APPROVAL_SOURCES)[number];

/**
 * Editable structured preferences belonging to PRD §6.9 Shop Profile layer.
 * Never includes statutory tax rates, live prices, stock counts, or raw credentials.
 */
export const ShopProfilePreferencesSchema = z
  .object({
    addressForm: AddressFormSchema.optional(),
    preferredLanguage: SupportedLanguageSchema.optional(),
    preferredTone: z.enum(["warm", "concise", "formal", "friendly"]).optional(),
    ownerPreferredName: z.string().trim().min(1).max(80).optional(),
    deliveryAreaSummary: z.string().trim().max(240).optional(),
    paymentMethodsNote: z.string().trim().max(240).optional(),
    keyPolicies: z.string().trim().max(400).optional(),
    terminologyNotes: z.string().trim().max(240).optional(),
    websiteDesignPreference: z.string().trim().max(240).optional(),
  })
  .strict();

export type ShopProfilePreferences = z.infer<typeof ShopProfilePreferencesSchema>;

export interface BusinessMemoryRecord {
  readonly id: string;
  readonly schemaVersion: typeof MEMORY_SCHEMA_VERSION;
  readonly workspaceId: string;
  readonly businessId: string;
  readonly locationId: string | null;
  readonly category: MemoryCategory;
  readonly factKey: string;
  readonly label: string;
  readonly valueText: string;
  readonly structuredValue?: Record<string, string | boolean | number> | null;
  readonly tags?: readonly string[];
  readonly provenance: MemoryProvenance;
  readonly verificationStatus: MemoryVerificationStatus;
  readonly approvalSource: MemoryApprovalSource;
  readonly lifecycleStatus: MemoryLifecycleStatus;
  readonly confidenceScore: number;
  readonly version: number;
  readonly conflictWithMemoryIds?: readonly string[];
  readonly conflictNote?: string;
  readonly createdByUserId: string;
  readonly updatedByUserId: string;
  readonly approvedByUserId?: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastVerifiedAt?: string | null;
  readonly expiresAt?: string | null;
  readonly deletedAt?: string | null;
}

export const CaptureMemoryCandidateInputSchema = z
  .object({
    businessId: z.string().uuid("Valid businessId UUID is required"),
    locationId: z.string().uuid().optional().nullable(),
    category: z.enum(MEMORY_CATEGORIES),
    factKey: z.string().trim().min(2).max(MAX_MEMORY_KEY_CHARS),
    label: z.string().trim().min(2).max(MAX_MEMORY_LABEL_CHARS),
    valueText: z.string().trim().min(2).max(MAX_MEMORY_VALUE_CHARS),
    structuredValue: z
      .record(z.string().max(48), z.union([z.string().max(160), z.boolean(), z.number()]))
      .optional()
      .nullable(),
    tags: z.array(z.string().trim().min(1).max(32)).max(8).optional(),
    provenance: z.enum(MEMORY_PROVENANCE_SOURCES),
    approvalSource: z.enum(MEMORY_APPROVAL_SOURCES).optional().default("none"),
    explicitlyApprovedByUser: z.boolean().optional().default(false),
    expiresInDays: z.number().int().min(1).max(3650).optional().nullable(),
    expectedVersion: z.number().int().positive().optional(),
    requestId: z.string().trim().max(80).optional(),
    traceId: z.string().trim().max(80).optional(),
  })
  .strict();

export type CaptureMemoryCandidateInput = z.input<typeof CaptureMemoryCandidateInputSchema>;

export const UpsertShopProfileInputSchema = z
  .object({
    businessId: z.string().uuid("Valid businessId UUID is required"),
    preferences: ShopProfilePreferencesSchema,
    approvalSource: z.enum(MEMORY_APPROVAL_SOURCES).optional().default("explicit_user_ui"),
    expectedVersion: z.number().int().positive().optional(),
    requestId: z.string().trim().max(80).optional(),
    traceId: z.string().trim().max(80).optional(),
  })
  .strict();

export type UpsertShopProfileInput = z.input<typeof UpsertShopProfileInputSchema>;

export const ApproveMemoryInputSchema = z
  .object({
    businessId: z.string().uuid("Valid businessId UUID is required"),
    memoryId: z.string().trim().min(1).max(120),
    decision: z.enum(["approve", "reject"]),
    approvalSource: z.enum(MEMORY_APPROVAL_SOURCES),
    expectedVersion: z.number().int().positive().optional(),
    requestId: z.string().trim().max(80).optional(),
    traceId: z.string().trim().max(80).optional(),
  })
  .strict();

export type ApproveMemoryInput = z.input<typeof ApproveMemoryInputSchema>;

export const UpdateMemoryInputSchema = z
  .object({
    businessId: z.string().uuid("Valid businessId UUID is required"),
    memoryId: z.string().trim().min(1).max(120),
    label: z.string().trim().min(2).max(MAX_MEMORY_LABEL_CHARS).optional(),
    valueText: z.string().trim().min(2).max(MAX_MEMORY_VALUE_CHARS).optional(),
    tags: z.array(z.string().trim().min(1).max(32)).max(8).optional(),
    expiresInDays: z.number().int().min(1).max(3650).optional().nullable(),
    approvalSource: z.enum(MEMORY_APPROVAL_SOURCES).optional().default("explicit_user_ui"),
    expectedVersion: z.number().int().positive().optional(),
    requestId: z.string().trim().max(80).optional(),
    traceId: z.string().trim().max(80).optional(),
  })
  .strict();

export type UpdateMemoryInput = z.input<typeof UpdateMemoryInputSchema>;

export const DeleteMemoryInputSchema = z
  .object({
    businessId: z.string().uuid("Valid businessId UUID is required"),
    memoryId: z.string().trim().min(1).max(120),
    reason: z.string().trim().max(200).optional(),
    requestId: z.string().trim().max(80).optional(),
    traceId: z.string().trim().max(80).optional(),
  })
  .strict();

export type DeleteMemoryInput = z.input<typeof DeleteMemoryInputSchema>;

export const RetrieveMemoryContextInputSchema = z
  .object({
    businessId: z.string().uuid("Valid businessId UUID is required"),
    query: z.string().trim().max(1000).default(""),
    channel: PromptChannelSchema.default("app"),
    maxItems: z.number().int().min(1).max(MAX_RETRIEVED_MEMORIES).default(MAX_RETRIEVED_MEMORIES),
    maxChars: z
      .number()
      .int()
      .min(200)
      .max(MAX_MEMORY_CONTEXT_CHARS)
      .default(MAX_MEMORY_CONTEXT_CHARS),
  })
  .strict();

export type RetrieveMemoryContextInput = z.input<typeof RetrieveMemoryContextInputSchema>;

export interface RetrievedMemoryEntry {
  readonly category: MemoryCategory;
  readonly factKey: string;
  readonly label: string;
  readonly valueText: string;
  readonly provenance: MemoryProvenance;
  readonly relevanceScore: number;
  readonly lastVerifiedAt: string | null;
}

export interface SafeMemoryRetrievalResult {
  readonly businessId: string;
  readonly workspaceId: string;
  readonly channel: PromptChannel;
  readonly effectiveRole: EffectiveOrchestratorRole;
  readonly shopProfile: ShopProfilePreferences | null;
  readonly items: readonly RetrievedMemoryEntry[];
  readonly excludedStaleOrConflictingCount: number;
  readonly excludedPendingOrIneligibleCount: number;
  readonly totalChars: number;
  readonly fencedMemoryBlock: string | null;
  readonly precedenceNotice: string;
  readonly fallbackUsed: boolean;
}

export interface MemoryInspectionSummary {
  readonly businessId: string;
  readonly workspaceId: string;
  readonly shopProfile: ShopProfilePreferences | null;
  readonly shopProfileVersion: number | null;
  readonly shopProfileUpdatedAt: string | null;
  readonly memories: readonly BusinessMemoryRecord[];
  readonly persistenceAvailable: boolean;
  readonly statusMessage?: string;
}

export interface MemoryActionResult<T> {
  readonly success: boolean;
  readonly data?: T;
  readonly error?: string;
  readonly code?: string;
}
