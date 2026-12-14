import type { SupabaseClient } from "@supabase/supabase-js";
import { assertBusinessAccess, TenantAccessError } from "@/lib/auth/tenant-access";
import type { IStorageProvider } from "@/lib/media/storage/types";
import { normalizePlanId } from "@/lib/plans/constants";
import type { Database } from "@/lib/supabase/types";
import { AiInvalidRequestError } from "../errors";
import { AiGatewayService, getAiGateway } from "../gateway";
import type { AuthorizedConversationActor, IConversationAuthorizer } from "../orchestrator/types";
import { PromptRegistry, defaultPromptRegistry } from "../prompts/registry";
import type { AiTenantContext } from "../types";
import { buildCatalogueExtractionPrompt } from "./prompt";
import {
  normalizeExtractedPayloadFromGateway,
  reconcileExtractedCatalogueItems,
} from "./reconciler";
import { UnprovisionedDurableExtractionStore, type ICatalogueExtractionDraftStore } from "./store";
import {
  CATALOGUE_EXTRACTION_SCHEMA_VERSION,
  CatalogueExtractionDraftResultSchema,
  CatalogueExtractionRequestSchema,
  type CatalogueExtractionDraftResult,
  type CatalogueExtractionRequest,
  type CatalogueExtractionRequestInput,
  type ExtractedCatalogueDraftItem,
} from "./types";
import {
  CatalogueInputValidationError,
  decodeStrictBase64,
  validateExtractionBytes,
  type ValidatedExtractionSource,
} from "./validator";

export interface CatalogueExtractionServiceConfig {
  gateway?: AiGatewayService;
  promptRegistry?: PromptRegistry;
  storageProvider?: IStorageProvider;
  draftStore?: ICatalogueExtractionDraftStore;
  authorizer?: IConversationAuthorizer;
  supabase?: SupabaseClient<Database>;
}

/**
 * Vya Photo/Document-to-Catalogue Extraction Service (`VO-055`).
 * - Enforces server-side authentication, tenant/business access, and operator-only access
 * - Validates private/ready media ownership, file signatures, dimensions, sizes, and PDF page limits
 * - Calls provider-neutral VO-050 AI Gateway (`extract_from_image` for images, `chat` for documents)
 * - Outputs review-gated draft items (`requiresHumanReview: true`, `liveCatalogueMutated: false`)
 */
export class CatalogueExtractionService {
  private readonly gateway: AiGatewayService;
  private readonly promptRegistry: PromptRegistry;
  private readonly storageProviderOverride?: IStorageProvider;
  private readonly draftStore: ICatalogueExtractionDraftStore;
  private readonly authorizer?: IConversationAuthorizer;
  private readonly supabase?: SupabaseClient<Database>;

  constructor(config: CatalogueExtractionServiceConfig = {}) {
    this.gateway = config.gateway ?? getAiGateway();
    this.promptRegistry = config.promptRegistry ?? defaultPromptRegistry;
    this.storageProviderOverride = config.storageProvider;
    this.draftStore = config.draftStore ?? new UnprovisionedDurableExtractionStore();
    this.authorizer = config.authorizer;
    this.supabase = config.supabase;
  }

  async extractDraftItems(
    rawRequest: CatalogueExtractionRequestInput,
    options?: {
      signal?: AbortSignal;
      supabaseOverride?: SupabaseClient<Database>;
    },
  ): Promise<CatalogueExtractionDraftResult> {
    const parsed = CatalogueExtractionRequestSchema.safeParse(rawRequest);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new AiInvalidRequestError(
        `Invalid catalogue extraction request: ${issue?.path.join(".") || "payload"} ${
          issue?.message ?? "validation failed"
        }`,
      );
    }

    const request: CatalogueExtractionRequest = parsed.data;
    const requestId = request.requestId ?? generateId("req");
    const traceId = request.traceId ?? generateId("trc");

    // 1. Deny customer channels from internal catalogue draft extraction
    if (request.channel === "whatsapp_customer") {
      throw new TenantAccessError(
        "Catalogue extraction is restricted to authorized business operators or resellers",
        "FORBIDDEN",
        403,
      );
    }

    const dbClient = options?.supabaseOverride ?? this.supabase;
    if (!dbClient) {
      throw new TenantAccessError(
        "Server database client is required to authorize catalogue extraction",
        "UNAUTHENTICATED",
        401,
      );
    }

