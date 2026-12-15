import type { SupabaseClient } from "@supabase/supabase-js";
import { recordAuditEvent } from "@/lib/audit/service";
import { assertBusinessAccess, TenantAccessError } from "@/lib/auth/tenant-access";
import { hasBusinessPermission } from "@/lib/businesses/permissions";
import type { BusinessPermission, BusinessRole } from "@/lib/businesses/types";
import type { Database } from "@/lib/supabase/types";
import { sanitizeSecretText } from "../errors";
import type {
  AuthorizedConversationActor,
  EffectiveOrchestratorRole,
  IConversationAuthorizer,
} from "../orchestrator/types";
import type { PromptChannel } from "../prompts/types";
import { retrieveRelevantMemories, type AuthoritativeBusinessFactsSnapshot } from "./retriever";
import { inspectAndSanitizeMemoryCandidate } from "./sanitizer";
import {
  MemoryPersistenceUnavailableError,
  UnprovisionedDurableMemoryStore,
  type IMemoryStore,
} from "./store";
import {
  ApproveMemoryInputSchema,
  CaptureMemoryCandidateInputSchema,
  DeleteMemoryInputSchema,
  MEMORY_SCHEMA_VERSION,
  RetrieveMemoryContextInputSchema,
  UpdateMemoryInputSchema,
  UpsertShopProfileInputSchema,
  type ApproveMemoryInput,
  type BusinessMemoryRecord,
  type CaptureMemoryCandidateInput,
  type DeleteMemoryInput,
  type MemoryInspectionSummary,
  type MemoryVerificationStatus,
  type RetrieveMemoryContextInput,
  type SafeMemoryRetrievalResult,
  type ShopProfilePreferences,
  type UpdateMemoryInput,
  type UpsertShopProfileInput,
} from "./types";

const BUSINESS_ROLES = new Set<string>(["owner", "manager", "cashier", "staff"]);

function roleHasPermission(
  role: EffectiveOrchestratorRole,
  permission: BusinessPermission,
): boolean {
  if (role === "customer") return false;
  if (role === "reseller") {
    return permission === "business:view" || permission === "business:update_profile";
  }
  if (BUSINESS_ROLES.has(role)) {
    return hasBusinessPermission(role as BusinessRole, permission);
  }
  return false;
}

export class BusinessMemoryError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly status: number = 400,
  ) {
    super(sanitizeSecretText(message));
    this.name = "BusinessMemoryError";
  }
}

export interface BusinessMemoryServiceConfig {
  store?: IMemoryStore;
  authorizer?: IConversationAuthorizer;
  supabase?: SupabaseClient<Database>;
  auditRecorder?: typeof recordAuditEvent;
}

/**
 * Server-only Per-Business Memory & Safe Context Retrieval service (`VO-058`).
 * Enforces:
 * - Server-derived tenant & role authorization (`assertBusinessAccess` / `IConversationAuthorizer`)
 * - Strict PII/secret rejection & sanitization before persistence
 * - Distinction between verified facts, confirmed preferences, and unverified/AI-inferred claims
 * - Anti-self-approval guards (AI outputs cannot confirm durable memory)
 * - Fail-closed `501` unprovisioned guard for persistent management operations vs safe chat fallback
 */
export class BusinessMemoryService {
  private readonly store: IMemoryStore;
  private readonly authorizer?: IConversationAuthorizer;
  private readonly supabase?: SupabaseClient<Database>;
  private readonly auditRecorder: typeof recordAuditEvent;

  constructor(config: BusinessMemoryServiceConfig = {}) {
    this.store = config.store ?? new UnprovisionedDurableMemoryStore();
    this.authorizer = config.authorizer;
    this.supabase = config.supabase;
    this.auditRecorder = config.auditRecorder ?? recordAuditEvent;
  }

  getStore(): IMemoryStore {
    return this.store;
  }

