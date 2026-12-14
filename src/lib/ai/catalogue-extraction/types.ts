import { z } from "zod";
import { PromptChannelSchema, SupportedLanguageSchema } from "../prompts/types";
import type { AiProviderId, AiUsageMetadata } from "../types";

export const CATALOGUE_EXTRACTION_SCHEMA_VERSION = "v1" as const;
export const CATALOGUE_EXTRACTION_PROMPT_VERSION = "vya.catalogue_extract.v1" as const;

export const SUPPORTED_EXTRACTION_IMAGE_MIMES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/heic",
] as const;

export const SUPPORTED_EXTRACTION_DOCUMENT_MIMES = ["application/pdf", "text/csv"] as const;

export const ALL_SUPPORTED_EXTRACTION_MIMES = [
  ...SUPPORTED_EXTRACTION_IMAGE_MIMES,
  ...SUPPORTED_EXTRACTION_DOCUMENT_MIMES,
] as const;

export type SupportedExtractionMime = (typeof ALL_SUPPORTED_EXTRACTION_MIMES)[number];

export const MAX_EXTRACTION_FILE_BYTES = 10 * 1024 * 1024; // 10 MB
export const MAX_EXTRACTION_IMAGE_WIDTH = 4096;
export const MAX_EXTRACTION_IMAGE_HEIGHT = 4096;
export const MAX_EXTRACTION_PDF_PAGES = 10;
export const MAX_EXTRACTION_BATCH_FILES = 5;

export const CurrencyCodeSchema = z
  .string()
  .trim()
  .regex(/^[A-Z]{3}$/, "Currency code must be a 3-letter uppercase ISO 4217 code");

export const ExtractionTypeSchema = z.enum([
  "menu",
  "price_list",
  "visiting_card",
  "bill_receipt",
  "general_text",
]);
export type CatalogueExtractionKind = z.infer<typeof ExtractionTypeSchema>;

export const FieldVerificationStatusSchema = z.enum([
  "extracted",
  "partial",
  "ambiguous",
  "missing",
  "requires_confirmation",
]);
export type FieldVerificationStatus = z.infer<typeof FieldVerificationStatusSchema>;

export const ExtractedPriceTypeSchema = z.enum([
  "selling_price",
  "mrp",
  "wholesale_price",
  "purchase_cost",
  "unspecified",
]);
export type ExtractedPriceType = z.infer<typeof ExtractedPriceTypeSchema>;

export function createExtractedFieldSchema<T extends z.ZodTypeAny>(valueSchema: T) {
  return z.object({
    value: valueSchema.nullable(),
    status: FieldVerificationStatusSchema,
    confidence: z.number().min(0).max(1),
    sourceEvidence: z.string().max(240).optional(),
    reason: z.string().max(240).optional(),
  });
}

export const ExtractedCatalogueDraftItemSchema = z.object({
  tempItemId: z.string().min(1),
  reviewStatus: z.enum(["pending_review", "confirmed", "edited", "rejected"]),
  title: createExtractedFieldSchema(z.string().min(1).max(160)),
  description: createExtractedFieldSchema(z.string().max(600)),
  category: createExtractedFieldSchema(z.string().max(80)),
  brand: createExtractedFieldSchema(z.string().max(80)),
  sku: createExtractedFieldSchema(z.string().max(64)),
  barcode: createExtractedFieldSchema(z.string().max(64)),
  unit: createExtractedFieldSchema(z.string().max(40)),
  variant: createExtractedFieldSchema(z.string().max(80)),
  packSize: createExtractedFieldSchema(z.string().max(60)),
  sellingPriceMinor: createExtractedFieldSchema(z.number().int().nonnegative()),
  mrpMinor: createExtractedFieldSchema(z.number().int().nonnegative()),
  priceType: ExtractedPriceTypeSchema,
  currencyCode: CurrencyCodeSchema,
  isAvailable: createExtractedFieldSchema(z.boolean()),
  attributes: z.record(z.string(), z.string()),
  unconfirmedOrFlaggedFields: z.array(z.string()),
  prohibitedClaimsStripped: z.boolean(),
  sourceFileIndex: z.number().int().nonnegative(),
});

export type ExtractedCatalogueDraftItem = z.infer<typeof ExtractedCatalogueDraftItemSchema>;

export const DirectExtractionUploadSchema = z
  .object({
    filename: z.string().trim().min(1, "Filename is required").max(160),
    declaredMimeType: z.string().trim().min(1).max(120),
    base64Content: z.string().min(1, "File content cannot be empty"),
    documentRole: z
      .enum(["product_photo", "product_label", "price_list", "catalogue_pdf", "menu_board"])
      .optional()
      .default("menu_board"),
  })
  .strict();

export type DirectExtractionUpload = z.input<typeof DirectExtractionUploadSchema>;

/**
 * Validated request contract for Vya Photo/Document-to-Catalogue Extraction (VO-055).
 * Security: Never trusts client userId, role, workspaceId, or declared MIME types alone.
 */