    // 2. Enforce authenticated business & workspace access
    const { actor, currencyCode } = await this.resolveAuthorizedOperator(
      dbClient,
      request.businessId,
      request.locationId,
    );

    if (actor.effectiveRole === "customer") {
      throw new TenantAccessError(
        "Customers are not permitted to run catalogue extraction",
        "FORBIDDEN",
        403,
      );
    }

    const expectedCurrency = (request.currencyCode ?? currencyCode ?? "INR").trim().toUpperCase();

    // 3. Gather & strictly validate every image/document byte stream (magic bytes, size, dims, PDF pages)
    const validatedSources = await this.prepareValidatedSources(
      dbClient,
      actor.businessId,
      request,
    );

    const tenant: AiTenantContext = {
      workspaceId: actor.workspaceId,
      businessId: actor.businessId,
      userId: actor.userId,
      role: actor.effectiveRole,
      planId: actor.planId,
    };

    // 4. Execute extraction cleanly via VO-050 AI Gateway per validated source
    const allItems: ExtractedCatalogueDraftItem[] = [];
    const transcriptSegments: string[] = [];
    const warnings = new Set<string>();
    let totalPromptTokens = 0;
    let totalCompletionTokens = 0;
    let totalTokens = 0;
    let totalCostMicroRupees = 0;
    let totalLatencyMs = 0;
    let fallbackTriggered = false;
    let totalAttempts = 0;
    let piiRedacted = false;

    let lastProvider: CatalogueExtractionDraftResult["provider"] = "mock";
    let lastModel = "mock-model";
    let promptVersion = "vya.catalogue_extract.v1";
    let personaVersion = "vya.persona.v1";
    let promptFingerprint = "fp_v1_0000000000000000";

    for (const source of validatedSources) {
      if (options?.signal?.aborted) {
        throw new CatalogueInputValidationError(
          "CANCELLED",
          499,
          "Catalogue extraction cancelled by caller",
        );
      }

      const assembledPrompt = buildCatalogueExtractionPrompt({
        request,
        source,
        businessContext: {
          businessName: actor.businessName,
          niche: actor.niche,
          city: actor.city,
          currencyCode: expectedCurrency,
          userRole: actor.effectiveRole,
        },
        promptRegistry: this.promptRegistry,
      });

      const response =
        source.kind === "image"
          ? await this.gateway.execute({
              jobType: "extract_from_image",
              tenant,
              requestId,
              traceId,
              assembledPrompt,
              payload: {
                imageBase64: source.base64Content,
                mimeType: source.detectedMimeType as
                  "image/jpeg" | "image/png" | "image/webp" | "image/heic",
                extractionType: request.extractionType,
                targetFields: request.targetFields,
              },
              options: {
                timeoutMs: request.timeoutMs,
                signal: options?.signal,
                promptVersion: assembledPrompt.promptVersion,
                personaVersion: assembledPrompt.personaVersion,
              },
            })
          : await this.gateway.execute({
              jobType: "chat",
              tenant,
              requestId,
              traceId,
              assembledPrompt,
              payload: {
                messages: [
                  {
                    role: "user",
                    content: assembledPrompt.userPrompt,
                  },
                ],
                temperature: 0.1,
                maxTokens: 2048,
              },
              options: {
                timeoutMs: request.timeoutMs,
                signal: options?.signal,
                promptVersion: assembledPrompt.promptVersion,
                personaVersion: assembledPrompt.personaVersion,
              },
            });

      lastProvider = response.provider;
      lastModel = response.model;
      promptVersion = response.promptVersion ?? assembledPrompt.promptVersion;
      personaVersion = response.personaVersion ?? assembledPrompt.personaVersion;
      promptFingerprint = response.promptFingerprint ?? assembledPrompt.promptHash;

      totalPromptTokens += response.usage.promptTokens;
      totalCompletionTokens += response.usage.completionTokens;
      totalTokens += response.usage.totalTokens;
      totalCostMicroRupees += response.usage.costMicroRupees;
      totalLatencyMs += response.latencyMs;
      fallbackTriggered = fallbackTriggered || response.fallbackTriggered;
      totalAttempts += response.attempts;
      piiRedacted = piiRedacted || response.piiRedacted || assembledPrompt.redactionApplied;

      const normalizedGatewayData = normalizeExtractedPayloadFromGateway(response.data);
      if (normalizedGatewayData.rawTranscript) {
        transcriptSegments.push(normalizedGatewayData.rawTranscript);
      }

      if (
        source.kind === "document" &&
        source.detectedMimeType === "application/pdf" &&
        (!source.extractedDocumentText || source.extractedDocumentText.length === 0)
      ) {
        warnings.add(
          `PDF '${source.sanitizedFilename}' had no uncompressed text stream; verify scanned/compressed pages carefully.`,
        );
      }

      const reconciled = reconcileExtractedCatalogueItems({
        candidates: normalizedGatewayData.items,
        overallConfidence: normalizedGatewayData.overallConfidence,
        expectedCurrencyCode: expectedCurrency,
        sourceFileIndex: source.sourceIndex,
        itemIdOffset: allItems.length,
      });

      for (const item of reconciled) {
        if (item.prohibitedClaimsStripped) {
          warnings.add(
            "Unsupported GST/HSN/stock/certification claims were stripped; configure verified tax rates and stock server-side.",
          );
        }
        allItems.push(item);
      }
    }