  /**
   * Captures a candidate memory item, applying sensitivity checks, deduplication,
   * conflict detection, and explicit approval enforcement before persistence.
   */
  async captureCandidate(
    rawInput: CaptureMemoryCandidateInput,
    supabaseOverride?: SupabaseClient<Database>,
  ): Promise<{
    memory: BusinessMemoryRecord;
    created: boolean;
    deduplicated: boolean;
    conflictDetected: boolean;
  }> {
    const parsed = CaptureMemoryCandidateInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new BusinessMemoryError(
        `Invalid memory candidate: ${issue?.path.join(".") || "payload"} ${issue?.message ?? "invalid"}`,
        "INVALID_MEMORY_INPUT",
        400,
      );
    }

    const input = parsed.data;
    const db = supabaseOverride ?? this.supabase;
    const actor = await this.authorizeActor(input.businessId, "business:update_profile", db);

    // Block AI or tool outputs from impersonating user approval
    if (
      input.explicitlyApprovedByUser &&
      input.approvalSource !== "explicit_user_ui" &&
      input.approvalSource !== "verified_db_sync"
    ) {
      throw new BusinessMemoryError(
        "AI responses or tool outputs cannot mark a memory as user-approved",
        "INVALID_APPROVAL_SOURCE",
        403,
      );
    }

    const inspection = inspectAndSanitizeMemoryCandidate({
      category: input.category,
      factKey: input.factKey,
      label: input.label,
      valueText: input.valueText,
    });

    if (!inspection.allowed) {
      throw new BusinessMemoryError(
        inspection.rejectionReason ?? "Memory candidate contains prohibited sensitive data",
        inspection.rejectionCode ?? "RESTRICTED_PII_REJECTED",
        400,
      );
    }

    // AI inferences, temporary context, and unverified statements NEVER auto-promote to verified truth
    const canVerifyImmediately =
      (input.provenance === "confirmed_db" && input.approvalSource === "verified_db_sync") ||
      (input.explicitlyApprovedByUser &&
        input.approvalSource === "explicit_user_ui" &&
        input.provenance !== "ai_inferred" &&
        input.provenance !== "temporary_context");

    const verificationStatus: MemoryVerificationStatus = canVerifyImmediately
      ? "verified"
      : "awaiting_approval";

    const now = new Date().toISOString();
    const expiresAt =
      input.expiresInDays != null
        ? new Date(Date.now() + input.expiresInDays * 24 * 60 * 60 * 1000).toISOString()
        : input.provenance === "temporary_context"
          ? new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
          : null;

    const res = await this.store.upsertMemoryCandidate({
      record: {
        schemaVersion: MEMORY_SCHEMA_VERSION,
        workspaceId: actor.workspaceId,
        businessId: actor.businessId,
        locationId: input.locationId ?? actor.locationId ?? null,
        category: input.category,
        factKey: inspection.normalizedFactKey,
        label: inspection.sanitizedLabel,
        valueText: inspection.sanitizedValueText,
        structuredValue: input.structuredValue ?? null,
        tags: input.tags,
        provenance: input.provenance,
        verificationStatus,
        approvalSource: canVerifyImmediately ? input.approvalSource : "none",
        lifecycleStatus: "active",
        confidenceScore: canVerifyImmediately
          ? 1
          : input.provenance === "ai_inferred" || input.provenance === "temporary_context"
            ? 0.4
            : 0.7,
        createdByUserId: actor.userId,
        updatedByUserId: actor.userId,
        approvedByUserId: canVerifyImmediately ? actor.userId : null,
        lastVerifiedAt: canVerifyImmediately ? now : null,
        expiresAt,
        deletedAt: null,
      },
      expectedVersion: input.expectedVersion,
    });

    await this.recordAuditSafely(db, {
      workspaceId: actor.workspaceId,
      businessId: actor.businessId,
      actorUserId: actor.userId,
      action: "ai.memory.captured",
      resource: `business_memory:${res.memory.id}`,
      metadata: {
        category: res.memory.category,
        factKey: res.memory.factKey,
        verificationStatus: res.memory.verificationStatus,
        provenance: res.memory.provenance,
        conflictDetected: res.conflictDetected,
        deduplicated: res.deduplicated,
      },
    });

