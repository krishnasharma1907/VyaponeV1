import { z } from "zod";
import type { BusinessPermission } from "@/lib/businesses/types";
import type { EffectiveOrchestratorRole } from "../orchestrator/types";

export const APPROVED_MUTATION_ACTION_TYPES = [
  "publish_site",
  "update_catalogue_price",
  "apply_catalogue_extraction",
  "record_payment_verification",
  "delete_catalogue_item",
  "delete_business",
  "send_whatsapp_broadcast",
  "update_qr_destination",
] as const;

export type ApprovedMutationActionType = (typeof APPROVED_MUTATION_ACTION_TYPES)[number];

export const PENDING_ACTION_STATUSES = [
  "proposed",
  "awaiting_confirmation",
  "confirmed",
  "executing",
  "completed",
  "rejected",
  "expired",
  "failed",
  "cancelled",
] as const;

export type PendingActionStatus = (typeof PENDING_ACTION_STATUSES)[number];

/**
 * Legal finite state machine transitions for PendingAction lifecycle (VO-056).
 */
export const LEGAL_PENDING_ACTION_TRANSITIONS: Record<
  PendingActionStatus,
  readonly PendingActionStatus[]
> = {
  proposed: ["awaiting_confirmation", "confirmed", "rejected", "expired", "cancelled"],
  awaiting_confirmation: ["confirmed", "rejected", "expired", "cancelled"],
  confirmed: ["executing", "failed", "cancelled", "expired"],
  executing: ["completed", "failed"],
  completed: [],
  rejected: [],
  expired: [],
  failed: [],
  cancelled: [],
};

export const DEFAULT_PENDING_ACTION_TTL_MS = 15 * 60 * 1000; // 15 minutes
export const MAX_PENDING_ACTION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
export const MIN_PENDING_ACTION_TTL_MS = 60 * 1000; // 1 minute

const CurrencyCodeSchema = z
  .string()
  .trim()
  .regex(/^[A-Z]{3}$/, "Currency code must be a 3-letter uppercase ISO 4217 code");

/**
 * Strict Zod input schemas for every approved mutation action type.
 */
export const PublishSitePayloadSchema = z
  .object({
    siteId: z.string().uuid("Valid siteId UUID required"),
    expectedDraftVersion: z.number().int().positive(),
    subdomain: z.string().trim().min(1).max(80),
  })
  .strict();

export const UpdateCataloguePricePayloadSchema = z
  .object({
    catalogueItemId: z.string().uuid("Valid catalogueItemId UUID required"),
    itemTitle: z.string().trim().min(1).max(160),
    previousPriceMinor: z.number().int().nonnegative(),
    newPriceMinor: z.number().int().nonnegative(),
    currencyCode: CurrencyCodeSchema.default("INR"),
  })
  .strict();

export const ApplyCatalogueExtractionPayloadSchema = z
  .object({
    extractionRequestId: z.string().trim().min(1).max(80),
    confirmedItems: z
      .array(
        z
          .object({
            tempItemId: z.string().trim().min(1).max(64),
            title: z.string().trim().min(1).max(160),
            priceMinor: z.number().int().nonnegative(),
            currencyCode: CurrencyCodeSchema.default("INR"),
            description: z.string().trim().max(600).optional(),
            isAvailable: z.boolean().optional().default(true),
          })
          .strict(),
      )
      .min(1)
      .max(50),
  })
  .strict();

export const RecordPaymentVerificationPayloadSchema = z
  .object({
    orderId: z.string().uuid("Valid orderId UUID required"),
    orderNumber: z.string().trim().min(1).max(40),
    previousPaymentStatus: z.enum(["pending", "claimed", "received"]),
    verifiedPaymentStatus: z.enum(["paid", "failed"]),
    verifiedAmountMinor: z.number().int().nonnegative(),
    currencyCode: CurrencyCodeSchema.default("INR"),
    providerReference: z.string().trim().min(1).max(120),
  })
  .strict();