    const highConfidenceItemCount = allItems.filter(
      (item) =>
        item.unconfirmedOrFlaggedFields.length === 0 &&
        item.sellingPriceMinor.value !== null &&
        item.sellingPriceMinor.confidence >= 0.75 &&
        item.title.confidence >= 0.75,
    ).length;

    const itemsRequiringConfirmationCount = allItems.filter(
      (item) =>
        item.reviewStatus === "pending_review" || item.unconfirmedOrFlaggedFields.length > 0,
    ).length;

    const flaggedAmbiguitiesCount = allItems.reduce(
      (acc, item) => acc + item.unconfirmedOrFlaggedFields.length,
      0,
    );

    const draftCandidate: CatalogueExtractionDraftResult = {
      schemaVersion: CATALOGUE_EXTRACTION_SCHEMA_VERSION,
      draftStatus: "draft_pending_human_review",
      requiresHumanReview: true,
      liveCatalogueMutated: false,
      businessId: actor.businessId,
      workspaceId: actor.workspaceId,
      extractionType: request.extractionType,
      items: allItems,
      summary: {
        totalItemsExtracted: allItems.length,
        highConfidenceItemCount,
        itemsRequiringConfirmationCount,
        flaggedAmbiguitiesCount,
        rawTranscriptRedacted: transcriptSegments.join("\n---\n"),
        unconfirmedWarnings: Array.from(warnings),
      },
      provenance: validatedSources.map((src) => ({
        sourceIndex: src.sourceIndex,
        ...(src.mediaId ? { mediaId: src.mediaId } : {}),
        filename: src.sanitizedFilename,
        detectedMimeType: src.detectedMimeType,
        sizeBytes: src.sizeBytes,
        ...(src.width ? { width: src.width } : {}),
        ...(src.height ? { height: src.height } : {}),
        ...(src.pageCount ? { pageCount: src.pageCount } : {}),
      })),
      reviewActions: [
        "confirm_item",
        "edit_item",
        "reject_item",
        "apply_confirmed_via_pending_action",
      ],
      provider: lastProvider,
      model: lastModel,
      usage: {
        promptTokens: totalPromptTokens,
        completionTokens: totalCompletionTokens,
        totalTokens,
        costMicroRupees: totalCostMicroRupees,
      },
      latencyMs: totalLatencyMs,
      fallbackTriggered,
      attempts: Math.max(1, totalAttempts),
      piiRedacted,
      promptVersion,
      personaVersion,
      promptFingerprint,
      requestId,
      traceId,
    };

    const validatedDraft = CatalogueExtractionDraftResultSchema.parse(draftCandidate);

    // 5. Optional durable draft save (fails closed with 501 unless DB schema is approved/provisioned)
    if (request.saveDraft) {
      const saved = await this.draftStore.saveExtractionDraft({
        workspaceId: actor.workspaceId,
        businessId: actor.businessId,
        createdByUserId: actor.userId,
        draft: validatedDraft,
      });
      return {
        ...validatedDraft,
        persistedDraftId: saved.id,
      };
    }

