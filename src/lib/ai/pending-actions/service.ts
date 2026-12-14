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
import { computePendingActionPayloadHash, projectConfirmationCardForState } from "./card";
import { MutationActionRegistry, PendingActionError, getMutationActionRegistry } from "./registry";
import { UnprovisionedDurablePendingActionStore, type IPendingActionStore } from "./store";
import {
  ConfirmPendingActionInputSchema,
  ProposePendingActionInputSchema,
  type ApprovedMutationActionType,
  type ConfirmPendingActionInput,
  type ConfirmationCardModel,
  type PendingActionExecutionResult,
  type PendingActionPayloadMap,
  type PendingActionRecord,
  type ProposePendingActionInput,
} from "./types";

const BUSINESS_ROLES = new Set<string>(["owner", "manager", "cashier", "staff"]);

function roleHasMutationPermission(
  role: EffectiveOrchestratorRole,
  permission: BusinessPermission,
  requireSovereignOwner?: boolean,
): boolean {
  if (role === "customer") {
    return false;
  }
  if (requireSovereignOwner) {
    return role === "owner";
  }
  if (role === "reseller") {
    return (
      permission === "business:view" ||
      permission === "business:view_reports" ||
      permission === "business:update_profile" ||
      permission === "business:manage_locations"
    );
  }
  if (BUSINESS_ROLES.has(role)) {
    return hasBusinessPermission(role as BusinessRole, permission);
  }
  return false;
}

export interface PendingActionServiceConfig {
  registry?: MutationActionRegistry;
  store?: IPendingActionStore;
  authorizer?: IConversationAuthorizer;
  supabase?: SupabaseClient<Database>;
  auditRecorder?: typeof recordAuditEvent;
}

export interface ProposeActionResponse {
  readonly action: PendingActionRecord;
  readonly confirmationCard: ConfirmationCardModel;
  readonly deduplicated: boolean;
}

export interface ResolvePendingActionResponse {
  readonly executed: boolean;
  readonly deduplicated: boolean;
  readonly action: PendingActionRecord;
  readonly confirmationCard: ConfirmationCardModel;
  readonly result?: PendingActionExecutionResult;
}

/**
 * Orchestrates the PendingAction lifecycle (`VO-056`):
 * - `proposeAction`: validates & persists proposed mutation with tamper-evident hash + expiry
 * - `confirmAndExecuteAction`: requires explicit user confirmation UI, reloads authoritative action,
 *   re-verifies authentication, role, tenancy, expiry, payload hash, and claims atomically
 */
export class PendingActionService {
  private readonly registry: MutationActionRegistry;
  private readonly store: IPendingActionStore;
  private readonly authorizer?: IConversationAuthorizer;
  private readonly supabase?: SupabaseClient<Database>;
  private readonly auditRecorder: typeof recordAuditEvent;

  constructor(config: PendingActionServiceConfig = {}) {
    this.registry = config.registry ?? getMutationActionRegistry();
    this.store = config.store ?? new UnprovisionedDurablePendingActionStore();
    this.authorizer = config.authorizer;
    this.supabase = config.supabase;
    this.auditRecorder = config.auditRecorder ?? recordAuditEvent;
  }

  getStore(): IPendingActionStore {
    return this.store;
  }

  async proposeAction(
    rawInput: ProposePendingActionInput,
    supabaseOverride?: SupabaseClient<Database>,
  ): Promise<ProposeActionResponse> {
    const parsed = ProposePendingActionInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new PendingActionError(
        "INVALID_ACTION_REQUEST",
        400,
        `Invalid PendingAction request: ${issue?.path.join(".") || "payload"} ${
          issue?.message ?? "validation failed"
        }`,
      );
    }

    const input = parsed.data;
    const requestId = input.requestId ?? generateId("req");
    const traceId = input.traceId ?? generateId("trc");

    const registered = this.registry.get(input.actionType);
    if (!registered) {
      throw new PendingActionError(
        "UNKNOWN_ACTION_TYPE",
        400,
        `Action type '${sanitizeSecretText(input.actionType)}' is not an approved mutation action`,
      );
    }