export const DeleteCatalogueItemPayloadSchema = z
  .object({
    catalogueItemId: z.string().uuid("Valid catalogueItemId UUID required"),
    itemTitle: z.string().trim().min(1).max(160),
    reason: z.string().trim().max(240).optional(),
  })
  .strict();

export const DeleteBusinessPayloadSchema = z
  .object({
    businessName: z.string().trim().min(1).max(160),
    confirmSlug: z.string().trim().min(1).max(80),
    reason: z.string().trim().min(3).max(300),
  })
  .strict();

export const SendWhatsappBroadcastPayloadSchema = z
  .object({
    templateKey: z.string().trim().min(1).max(80),
    segmentName: z.string().trim().min(1).max(80),
    optedInRecipientCount: z.number().int().positive().max(10_000),
    estimatedCostMinor: z.number().int().nonnegative(),
    currencyCode: CurrencyCodeSchema.default("INR"),
    isCostServerVerified: z.boolean(),
    respectQuietHours: z.literal(true),
    messagePreview: z.string().trim().min(1).max(500),
  })
  .strict();

export const UpdateQrDestinationPayloadSchema = z
  .object({
    qrSlug: z.string().trim().min(1).max(80),
    previousPath: z.string().trim().min(1).max(160),
    newPath: z
      .string()
      .trim()
      .min(1)
      .max(160)
      .regex(/^\/[a-zA-Z0-9/_-]*$/, "QR destination must be a safe internal storefront path"),
  })
  .strict();

export interface PendingActionPayloadMap {
  publish_site: z.infer<typeof PublishSitePayloadSchema>;
  update_catalogue_price: z.infer<typeof UpdateCataloguePricePayloadSchema>;
  apply_catalogue_extraction: z.infer<typeof ApplyCatalogueExtractionPayloadSchema>;
  record_payment_verification: z.infer<typeof RecordPaymentVerificationPayloadSchema>;
  delete_catalogue_item: z.infer<typeof DeleteCatalogueItemPayloadSchema>;
  delete_business: z.infer<typeof DeleteBusinessPayloadSchema>;
  send_whatsapp_broadcast: z.infer<typeof SendWhatsappBroadcastPayloadSchema>;
  update_qr_destination: z.infer<typeof UpdateQrDestinationPayloadSchema>;
}

export type ActionRiskLevel = "medium" | "high" | "critical";

export interface ConfirmationCardChangeRow {
  readonly label: string;
  readonly beforeValue?: string;
  readonly afterValue: string;
}

export interface ConfirmationCardFinancialImpact {
  readonly amountMinor: number;
  readonly currencyCode: string;
  readonly formattedAmount: string;
  readonly direction: "credit" | "debit" | "cost" | "price_change";
  readonly isServerVerified: boolean;
  readonly disclaimer?: string;
}

export interface ConfirmationCardModel {
  readonly actionId: string;
  readonly actionType: ApprovedMutationActionType;
  readonly title: string;
  readonly summary: string;
  readonly businessId: string;
  readonly businessName: string;
  readonly targetResourceType: string;
  readonly targetResourceId: string;
  readonly targetResourceLabel: string;
  readonly changes: readonly ConfirmationCardChangeRow[];
  readonly financialImpact: ConfirmationCardFinancialImpact | null;
  readonly riskLevel: ActionRiskLevel;
  readonly warnings: readonly string[];
  readonly status: PendingActionStatus;
  readonly expiresAt: string;
  readonly requiresExplicitConfirmation: true;
  readonly confirmLabel: string;
  readonly rejectLabel: string;
  readonly executionFeedback?: {
    readonly message: string;
    readonly errorCode?: string;
  };
}

export interface PendingActionExecutionResult {
  readonly ok: boolean;
  readonly message: string;
  readonly updatedResourceId?: string;
  readonly details?: Record<string, unknown>;
  readonly errorCode?: string;
}

