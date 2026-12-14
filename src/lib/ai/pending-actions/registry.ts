import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/supabase/types";
import { formatMinorCurrency } from "./card";
import {
  ApplyCatalogueExtractionPayloadSchema,
  DeleteBusinessPayloadSchema,
  DeleteCatalogueItemPayloadSchema,
  PublishSitePayloadSchema,
  RecordPaymentVerificationPayloadSchema,
  SendWhatsappBroadcastPayloadSchema,
  UpdateCataloguePricePayloadSchema,
  UpdateQrDestinationPayloadSchema,
  type ApprovedMutationActionDefinition,
  type ApprovedMutationActionType,
  type PendingActionExecutionResult,
  type PendingActionPayloadMap,
} from "./types";

export class PendingActionError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, statusCode: number, message: string) {
    super(message);
    this.name = "PendingActionError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface MutationActionExecutionContext {
  readonly supabase: SupabaseClient<Database>;
  readonly workspaceId: string;
  readonly businessId: string;
  readonly confirmedByUserId: string;
  readonly idempotencyKey: string;
  readonly requestId: string;
  readonly traceId: string;
}

export type MutationActionHandler<
  TAction extends ApprovedMutationActionType = ApprovedMutationActionType,
> = (
  ctx: MutationActionExecutionContext,
  payload: PendingActionPayloadMap[TAction],
) => Promise<PendingActionExecutionResult>;