    const dbClient = supabaseOverride ?? this.supabase;
    if (!dbClient) {
      throw new TenantAccessError(
        "Authenticated server session is required to propose a PendingAction",
        "UNAUTHENTICATED",
        401,
      );
    }

    const actor = await this.authorizeActor(dbClient, {
      businessId: input.businessId,
      locationId: input.locationId,
      requiredPermission: registered.definition.requiredPermission,
      requireSovereignOwner: registered.definition.requireSovereignOwner,
    });

    if (
      !registered.definition.allowedRoles.includes(actor.effectiveRole) ||
      !roleHasMutationPermission(
        actor.effectiveRole,
        registered.definition.requiredPermission,
        registered.definition.requireSovereignOwner,
      )
    ) {
      throw new TenantAccessError(
        `Role '${actor.effectiveRole}' is not permitted to propose '${registered.definition.actionType}'`,
        "FORBIDDEN",
        403,
      );
    }

    const payloadValidation = registered.definition.inputSchema.safeParse(input.payload);
    if (!payloadValidation.success) {
      const issue = payloadValidation.error.issues[0];
      throw new PendingActionError(
        "INVALID_ACTION_PAYLOAD",
        400,
        `Invalid payload for '${registered.definition.actionType}': ${
          issue?.path.join(".") || "payload"
        } ${issue?.message ?? "validation failed"}`,
      );
    }

    const actionId = generateId("pact");
    const createdAtIso = new Date().toISOString();
    const expiresAtIso = new Date(Date.now() + input.ttlMs).toISOString();
    const initialStatus = input.awaitConfirmationImmediately
      ? ("awaiting_confirmation" as const)
      : ("proposed" as const);

    const validatedPayload =
      payloadValidation.data as PendingActionPayloadMap[ApprovedMutationActionType];
    const payloadHash = await computePendingActionPayloadHash({
      actionType: registered.definition.actionType,
      workspaceId: actor.workspaceId,
      businessId: actor.businessId,
      targetResourceId: input.targetResourceId,
      payload: validatedPayload,
    });

    const partialCard = registered.definition.buildCardContent({
      actionId,
      businessId: actor.businessId,
      businessName: actor.businessName,
      payload: validatedPayload as never,
      status: initialStatus,
      expiresAt: expiresAtIso,
    });

    const confirmationCard = {
      ...partialCard,
      actionId,
      actionType: registered.definition.actionType,
      status: initialStatus,
      expiresAt: expiresAtIso,
    };

    const record: PendingActionRecord = {
      id: actionId,
      actionType: registered.definition.actionType,
      workspaceId: actor.workspaceId,
      businessId: actor.businessId,
      locationId: actor.locationId ?? null,
      initiatingUserId: actor.userId,
      initiatingRole: actor.effectiveRole,
      originSource: input.originSource,
      targetResourceType: registered.definition.targetResourceType,
      targetResourceId: input.targetResourceId,
      payload: validatedPayload,
      payloadHash,
      idempotencyKey: input.idempotencyKey,
      status: initialStatus,
      createdAt: createdAtIso,
      expiresAt: expiresAtIso,
      confirmationCard,
      requestId,
      traceId,
    };

    const stored = await this.store.createOrFindByIdempotency(record);

    if (!stored.deduplicated) {
      await this.emitAuditSafely(dbClient, {
        workspaceId: actor.workspaceId,
        businessId: actor.businessId,
        actorUserId: actor.userId,
        action: "ai.pending_action.proposed",
        resource: "pending_actions",
        metadata: {
          actionId: stored.action.id,
          actionType: stored.action.actionType,
          targetResourceId: stored.action.targetResourceId,
          originSource: stored.action.originSource,
          requestId,
          traceId,
        },
      });
    }