export const CatalogueExtractionRequestSchema = z
  .object({
    businessId: z.string().uuid("Valid businessId UUID is required"),
    locationId: z.string().uuid("Valid locationId UUID is required").optional(),
    mediaIds: z
      .array(z.string().uuid("Each mediaId must be a valid UUID"))
      .min(1)
      .max(MAX_EXTRACTION_BATCH_FILES)
      .optional(),
    files: z.array(DirectExtractionUploadSchema).min(1).max(MAX_EXTRACTION_BATCH_FILES).optional(),
    extractionType: ExtractionTypeSchema.optional().default("menu"),
    currencyCode: CurrencyCodeSchema.optional(),
    language: SupportedLanguageSchema.optional(),
    channel: PromptChannelSchema.optional().default("app"),
    targetFields: z.array(z.string().trim().min(1).max(50)).max(20).optional(),
    saveDraft: z.boolean().optional().default(false),
    promptVersion: z.string().trim().max(64).optional(),
    personaVersion: z.string().trim().max(64).optional(),
    timeoutMs: z.number().int().min(1000).max(60_000).optional(),
    requestId: z.string().trim().max(80).optional(),
    traceId: z.string().trim().max(80).optional(),
  })
  .strict()
  .refine((val) => (val.mediaIds?.length ?? 0) > 0 || (val.files?.length ?? 0) > 0, {
    message: "Either mediaIds or direct upload files must be provided",
    path: ["files"],
  });

export type CatalogueExtractionRequestInput = z.input<typeof CatalogueExtractionRequestSchema>;
export type CatalogueExtractionRequest = z.infer<typeof CatalogueExtractionRequestSchema>;

export const ExtractionSourceProvenanceSchema = z.object({
  sourceIndex: z.number().int().nonnegative(),
  mediaId: z.string().optional(),
  filename: z.string(),
  detectedMimeType: z.string(),
  sizeBytes: z.number().int().positive(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  pageCount: z.number().int().positive().optional(),
});

export const CatalogueExtractionDraftResultSchema = z.object({
  schemaVersion: z.literal(CATALOGUE_EXTRACTION_SCHEMA_VERSION),
  draftStatus: z.literal("draft_pending_human_review"),
  requiresHumanReview: z.literal(true),
  liveCatalogueMutated: z.literal(false),
  businessId: z.string().uuid(),
  workspaceId: z.string().uuid(),
  extractionType: ExtractionTypeSchema,
  items: z.array(ExtractedCatalogueDraftItemSchema),
  summary: z.object({
    totalItemsExtracted: z.number().int().nonnegative(),
    highConfidenceItemCount: z.number().int().nonnegative(),
    itemsRequiringConfirmationCount: z.number().int().nonnegative(),
    flaggedAmbiguitiesCount: z.number().int().nonnegative(),
    rawTranscriptRedacted: z.string(),
    unconfirmedWarnings: z.array(z.string()),
  }),
  provenance: z.array(ExtractionSourceProvenanceSchema).min(1),
  reviewActions: z
    .array(
      z.enum(["confirm_item", "edit_item", "reject_item", "apply_confirmed_via_pending_action"]),
    )
    .min(1),
  provider: z.enum(["anthropic", "gemini", "mock"]) as z.ZodType<AiProviderId>,
  model: z.string(),
  usage: z.object({
    promptTokens: z.number().int().nonnegative(),
    completionTokens: z.number().int().nonnegative(),
    totalTokens: z.number().int().nonnegative(),
    costMicroRupees: z.number().int().nonnegative(),
  }) as z.ZodType<AiUsageMetadata>,
  latencyMs: z.number().int().nonnegative(),
  fallbackTriggered: z.boolean(),
  attempts: z.number().int().positive(),
  piiRedacted: z.boolean(),
  promptVersion: z.string(),
  personaVersion: z.string(),
  promptFingerprint: z.string(),
  requestId: z.string(),
  traceId: z.string(),
  persistedDraftId: z.string().optional(),
});

export type CatalogueExtractionDraftResult = z.infer<typeof CatalogueExtractionDraftResultSchema>;

export interface PersistedExtractionDraftRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly businessId: string;
  readonly createdByUserId: string;
  readonly draft: CatalogueExtractionDraftResult;
  readonly createdAt: string;
}

export const ReviewItemEditInputSchema = z
  .object({
    tempItemId: z.string().min(1),
    action: z.enum(["confirm", "edit", "reject"]),
    editedTitle: z.string().trim().min(1).max(160).optional(),
    editedSellingPriceMinor: z.number().int().nonnegative().nullable().optional(),
    editedDescription: z.string().trim().max(600).optional(),
    editedCategory: z.string().trim().max(80).optional(),
    editedUnit: z.string().trim().max(40).optional(),
  })
  .strict();

export type ReviewItemEditInput = z.input<typeof ReviewItemEditInputSchema>;