export const APPROVED_MUTATION_ACTIONS: {
  [K in ApprovedMutationActionType]: ApprovedMutationActionDefinition<K>;
} = {
  publish_site: {
    actionType: "publish_site",
    title: "Publish Storefront Website",
    targetResourceType: "site",
    riskLevel: "high",
    requiresConfirmation: true,
    requiredPermission: "business:update_profile",
    allowedRoles: ["owner", "reseller", "manager"],
    inputSchema: PublishSitePayloadSchema,
    buildCardContent: ({ businessId, businessName, payload }) => ({
      title: "Publish Storefront Website",
      summary: `Publish draft v${payload.expectedDraftVersion} for ${businessName} to public subdomain '${payload.subdomain}'.`,
      businessId,
      businessName,
      targetResourceType: "site",
      targetResourceId: payload.siteId,
      targetResourceLabel: `${payload.subdomain} (Draft v${payload.expectedDraftVersion})`,
      changes: [
        {
          label: "Storefront Status",
          beforeValue: `Draft v${payload.expectedDraftVersion}`,
          afterValue: `Published live at ${payload.subdomain}`,
        },
      ],
      financialImpact: null,
      riskLevel: "high",
      warnings: [
        "Publishing makes website content, catalogue pricing, and QR destination immediately visible to the public.",
      ],
      requiresExplicitConfirmation: true,
      confirmLabel: "Confirm & Publish Site",
      rejectLabel: "Keep as Draft",
    }),
  },

  update_catalogue_price: {
    actionType: "update_catalogue_price",
    title: "Update Catalogue Item Price",
    targetResourceType: "catalogue_item",
    riskLevel: "high",
    requiresConfirmation: true,
    requiredPermission: "business:update_profile",
    allowedRoles: ["owner", "reseller", "manager"],
    inputSchema: UpdateCataloguePricePayloadSchema,
    buildCardContent: ({ businessId, businessName, payload }) => {
      const prevFmt = formatMinorCurrency(payload.previousPriceMinor, payload.currencyCode);
      const nextFmt = formatMinorCurrency(payload.newPriceMinor, payload.currencyCode);
      return {
        title: "Update Catalogue Price",
        summary: `Change price of '${payload.itemTitle}' from ${prevFmt} to ${nextFmt}.`,
        businessId,
        businessName,
        targetResourceType: "catalogue_item",
        targetResourceId: payload.catalogueItemId,
        targetResourceLabel: payload.itemTitle,
        changes: [
          {
            label: "Selling Price",
            beforeValue: prevFmt,
            afterValue: nextFmt,
          },
        ],
        financialImpact: {
          amountMinor: payload.newPriceMinor,
          currencyCode: payload.currencyCode,
          formattedAmount: `${prevFmt} -> ${nextFmt}`,
          direction: "price_change",
          isServerVerified: true,
        },
        riskLevel: "high",
        warnings: [
          "New price applies to future orders, bills, and customer storefront displays after confirmation.",
        ],
        requiresExplicitConfirmation: true,
        confirmLabel: "Confirm Price Change",
        rejectLabel: "Cancel",
      };
    },
  },

  apply_catalogue_extraction: {
    actionType: "apply_catalogue_extraction",
    title: "Save Confirmed Extracted Catalogue Items",
    targetResourceType: "catalogue_batch",
    riskLevel: "medium",
    requiresConfirmation: true,
    requiredPermission: "business:update_profile",
    allowedRoles: ["owner", "reseller", "manager"],
    inputSchema: ApplyCatalogueExtractionPayloadSchema,
    buildCardContent: ({ businessId, businessName, payload }) => ({
      title: "Add Confirmed Catalogue Items",
      summary: `Insert ${payload.confirmedItems.length} human-reviewed catalogue item(s) into ${businessName}.`,
      businessId,
      businessName,
      targetResourceType: "catalogue_batch",
      targetResourceId: payload.extractionRequestId,
      targetResourceLabel: `${payload.confirmedItems.length} reviewed item(s)`,
      changes: payload.confirmedItems.slice(0, 5).map((item) => ({
        label: item.title,
        beforeValue: "Not in live catalogue",
        afterValue: formatMinorCurrency(item.priceMinor, item.currencyCode),
      })),
      financialImpact: null,
      riskLevel: "medium",
      warnings: [
        "Only items shown above with verified integer prices will be added to your live catalogue.",
      ],
      requiresExplicitConfirmation: true,
      confirmLabel: "Confirm & Add Items",
      rejectLabel: "Discard",
    }),
  },

  record_payment_verification: {
    actionType: "record_payment_verification",
    title: "Confirm Payment Verification Status",
    targetResourceType: "order",
    riskLevel: "critical",
    requiresConfirmation: true,
    requiredPermission: "business:billing",
    allowedRoles: ["owner", "reseller", "manager", "cashier"],
    inputSchema: RecordPaymentVerificationPayloadSchema,
    buildCardContent: ({ businessId, businessName, payload }) => {
      const formattedAmount = formatMinorCurrency(
        payload.verifiedAmountMinor,
        payload.currencyCode,
      );
      return {
        title: "Verify Order Payment",
        summary: `Mark order ${payload.orderNumber} payment as '${payload.verifiedPaymentStatus}' (${formattedAmount}).`,
        businessId,
        businessName,
        targetResourceType: "order",
        targetResourceId: payload.orderId,
        targetResourceLabel: payload.orderNumber,
        changes: [
          {
            label: "Payment Status",
            beforeValue: payload.previousPaymentStatus,
            afterValue: payload.verifiedPaymentStatus,
          },
          {
            label: "Reference",
            afterValue: payload.providerReference,
          },
        ],
        financialImpact: {
          amountMinor: payload.verifiedAmountMinor,
          currencyCode: payload.currencyCode,
          formattedAmount,
          direction: "credit",
          isServerVerified: true,
        },
        riskLevel: "critical",
        warnings: [
          "Only mark payment as 'paid' after verifying settlement in your bank, UPI app, or payment provider.",
        ],
        requiresExplicitConfirmation: true,
        confirmLabel: "Confirm Payment Status",
        rejectLabel: "Do Not Mark Paid",
      };
    },
  },

  delete_catalogue_item: {
    actionType: "delete_catalogue_item",
    title: "Delete Catalogue Item",
    targetResourceType: "catalogue_item",
    riskLevel: "critical",
    requiresConfirmation: true,
    requiredPermission: "business:update_profile",
    allowedRoles: ["owner", "reseller", "manager"],
    inputSchema: DeleteCatalogueItemPayloadSchema,
    buildCardContent: ({ businessId, businessName, payload }) => ({
      title: "Delete Catalogue Item",
      summary: `Permanently delete '${payload.itemTitle}' from ${businessName}'s catalogue.`,
      businessId,
      businessName,
      targetResourceType: "catalogue_item",
      targetResourceId: payload.catalogueItemId,
      targetResourceLabel: payload.itemTitle,
      changes: [
        {
          label: "Catalogue Item",
          beforeValue: payload.itemTitle,
          afterValue: "Deleted",
        },
      ],
      financialImpact: null,
      riskLevel: "critical",
      warnings: [
        "Deleted items cannot be restored automatically and disappear from customer storefront views.",
      ],
      requiresExplicitConfirmation: true,
      confirmLabel: "Confirm Delete",
      rejectLabel: "Keep Item",
    }),
  },

  delete_business: {
    actionType: "delete_business",
    title: "Archive / Delete Business",
    targetResourceType: "business",
    riskLevel: "critical",
    requiresConfirmation: true,
    requireSovereignOwner: true,
    requiredPermission: "business:delete",
    allowedRoles: ["owner"],
    inputSchema: DeleteBusinessPayloadSchema,
    buildCardContent: ({ businessId, businessName, payload }) => ({
      title: "Archive Business Account",
      summary: `Archive business '${payload.businessName}' (slug: ${payload.confirmSlug}). Sovereign owner approval required.`,
      businessId,
      businessName,
      targetResourceType: "business",
      targetResourceId: businessId,
      targetResourceLabel: payload.businessName,
      changes: [
        {
          label: "Business Status",
          beforeValue: "active",
          afterValue: "archived",
        },
      ],
      financialImpact: null,
      riskLevel: "critical",
      warnings: [
        "Archiving takes the storefront offline and disables operational workflows for this business.",
      ],
      requiresExplicitConfirmation: true,
      confirmLabel: "Confirm Business Archive",
      rejectLabel: "Cancel",
    }),
  },

  send_whatsapp_broadcast: {
    actionType: "send_whatsapp_broadcast",
    title: "Send WhatsApp Offer Broadcast",
    targetResourceType: "whatsapp_broadcast",
    riskLevel: "high",
    requiresConfirmation: true,
    requiredPermission: "business:update_profile",
    allowedRoles: ["owner", "reseller", "manager"],
    inputSchema: SendWhatsappBroadcastPayloadSchema,
    buildCardContent: ({ businessId, businessName, payload }) => {
      const costFmt = formatMinorCurrency(payload.estimatedCostMinor, payload.currencyCode);
      return {
        title: "Send WhatsApp Broadcast",
        summary: `Send template '${payload.templateKey}' to ${payload.optedInRecipientCount} opted-in customer(s) in '${payload.segmentName}'.`,
        businessId,
        businessName,
        targetResourceType: "whatsapp_broadcast",
        targetResourceId: payload.templateKey,
        targetResourceLabel: `${payload.optedInRecipientCount} opted-in recipient(s)`,
        changes: [
          {
            label: "Recipients",
            afterValue: `${payload.optedInRecipientCount} opted-in customer(s)`,
          },
          {
            label: "Message Preview",
            afterValue: payload.messagePreview,
          },
        ],
        financialImpact: {
          amountMinor: payload.estimatedCostMinor,
          currencyCode: payload.currencyCode,
          formattedAmount: costFmt,
          direction: "cost",
          isServerVerified: payload.isCostServerVerified,
          ...(!payload.isCostServerVerified
            ? {
                disclaimer:
                  "Estimated cost preview pending final BSP/WhatsApp billing rate confirmation (ADR-008).",
              }
            : {}),
        },
        riskLevel: "high",
        warnings: ["Delivered strictly to opted-in recipients outside 9 PM–9 AM quiet hours."],
        requiresExplicitConfirmation: true,
        confirmLabel: "Confirm & Send Broadcast",
        rejectLabel: "Cancel Broadcast",
      };
    },
  },

  update_qr_destination: {
    actionType: "update_qr_destination",
    title: "Update Permanent QR Destination",
    targetResourceType: "qr_code",
    riskLevel: "medium",
    requiresConfirmation: true,
    requiredPermission: "business:update_profile",
    allowedRoles: ["owner", "reseller", "manager"],
    inputSchema: UpdateQrDestinationPayloadSchema,
    buildCardContent: ({ businessId, businessName, payload }) => ({
      title: "Update QR Code Destination",
      summary: `Repoint permanent QR '/qr/${payload.qrSlug}' from '${payload.previousPath}' to '${payload.newPath}'.`,
      businessId,
      businessName,
      targetResourceType: "qr_code",
      targetResourceId: payload.qrSlug,
      targetResourceLabel: `/qr/${payload.qrSlug}`,
      changes: [
        {
          label: "Destination Route",
          beforeValue: payload.previousPath,
          afterValue: payload.newPath,
        },
      ],
      financialImpact: null,
      riskLevel: "medium",
      warnings: ["Printed QR posters will immediately redirect scans to the new page."],
      requiresExplicitConfirmation: true,
      confirmLabel: "Update QR Route",
      rejectLabel: "Keep Current Route",
    }),
  },
};