    return {
      action: stored.action,
      confirmationCard: stored.action.confirmationCard,
      deduplicated: stored.deduplicated,
    };
  }

  /**
   * Resolves a user's explicit confirmation, rejection, or cancellation decision.
   * Performs all 9 server-side confirmation & execution safety checks cleanly.
   */
  async confirmAndExecuteAction(
    rawInput: ConfirmPendingActionInput,
    supabaseOverride?: SupabaseClient<Database>,
  ): Promise<ResolvePendingActionResponse> {
    const parsed = ConfirmPendingActionInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new PendingActionError(
        "INVALID_CONFIRMATION_REQUEST",
        400,
        `Invalid confirmation input: ${issue?.path.join(".") || "payload"} ${
          issue?.message ?? "validation failed"
        }`,
      );
    }

    const input = parsed.data;
    const requestId = input.requestId ?? generateId("req");
    const traceId = input.traceId ?? generateId("trc");

    // Step 0: Reject any confirmation originating from AI text, tools, or automation
    if (input.decision === "confirm" && input.confirmationSource !== "explicit_user_ui") {
      throw new PendingActionError(
        "NON_USER_APPROVAL_REJECTED",
        403,
        "Only explicit authenticated user confirmation can approve a PendingAction",
      );
    }

    const dbClient = supabaseOverride ?? this.supabase;
    if (!dbClient) {
      throw new TenantAccessError(
        "Authenticated server session is required to resolve a PendingAction",
        "UNAUTHENTICATED",
        401,
      );
    }

    // Reauthenticate & resolve current actor and workspace scope before reloading action
    const actor = await this.authorizeActor(dbClient, {
      businessId: input.businessId,
    });

    // Step 1: Reload PendingAction strictly scoped by authoritative workspaceId + businessId
    const existing = await this.store.getActionById({
      workspaceId: actor.workspaceId,
      businessId: actor.businessId,
      actionId: input.actionId,
    });

    if (!existing) {
      throw new TenantAccessError("PendingAction not found", "NOT_FOUND", 404);
    }

    const registered = this.registry.get(existing.actionType);
    if (!registered) {
      throw new PendingActionError(
        "UNKNOWN_ACTION_TYPE",
        400,
        `Registered handler unavailable for action '${existing.actionType}'`,
      );
    }

    // Step 2-3: Re-authorize current actor against action-specific role, permission & sovereignty
    const verifiedActor = await this.authorizeActor(dbClient, {
      businessId: existing.businessId,
      locationId: existing.locationId ?? undefined,
      requiredPermission: registered.definition.requiredPermission,
      requireSovereignOwner: registered.definition.requireSovereignOwner,
    });

    if (verifiedActor.workspaceId !== existing.workspaceId) {
      throw new TenantAccessError(
        "Workspace tenancy mismatch on PendingAction",
        "TENANT_MISMATCH",
        403,
      );
    }

    if (
      !registered.definition.allowedRoles.includes(verifiedActor.effectiveRole) ||
      !roleHasMutationPermission(
        verifiedActor.effectiveRole,
        registered.definition.requiredPermission,
        registered.definition.requireSovereignOwner,
      )
    ) {
      throw new TenantAccessError(
        `Role '${verifiedActor.effectiveRole}' lacks permission to resolve '${existing.actionType}'`,
        "FORBIDDEN",
        403,
      );
    }

    // Step 4: Check payload integrity (recompute hash + verify caller expectation if supplied)
    const recomputedHash = await computePendingActionPayloadHash({
      actionType: existing.actionType,
      workspaceId: existing.workspaceId,
      businessId: existing.businessId,
      targetResourceId: existing.targetResourceId,
      payload: existing.payload,
    });

    if (
      recomputedHash !== existing.payloadHash ||
      (input.expectedPayloadHash && input.expectedPayloadHash !== existing.payloadHash)
    ) {
      throw new PendingActionError(
        "PAYLOAD_INTEGRITY_MISMATCH",
        409,
        "PendingAction payload integrity verification failed; propose a fresh action",
      );
    }

    // Step 5: Verify expiration before allowing confirmation or rejection state changes
    if (
      (existing.status === "proposed" || existing.status === "awaiting_confirmation") &&
      Date.now() > Date.parse(existing.expiresAt)
    ) {
      await this.store.transitionState({
        workspaceId: existing.workspaceId,
        businessId: existing.businessId,
        actionId: existing.id,
        toStatus: "expired",
      });
      await this.emitAuditSafely(dbClient, {
        workspaceId: existing.workspaceId,
        businessId: existing.businessId,
        actorUserId: verifiedActor.userId,
        action: "ai.pending_action.expired",
        resource: "pending_actions",
        metadata: { actionId: existing.id, actionType: existing.actionType, requestId, traceId },
      });
      throw new PendingActionError(
        "ACTION_EXPIRED",
        410,
        "PendingAction expired before confirmation; please request a new confirmation card",
      );
    }

    // Handle explicit rejection or cancellation
    if (input.decision === "reject" || input.decision === "cancel") {
      const targetStatus = input.decision === "reject" ? "rejected" : "cancelled";
      const updated = await this.store.transitionState({
        workspaceId: existing.workspaceId,
        businessId: existing.businessId,
        actionId: existing.id,
        toStatus: targetStatus,
        actorUserId: verifiedActor.userId,
        rejectionReason: input.rejectionReason,
      });

      await this.emitAuditSafely(dbClient, {
        workspaceId: existing.workspaceId,
        businessId: existing.businessId,
        actorUserId: verifiedActor.userId,
        action: `ai.pending_action.${targetStatus}`,
        resource: "pending_actions",
        metadata: {
          actionId: updated.id,
          actionType: updated.actionType,
          reason: input.rejectionReason,
          requestId,
          traceId,
        },
      });

      return {
        executed: false,
        deduplicated: false,
        action: updated,
        confirmationCard: projectConfirmationCardForState(updated),
      };
    }

    // Step 6: Handle duplicate confirmations idempotently when already completed
    if (existing.status === "completed") {
      return {
        executed: true,
        deduplicated: true,
        action: existing,
        confirmationCard: projectConfirmationCardForState(existing),
        result: existing.executionResult,
      };
    }

    // Step 7: Atomic single-winner execution claim
    const claimResult = await this.store.claimForExecution({
      workspaceId: existing.workspaceId,
      businessId: existing.businessId,
      actionId: existing.id,
      confirmedByUserId: verifiedActor.userId,
      expectedPayloadHash: recomputedHash,
    });

    if (!claimResult.claimed) {
      const current = claimResult.existing;
      if (current.status === "completed") {
        return {
          executed: true,
          deduplicated: true,
          action: current,
          confirmationCard: projectConfirmationCardForState(current),
          result: current.executionResult,
        };
      }
      if (current.status === "expired") {
        throw new PendingActionError(
          "ACTION_EXPIRED",
          410,
          "PendingAction expired before execution",
        );
      }
      if (current.status === "executing" || current.status === "confirmed") {
        throw new PendingActionError(
          "EXECUTION_IN_PROGRESS",
          409,
          "PendingAction is already executing cleanly from another confirmation",
        );
      }
      throw new PendingActionError(
        "INVALID_ACTION_STATE",
        409,
        `PendingAction in status '${current.status}' cannot be executed`,
      );
    }

    await this.emitAuditSafely(dbClient, {
      workspaceId: existing.workspaceId,
      businessId: existing.businessId,
      actorUserId: verifiedActor.userId,
      action: "ai.pending_action.confirmed",
      resource: "pending_actions",
      metadata: { actionId: existing.id, actionType: existing.actionType, requestId, traceId },
    });

    // Step 8: Execute handler with safe normalized error reporting
    try {
      const execResult = await registered.handler(
        {
          supabase: dbClient,
          workspaceId: existing.workspaceId,
          businessId: existing.businessId,
          confirmedByUserId: verifiedActor.userId,
          idempotencyKey: existing.idempotencyKey,
          requestId,
          traceId,
        },
        existing.payload as never,
      );

      if (!execResult.ok) {
        const failedAction = await this.store.transitionState({
          workspaceId: existing.workspaceId,
          businessId: existing.businessId,
          actionId: existing.id,
          toStatus: "failed",
          executionResult: execResult,
        });
        await this.emitAuditSafely(dbClient, {
          workspaceId: existing.workspaceId,
          businessId: existing.businessId,
          actorUserId: verifiedActor.userId,
          action: "ai.pending_action.failed",
          resource: "pending_actions",
          metadata: {
            actionId: existing.id,
            actionType: existing.actionType,
            errorCode: execResult.errorCode,
            requestId,
            traceId,
          },
        });
        return {
          executed: false,
          deduplicated: false,
          action: failedAction,
          confirmationCard: projectConfirmationCardForState(failedAction),
          result: execResult,
        };
      }

      const completedAction = await this.store.transitionState({
        workspaceId: existing.workspaceId,
        businessId: existing.businessId,
        actionId: existing.id,
        toStatus: "completed",
        executionResult: execResult,
      });

      await this.emitAuditSafely(dbClient, {
        workspaceId: existing.workspaceId,
        businessId: existing.businessId,
        actorUserId: verifiedActor.userId,
        action: "ai.pending_action.completed",
        resource: "pending_actions",
        metadata: {
          actionId: completedAction.id,
          actionType: completedAction.actionType,
          updatedResourceId: execResult.updatedResourceId,
          requestId,
          traceId,
        },
      });

      return {
        executed: true,
        deduplicated: false,
        action: completedAction,
        confirmationCard: projectConfirmationCardForState(completedAction),
        result: execResult,
      };
    } catch (error) {
      const normalizedCode =
        error instanceof PendingActionError || error instanceof TenantAccessError
          ? error.code
          : "EXECUTION_FAILED";
      const normalizedMsg = sanitizeSecretText(
        error instanceof Error ? error.message : "Action execution failed cleanly",
      );

      const failedResult: PendingActionExecutionResult = {
        ok: false,
        message: normalizedMsg,
        errorCode: normalizedCode,
      };

      const failedAction = await this.store.transitionState({
        workspaceId: existing.workspaceId,
        businessId: existing.businessId,
        actionId: existing.id,
        toStatus: "failed",
        executionResult: failedResult,
      });

      await this.emitAuditSafely(dbClient, {
        workspaceId: existing.workspaceId,
        businessId: existing.businessId,
        actorUserId: verifiedActor.userId,
        action: "ai.pending_action.failed",
        resource: "pending_actions",
        metadata: {
          actionId: failedAction.id,
          actionType: failedAction.actionType,
          errorCode: normalizedCode,
          requestId,
          traceId,
        },
      });

      return {
        executed: false,
        deduplicated: false,
        action: failedAction,
        confirmationCard: projectConfirmationCardForState(failedAction),
        result: failedResult,
      };
    }
  }

  private async authorizeActor(
    supabase: SupabaseClient<Database>,
    params: {
      businessId: string;
      locationId?: string;
      requiredPermission?: BusinessPermission;
      requireSovereignOwner?: boolean;
    },
  ): Promise<AuthorizedConversationActor> {
    if (this.authorizer) {
      return this.authorizer.authorize({
        businessId: params.businessId,
        locationId: params.locationId,
      });
    }

    const access = await assertBusinessAccess(supabase, params.businessId, {
      requiredPermission: params.requiredPermission,
      requiredLocationId: params.locationId,
      requireSovereignOwner: params.requireSovereignOwner,
    });

    const workspaceId = access.business.workspace_id;
    if (!workspaceId) {
      throw new TenantAccessError(
        "Business record lacks valid workspace tenancy",
        "TENANT_MISMATCH",
        403,
      );
    }

    const businessName =
      access.business.trade_name?.trim() || access.business.legal_name?.trim() || "VyapOne Store";
    const role =
      access.effectiveRole === "owner" ||
      access.effectiveRole === "manager" ||
      access.effectiveRole === "cashier" ||
      access.effectiveRole === "staff"
        ? access.effectiveRole
        : "owner";

    return {
      workspaceId,
      businessId: access.business.id,
      userId: access.callerUserId,
      effectiveRole: role,
      businessName,
      niche: access.business.category || "other_business",
      city: "India",
      locationId: access.locationId,
    };
  }

  private async emitAuditSafely(
    supabase: SupabaseClient<Database>,
    event: Parameters<typeof recordAuditEvent>[1],
  ): Promise<void> {
    try {
      await this.auditRecorder(supabase, event);
    } catch {
      // Audit sink failure never suppresses state transition integrity or leaks secrets
    }
  }
}

function generateId(prefix: string): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
}

let defaultPendingActionService: PendingActionService | null = null;

export function getPendingActionService(): PendingActionService {
  if (!defaultPendingActionService) {
    defaultPendingActionService = new PendingActionService();
  }
  return defaultPendingActionService;
}