    return validatedDraft;
  }

  private async prepareValidatedSources(
    supabase: SupabaseClient<Database>,
    businessId: string,
    request: CatalogueExtractionRequest,
  ): Promise<ValidatedExtractionSource[]> {
    const validated: ValidatedExtractionSource[] = [];

    if (request.files && request.files.length > 0) {
      for (let i = 0; i < request.files.length; i++) {
        const file = request.files[i];
        if (!file) continue;
        const bytes = decodeStrictBase64(file.base64Content);
        validated.push(
          validateExtractionBytes({
            sourceIndex: validated.length,
            filename: file.filename,
            declaredMimeType: file.declaredMimeType,
            bytes,
            base64Content: file.base64Content.replace(/\s+/g, ""),
          }),
        );
      }
    }

    if (request.mediaIds && request.mediaIds.length > 0) {
      const storageProvider =
        this.storageProviderOverride ?? (await import("@/lib/media/storage")).getStorageProvider();
      for (const mediaId of request.mediaIds) {
        const { data: mediaRow, error } = await supabase
          .from("media_items")
          .select("*")
          .eq("id", mediaId)
          .eq("business_id", businessId)
          .maybeSingle();

        if (error || !mediaRow) {
          throw new TenantAccessError("Media item not found for this business", "NOT_FOUND", 404);
        }

        if (mediaRow.status !== "ready" || !mediaRow.verified_at) {
          throw new CatalogueInputValidationError(
            "MEDIA_NOT_READY",
            409,
            "Media asset must pass upload finalization and verification before extraction",
          );
        }

        const rawBytes = await storageProvider.getObjectBytes({
          bucket: mediaRow.bucket,
          key: mediaRow.object_key,
          maxBytes: 10 * 1024 * 1024,
        });

        if (!rawBytes || rawBytes.length === 0) {
          throw new CatalogueInputValidationError(
            "MEDIA_OBJECT_MISSING",
            404,
            "Verified media bytes could not be retrieved from storage",
          );
        }

        validated.push(
          validateExtractionBytes({
            sourceIndex: validated.length,
            mediaId: mediaRow.id,
            filename: mediaRow.original_filename,
            declaredMimeType: mediaRow.detected_content_type || mediaRow.declared_content_type,
            bytes: rawBytes,
          }),
        );
      }
    }

    if (validated.length === 0) {
      throw new AiInvalidRequestError("No valid media or file sources provided for extraction");
    }

    return validated;
  }

  private async resolveAuthorizedOperator(
    supabase: SupabaseClient<Database>,
    businessId: string,
    locationId?: string,
  ): Promise<{
    actor: AuthorizedConversationActor;
    currencyCode: string;
  }> {
    if (this.authorizer) {
      const actor = await this.authorizer.authorize({ businessId, locationId });
      return { actor, currencyCode: "INR" };
    }

    const access = await assertBusinessAccess(supabase, businessId, {
      requiredPermission: "business:view",
      requiredLocationId: locationId,
    });

    const workspaceId = access.business.workspace_id;
    if (!workspaceId) {
      throw new TenantAccessError(
        "Business record lacks valid workspace tenancy",
        "TENANT_MISMATCH",
        403,
      );
    }

    let planId = "starter";
    const { data: subscription } = await supabase
      .from("subscriptions")
      .select("plan_id, status")
      .eq("workspace_id", workspaceId)
      .in("status", ["active", "trialing", "grace_period"])
      .maybeSingle();

    if (subscription?.plan_id) {
      planId = normalizePlanId(subscription.plan_id);
    }

    const addressConfig = access.business.address_configuration as
      Record<string, unknown> | null | undefined;
    const city =
      typeof addressConfig?.city === "string" && addressConfig.city.trim().length > 0
        ? addressConfig.city.trim()
        : "India";

    const businessName =
      access.business.trade_name?.trim() || access.business.legal_name?.trim() || "VyapOne Store";

    const effectiveRole =
      access.effectiveRole === "owner" ||
      access.effectiveRole === "manager" ||
      access.effectiveRole === "cashier" ||
      access.effectiveRole === "staff"
        ? access.effectiveRole
        : "owner";

    return {
      actor: {
        workspaceId,
        businessId: access.business.id,
        userId: access.callerUserId,
        effectiveRole,
        planId,
        businessName,
        niche: access.business.category || "other_business",
        city,
        preferredLanguage: "en",
        locationId: access.locationId,
      },
      currencyCode: (access.business.currency_code || "INR").trim().toUpperCase(),
    };
  }
}

function generateId(prefix: string): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
}

let defaultExtractionService: CatalogueExtractionService | null = null;

export function getCatalogueExtractionService(): CatalogueExtractionService {
  if (!defaultExtractionService) {
    defaultExtractionService = new CatalogueExtractionService();
  }
  return defaultExtractionService;
}