export const DEFAULT_MUTATION_ACTION_HANDLERS: {
  [K in ApprovedMutationActionType]: MutationActionHandler<K>;
} = {
  publish_site: async (ctx, payload) => {
    const { publishSiteDraft } = await import("@/lib/websites/service");
    const res = await publishSiteDraft(ctx.supabase, ctx.confirmedByUserId, {
      siteId: payload.siteId,
      expectedDraftVersionNumber: payload.expectedDraftVersion,
    });
    return {
      ok: true,
      message: `Published site version ${res.publishedVersion.version_number} live.`,
      updatedResourceId: res.site.id,
      details: { publishedVersionNumber: res.publishedVersion.version_number },
    };
  },

  update_catalogue_price: async (ctx, payload) => {
    const { data, error } = await ctx.supabase
      .from("catalogue_items")
      .update({
        price_minor: payload.newPriceMinor,
        currency_code: payload.currencyCode,
        updated_at: new Date().toISOString(),
      })
      .eq("id", payload.catalogueItemId)
      .eq("business_id", ctx.businessId)
      .select("id")
      .maybeSingle();

    if (error || !data) {
      throw new PendingActionError(
        "EXECUTION_FAILED",
        404,
        "Target catalogue item not found or price update failed",
      );
    }

    return {
      ok: true,
      message: `Updated '${payload.itemTitle}' price to ${formatMinorCurrency(
        payload.newPriceMinor,
        payload.currencyCode,
      )}.`,
      updatedResourceId: data.id,
    };
  },

  apply_catalogue_extraction: async (ctx, payload) => {
    const rows = payload.confirmedItems.map((item) => ({
      business_id: ctx.businessId,
      title: item.title,
      description: item.description ?? null,
      price_minor: item.priceMinor,
      currency_code: item.currencyCode,
      is_available: item.isAvailable ?? true,
    }));

    const { data, error } = await ctx.supabase.from("catalogue_items").insert(rows).select("id");
    if (error || !data) {
      throw new PendingActionError(
        "EXECUTION_FAILED",
        500,
        "Unable to insert confirmed catalogue items",
      );
    }

    return {
      ok: true,
      message: `Added ${data.length} confirmed item(s) to catalogue.`,
      details: { insertedCount: data.length },
    };
  },

  record_payment_verification: async (ctx, payload) => {
    const { data, error } = await ctx.supabase
      .from("orders")
      .update({
        payment_status: payload.verifiedPaymentStatus,
        updated_at: new Date().toISOString(),
      })
      .eq("id", payload.orderId)
      .eq("business_id", ctx.businessId)
      .eq("payment_status", payload.previousPaymentStatus)
      .select("id")
      .maybeSingle();

    if (error || !data) {
      throw new PendingActionError(
        "EXECUTION_FAILED",
        409,
        "Order not found or payment status already transitioned",
      );
    }

    return {
      ok: true,
      message: `Order ${payload.orderNumber} payment marked '${payload.verifiedPaymentStatus}'.`,
      updatedResourceId: data.id,
    };
  },

  delete_catalogue_item: async (ctx, payload) => {
    const { data, error } = await ctx.supabase
      .from("catalogue_items")
      .delete()
      .eq("id", payload.catalogueItemId)
      .eq("business_id", ctx.businessId)
      .select("id")
      .maybeSingle();

    if (error || !data) {
      throw new PendingActionError(
        "EXECUTION_FAILED",
        404,
        "Catalogue item not found or already deleted",
      );
    }

    return {
      ok: true,
      message: `Deleted '${payload.itemTitle}' from catalogue.`,
      updatedResourceId: data.id,
    };
  },

  delete_business: async (ctx, payload) => {
    const { data, error } = await ctx.supabase
      .from("businesses")
      .update({
        status: "archived",
        updated_at: new Date().toISOString(),
      })
      .eq("id", ctx.businessId)
      .eq("workspace_id", ctx.workspaceId)
      .eq("slug", payload.confirmSlug)
      .eq("sovereign_owner_id", ctx.confirmedByUserId)
      .select("id")
      .maybeSingle();

    if (error || !data) {
      throw new PendingActionError(
        "SOVEREIGN_VERIFICATION_FAILED",
        403,
        "Business archive requires verified sovereign owner and exact slug match",
      );
    }

    return {
      ok: true,
      message: `Business '${payload.businessName}' archived safely.`,
      updatedResourceId: data.id,
    };
  },

  send_whatsapp_broadcast: async (_ctx, _payload) => {
    // Blocked safely pending ADR-008 WhatsApp BSP provider approval & live credentials
    throw new PendingActionError(
      "PROVIDER_APPROVAL_REQUIRED",
      501,
      "Live WhatsApp broadcast dispatch requires approved BSP integration (ADR-008)",
    );
  },

  update_qr_destination: async (ctx, payload) => {
    const { data, error } = await ctx.supabase
      .from("qr_codes")
      .update({
        destination_configuration: { path: payload.newPath },
        updated_at: new Date().toISOString(),
      })
      .eq("public_slug", payload.qrSlug)
      .eq("business_id", ctx.businessId)
      .select("id")
      .maybeSingle();

    if (error || !data) {
      throw new PendingActionError("EXECUTION_FAILED", 404, "QR code not found for this business");
    }

    return {
      ok: true,
      message: `Updated QR '/qr/${payload.qrSlug}' destination to '${payload.newPath}'.`,
      updatedResourceId: data.id,
    };
  },
};