    return res;
  }

  /**
   * Updates editable Shop Profile preferences (`aap`/`tum`, tone, delivery area, policies).
   */
  async upsertShopProfile(
    rawInput: UpsertShopProfileInput,
    supabaseOverride?: SupabaseClient<Database>,
  ): Promise<{ preferences: ShopProfilePreferences; version: number; updatedAt: string }> {
    const parsed = UpsertShopProfileInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new BusinessMemoryError(
        "Invalid shop profile preferences",
        "INVALID_MEMORY_INPUT",
        400,
      );
    }

    const input = parsed.data;
    if (input.approvalSource !== "explicit_user_ui") {
      throw new BusinessMemoryError(
        "Only explicit user confirmation can update shop profile memory",
        "INVALID_APPROVAL_SOURCE",
        403,
      );
    }

    const db = supabaseOverride ?? this.supabase;
    const actor = await this.authorizeActor(input.businessId, "business:update_profile", db);

    // Inspect string fields inside ShopProfile against secret/KYC rejection rules
    for (const [k, v] of Object.entries(input.preferences)) {
      if (typeof v === "string" && v.trim().length >= 2) {
        const check = inspectAndSanitizeMemoryCandidate({
          category: "shop_profile",
          factKey: `shop_profile_${k}`,
          label: k,
          valueText: v,
        });
        if (!check.allowed) {
          throw new BusinessMemoryError(
            check.rejectionReason ?? "Shop profile contains prohibited sensitive data",
            check.rejectionCode ?? "RESTRICTED_PII_REJECTED",
            400,
          );
        }
      }
    }

    const saved = await this.store.upsertShopProfile({
      workspaceId: actor.workspaceId,
      businessId: actor.businessId,
      actorUserId: actor.userId,
      preferences: input.preferences,
      expectedVersion: input.expectedVersion,
    });

    await this.recordAuditSafely(db, {
      workspaceId: actor.workspaceId,
      businessId: actor.businessId,
      actorUserId: actor.userId,
      action: "ai.shop_profile.updated",
      resource: `shop_profile:${actor.businessId}`,
      metadata: {
        updatedFields: Object.keys(input.preferences),
        version: saved.version,
      },
    });

    return saved;
  }

  /**
   * Explicitly approves or rejects an unverified or conflicting candidate memory.
   */
  async confirmOrRejectMemory(
    rawInput: ApproveMemoryInput,
    supabaseOverride?: SupabaseClient<Database>,
  ): Promise<BusinessMemoryRecord> {
    const parsed = ApproveMemoryInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new BusinessMemoryError("Invalid memory approval payload", "INVALID_MEMORY_INPUT", 400);
    }

    const input = parsed.data;
    if (input.approvalSource !== "explicit_user_ui") {
      throw new BusinessMemoryError(
        "AI responses or tool outputs cannot approve memory records",
        "INVALID_APPROVAL_SOURCE",
        403,
      );
    }

    const db = supabaseOverride ?? this.supabase;
    const actor = await this.authorizeActor(input.businessId, "business:update_profile", db);

    const existing = await this.store.getMemoryById({
      workspaceId: actor.workspaceId,
      businessId: actor.businessId,
      memoryId: input.memoryId,
    });
    if (!existing) {
      throw new BusinessMemoryError("Memory record not found", "MEMORY_NOT_FOUND", 404);
    }

    const now = new Date().toISOString();
    const isApprove = input.decision === "approve";
    const updated = await this.store.updateMemory({
      workspaceId: actor.workspaceId,
      businessId: actor.businessId,
      memoryId: existing.id,
      actorUserId: actor.userId,
      verificationStatus: isApprove ? "verified" : "rejected",
      approvalSource: isApprove ? "explicit_user_ui" : "none",
      approvedByUserId: isApprove ? actor.userId : null,
      lastVerifiedAt: isApprove ? now : null,
      expectedVersion: input.expectedVersion,
    });

    if (!updated) {
      throw new BusinessMemoryError("Memory record no longer exists", "MEMORY_NOT_FOUND", 404);
    }

    await this.recordAuditSafely(db, {
      workspaceId: actor.workspaceId,
      businessId: actor.businessId,
      actorUserId: actor.userId,
      action: isApprove ? "ai.memory.confirmed" : "ai.memory.rejected",
      resource: `business_memory:${updated.id}`,
      metadata: {
        category: updated.category,
        factKey: updated.factKey,
        decision: input.decision,
        version: updated.version,
      },
    });

    return updated;
  }

  /**
   * Edits an existing memory record (e.g., correcting inaccurate fact or extending retention).
   */
  async updateMemory(
    rawInput: UpdateMemoryInput,
    supabaseOverride?: SupabaseClient<Database>,
  ): Promise<BusinessMemoryRecord> {
    const parsed = UpdateMemoryInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new BusinessMemoryError("Invalid memory update payload", "INVALID_MEMORY_INPUT", 400);
    }

    const input = parsed.data;
    if (input.approvalSource !== "explicit_user_ui") {
      throw new BusinessMemoryError(
        "AI responses cannot modify confirmed business memory directly",
        "INVALID_APPROVAL_SOURCE",
        403,
      );
    }

    const db = supabaseOverride ?? this.supabase;
    const actor = await this.authorizeActor(input.businessId, "business:update_profile", db);

    const existing = await this.store.getMemoryById({
      workspaceId: actor.workspaceId,
      businessId: actor.businessId,
      memoryId: input.memoryId,
    });
    if (!existing || existing.lifecycleStatus === "deleted") {
      throw new BusinessMemoryError("Memory record not found", "MEMORY_NOT_FOUND", 404);
    }

    let safeLabel: string | undefined;
    let safeValue: string | undefined;

    if (input.label || input.valueText) {
      const check = inspectAndSanitizeMemoryCandidate({
        category: existing.category,
        factKey: existing.factKey,
        label: input.label ?? existing.label,
        valueText: input.valueText ?? existing.valueText,
      });
      if (!check.allowed) {
        throw new BusinessMemoryError(
          check.rejectionReason ?? "Memory update contains prohibited sensitive data",
          check.rejectionCode ?? "RESTRICTED_PII_REJECTED",
          400,
        );
      }
      safeLabel = check.sanitizedLabel;
      safeValue = check.sanitizedValueText;
    }

    const now = new Date().toISOString();
    const nextExpiresAt =
      input.expiresInDays === undefined
        ? undefined
        : input.expiresInDays === null
          ? null
          : new Date(Date.now() + input.expiresInDays * 24 * 60 * 60 * 1000).toISOString();

    const updated = await this.store.updateMemory({
      workspaceId: actor.workspaceId,
      businessId: actor.businessId,
      memoryId: existing.id,
      actorUserId: actor.userId,
      label: safeLabel,
      valueText: safeValue,
      tags: input.tags,
      expiresAt: nextExpiresAt,
      verificationStatus: "verified",
      approvalSource: "explicit_user_ui",
      approvedByUserId: actor.userId,
      lastVerifiedAt: now,
      expectedVersion: input.expectedVersion,
    });

    if (!updated) {
      throw new BusinessMemoryError("Memory record not found", "MEMORY_NOT_FOUND", 404);
    }

    await this.recordAuditSafely(db, {
      workspaceId: actor.workspaceId,
      businessId: actor.businessId,
      actorUserId: actor.userId,
      action: "ai.memory.updated",
      resource: `business_memory:${updated.id}`,
      metadata: {
        category: updated.category,
        factKey: updated.factKey,
        version: updated.version,
      },
    });

    return updated;
  }

  /**
   * Soft-deletes ("forgets") a business memory so it can never appear in retrieval again.
   */
  async deleteMemory(
    rawInput: DeleteMemoryInput,
    supabaseOverride?: SupabaseClient<Database>,
  ): Promise<BusinessMemoryRecord> {
    const parsed = DeleteMemoryInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new BusinessMemoryError("Invalid delete memory payload", "INVALID_MEMORY_INPUT", 400);
    }

    const input = parsed.data;
    const db = supabaseOverride ?? this.supabase;
    const actor = await this.authorizeActor(input.businessId, "business:update_profile", db);

    const deleted = await this.store.softDeleteMemory({
      workspaceId: actor.workspaceId,
      businessId: actor.businessId,
      memoryId: input.memoryId,
      actorUserId: actor.userId,
    });

    if (!deleted) {
      throw new BusinessMemoryError("Memory record not found", "MEMORY_NOT_FOUND", 404);
    }

    await this.recordAuditSafely(db, {
      workspaceId: actor.workspaceId,
      businessId: actor.businessId,
      actorUserId: actor.userId,
      action: "ai.memory.deleted",
      resource: `business_memory:${deleted.id}`,
      metadata: {
        category: deleted.category,
        factKey: deleted.factKey,
        deletedAt: deleted.deletedAt,
      },
    });

    return deleted;
  }

  /**
   * Inspects all active/pending memories and shop profile for owner/manager control surfaces.
   * Requires `business:update_profile` permission. Fails closed `501` if durable store absent.
   */
  async inspectMemories(
    businessId: string,
    supabaseOverride?: SupabaseClient<Database>,
  ): Promise<MemoryInspectionSummary> {
    const db = supabaseOverride ?? this.supabase;
    const actor = await this.authorizeActor(businessId, "business:update_profile", db);

    const [profileRes, memories] = await Promise.all([
      this.store.getShopProfile({ workspaceId: actor.workspaceId, businessId: actor.businessId }),
      this.store.listMemories({ workspaceId: actor.workspaceId, businessId: actor.businessId }),
    ]);

    return {
      businessId: actor.businessId,
      workspaceId: actor.workspaceId,
      shopProfile: profileRes?.preferences ?? null,
      shopProfileVersion: profileRes?.version ?? null,
      shopProfileUpdatedAt: profileRes?.updatedAt ?? null,
      memories,
      persistenceAvailable: true,
    };
  }

  /**
   * Standalone authorized context retrieval entry point.
   * Derives tenant & role strictly from server session (`business:view`).
   */
  async retrieveSafeContext(
    rawInput: RetrieveMemoryContextInput,
    supabaseOverride?: SupabaseClient<Database>,
  ): Promise<SafeMemoryRetrievalResult> {
    const parsed = RetrieveMemoryContextInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new BusinessMemoryError(
        "Invalid memory retrieval request",
        "INVALID_MEMORY_INPUT",
        400,
      );
    }

    const input = parsed.data;
    const db = supabaseOverride ?? this.supabase;
    const actor = await this.authorizeActor(input.businessId, "business:view", db);

    return this.retrieveSafeContextForActor({
      actor,
      query: input.query,
      channel: input.channel,
      maxItems: input.maxItems,
      maxChars: input.maxChars,
      fallbackOnStoreError: false,
      supabaseOverride: db,
    });
  }

  /**
   * Safe context retrieval bound to an already server-authorized `AuthorizedConversationActor`.
   * Used by `VO-052` Conversation Orchestrator; can degrade cleanly (`fallbackUsed: true`)
   * so storage/unprovisioned errors never crash ordinary Vya conversations.
   */
  async retrieveSafeContextForActor(params: {
    actor: AuthorizedConversationActor;
    query: string;
    channel: PromptChannel;
    maxItems?: number;
    maxChars?: number;
    authoritativeBusiness?: AuthoritativeBusinessFactsSnapshot;
    fallbackOnStoreError?: boolean;
    supabaseOverride?: SupabaseClient<Database>;
  }): Promise<SafeMemoryRetrievalResult> {
    const {
      actor,
      query,
      channel,
      maxItems = 8,
      maxChars = 1800,
      authoritativeBusiness,
      fallbackOnStoreError = true,
    } = params;

    try {
      const [profileRes, memories] = await Promise.all([
        this.store.getShopProfile({ workspaceId: actor.workspaceId, businessId: actor.businessId }),
        this.store.listMemories({ workspaceId: actor.workspaceId, businessId: actor.businessId }),
      ]);

      return retrieveRelevantMemories({
        workspaceId: actor.workspaceId,
        businessId: actor.businessId,
        businessName: actor.businessName,
        channel,
        effectiveRole: actor.effectiveRole,
        query,
        shopProfile: profileRes?.preferences ?? null,
        candidates: memories,
        authoritativeBusiness: authoritativeBusiness ?? {
          businessName: actor.businessName,
          city: actor.city,
          preferredLanguage: actor.preferredLanguage,
        },
        maxItems,
        maxChars,
      });
    } catch (err) {
      if (fallbackOnStoreError) {
        return {
          businessId: actor.businessId,
          workspaceId: actor.workspaceId,
          channel,
          effectiveRole: actor.effectiveRole,
          shopProfile: null,
          items: [],
          excludedStaleOrConflictingCount: 0,
          excludedPendingOrIneligibleCount: 0,
          totalChars: 0,
          fencedMemoryBlock: null,
          precedenceNotice:
            err instanceof MemoryPersistenceUnavailableError
              ? "Durable business memory storage is not provisioned yet; continuing with verified database tools only."
              : "Memory retrieval unavailable; continuing with verified database tools only.",
          fallbackUsed: true,
        };
      }
      throw err;
    }
  }

  private async authorizeActor(
    businessId: string,
    requiredPermission: BusinessPermission,
    supabaseOverride?: SupabaseClient<Database>,
  ): Promise<AuthorizedConversationActor> {
    if (this.authorizer) {
      const actor = await this.authorizer.authorize({ businessId });
      if (!roleHasPermission(actor.effectiveRole, requiredPermission)) {
        throw new TenantAccessError(
          `Role '${actor.effectiveRole}' lacks '${requiredPermission}' permission for business memory`,
          "FORBIDDEN",
          403,
        );
      }
      return actor;
    }

    const db = supabaseOverride ?? this.supabase;
    if (!db) {
      throw new TenantAccessError(
        "Server authentication context is required for business memory access",
        "UNAUTHENTICATED",
        401,
      );
    }

    const access = await assertBusinessAccess(db, businessId, {
      requiredPermission,
    });
    if (!access.business.workspace_id) {
      throw new TenantAccessError(
        "Business record lacks valid workspace tenancy",
        "TENANT_MISMATCH",
        403,
      );
    }

    const addressConfig = access.business.address_configuration as
      Record<string, unknown> | null | undefined;
    const city =
      typeof addressConfig?.city === "string" && addressConfig.city.trim().length > 0
        ? addressConfig.city.trim()
        : "India";

    const role: EffectiveOrchestratorRole =
      access.effectiveRole === "owner" ||
      access.effectiveRole === "manager" ||
      access.effectiveRole === "cashier" ||
      access.effectiveRole === "staff"
        ? access.effectiveRole
        : "owner";

    return {
      userId: access.callerUserId,
      workspaceId: access.business.workspace_id,
      businessId: access.business.id,
      businessName: access.business.trade_name || access.business.legal_name,
      niche: access.business.category || "local_commerce",
      city,
      effectiveRole: role,
      locationId: access.locationId,
    };
  }

  private async recordAuditSafely(
    db: SupabaseClient<Database> | undefined,
    input: {
      workspaceId: string;
      businessId: string;
      actorUserId: string;
      action: string;
      resource: string;
      metadata: Record<string, unknown>;
    },
  ): Promise<void> {
    if (!db) return;
    try {
      await this.auditRecorder(db, input);
    } catch {
      // Do not roll back validated memory lifecycle mutations if audit insert is unmocked
    }
  }
}