export interface PendingActionRecord<
  TAction extends ApprovedMutationActionType = ApprovedMutationActionType,
> {
  readonly id: string;
  readonly actionType: TAction;
  readonly workspaceId: string;
  readonly businessId: string;
  readonly locationId: string | null;
  readonly initiatingUserId: string;
  readonly initiatingRole: EffectiveOrchestratorRole;
  readonly originSource: "vya_ai" | "operator_request";
  readonly targetResourceType: string;
  readonly targetResourceId: string;
  readonly payload: PendingActionPayloadMap[TAction];
  readonly payloadHash: string;
  readonly idempotencyKey: string;
  readonly status: PendingActionStatus;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly confirmedAt?: string;
  readonly confirmedByUserId?: string;
  readonly rejectedAt?: string;
  readonly rejectedByUserId?: string;
  readonly rejectionReason?: string;
  readonly executedAt?: string;
  readonly completedAt?: string;
  readonly failedAt?: string;
  readonly executionResult?: PendingActionExecutionResult;
  readonly confirmationCard: ConfirmationCardModel;
  readonly requestId: string;
  readonly traceId: string;
}

export interface ApprovedMutationActionDefinition<
  TAction extends ApprovedMutationActionType = ApprovedMutationActionType,
> {
  readonly actionType: TAction;
  readonly title: string;
  readonly targetResourceType: string;
  readonly riskLevel: ActionRiskLevel;
  readonly requiresConfirmation: true;
  readonly requireSovereignOwner?: boolean;
  readonly requiredPermission: BusinessPermission;
  readonly allowedRoles: readonly EffectiveOrchestratorRole[];
  readonly inputSchema: z.ZodType<PendingActionPayloadMap[TAction]>;
  readonly buildCardContent: (params: {
    actionId: string;
    businessId: string;
    businessName: string;
    payload: PendingActionPayloadMap[TAction];
    status: PendingActionStatus;
    expiresAt: string;
  }) => Omit<ConfirmationCardModel, "actionId" | "actionType" | "status" | "expiresAt">;
}

export const ProposePendingActionInputSchema = z
  .object({
    businessId: z.string().uuid("Valid businessId UUID required"),
    locationId: z.string().uuid().optional(),
    actionType: z.string().trim().min(1).max(64),
    targetResourceId: z.string().trim().min(1).max(120),
    payload: z.record(z.string(), z.unknown()),
    idempotencyKey: z.string().trim().min(4).max(128),
    originSource: z.enum(["vya_ai", "operator_request"]).optional().default("vya_ai"),
    ttlMs: z
      .number()
      .int()
      .min(MIN_PENDING_ACTION_TTL_MS)
      .max(MAX_PENDING_ACTION_TTL_MS)
      .optional()
      .default(DEFAULT_PENDING_ACTION_TTL_MS),
    awaitConfirmationImmediately: z.boolean().optional().default(true),
    requestId: z.string().trim().max(80).optional(),
    traceId: z.string().trim().max(80).optional(),
  })
  .strict();

export type ProposePendingActionInput = z.input<typeof ProposePendingActionInputSchema>;

export const ConfirmPendingActionInputSchema = z
  .object({
    businessId: z.string().uuid("Valid businessId UUID required"),
    actionId: z.string().trim().min(1).max(120),
    decision: z.enum(["confirm", "reject", "cancel"]),
    confirmationSource: z.enum(["explicit_user_ui", "ai_output", "tool_result", "auto"]),
    expectedPayloadHash: z.string().trim().min(8).max(128).optional(),
    rejectionReason: z.string().trim().max(240).optional(),
    requestId: z.string().trim().max(80).optional(),
    traceId: z.string().trim().max(80).optional(),
  })
  .strict();

export type ConfirmPendingActionInput = z.input<typeof ConfirmPendingActionInputSchema>;