export interface RegisteredMutationAction<
  TAction extends ApprovedMutationActionType = ApprovedMutationActionType,
> {
  readonly definition: ApprovedMutationActionDefinition<TAction>;
  readonly handler: MutationActionHandler<TAction>;
}

export class MutationActionRegistry {
  private readonly actions = new Map<string, RegisteredMutationAction>();

  constructor(
    handlersOverride?: Partial<{
      [K in ApprovedMutationActionType]: MutationActionHandler<K>;
    }>,
  ) {
    (Object.keys(APPROVED_MUTATION_ACTIONS) as ApprovedMutationActionType[]).forEach((key) => {
      const def = APPROVED_MUTATION_ACTIONS[key] as ApprovedMutationActionDefinition;
      const handler = (handlersOverride?.[key] ??
        DEFAULT_MUTATION_ACTION_HANDLERS[key]) as MutationActionHandler;
      this.register(key, def, handler);
    });
  }

  register(
    actionType: string,
    definition: ApprovedMutationActionDefinition,
    handler: MutationActionHandler,
  ): void {
    if (!definition.requiresConfirmation) {
      throw new PendingActionError(
        "CONFIRMATION_REQUIRED",
        400,
        `Mutation action '${actionType}' must require explicit confirmation`,
      );
    }
    this.actions.set(actionType, { definition, handler });
  }

  get(actionType: string): RegisteredMutationAction | undefined {
    return this.actions.get(actionType);
  }

  has(actionType: string): boolean {
    return this.actions.has(actionType);
  }

  listActionTypes(): ApprovedMutationActionType[] {
    return Array.from(this.actions.keys()) as ApprovedMutationActionType[];
  }
}

let defaultMutationRegistry: MutationActionRegistry | null = null;

export function getMutationActionRegistry(): MutationActionRegistry {
  if (!defaultMutationRegistry) {
    defaultMutationRegistry = new MutationActionRegistry();
  }
  return defaultMutationRegistry;
}
