import { projectConfirmationCardForState } from "./card";
import { PendingActionError } from "./registry";
import {
  LEGAL_PENDING_ACTION_TRANSITIONS,
  type ApprovedMutationActionType,
  type PendingActionExecutionResult,
  type PendingActionRecord,
  type PendingActionStatus,
} from "./types";

/**
 * Thrown when PendingAction operations run in production without provisioned PostgreSQL
 * `pending_actions` storage and atomic claim RPC (`ADR-035`).
 */
export class PendingActionPersistenceUnavailableError extends Error {
  readonly code = "PENDING_ACTION_PERSISTENCE_SCHEMA_REQUIRED" as const;
  readonly status = 501;

  constructor(
    message = "Durable PendingAction persistence requires an approved PostgreSQL schema & atomic claim RPC (see ADR-035)",
  ) {
    super(message);
    this.name = "PendingActionPersistenceUnavailableError";
  }
}

export interface IPendingActionStore {
  createOrFindByIdempotency(
    record: PendingActionRecord,
  ): Promise<{ action: PendingActionRecord; deduplicated: boolean }>;

  getActionById(params: {
    workspaceId: string;
    businessId: string;
    actionId: string;
  }): Promise<PendingActionRecord | null>;

  claimForExecution(params: {
    workspaceId: string;
    businessId: string;
    actionId: string;
    confirmedByUserId: string;
    expectedPayloadHash: string;
  }): Promise<
    | { claimed: true; action: PendingActionRecord }
    | { claimed: false; existing: PendingActionRecord }
  >;

  transitionState(params: {
    workspaceId: string;
    businessId: string;
    actionId: string;
    toStatus: PendingActionStatus;
    actorUserId?: string;
    rejectionReason?: string;
    executionResult?: PendingActionExecutionResult;
  }): Promise<PendingActionRecord>;
}

/**
 * Fail-closed production PendingAction store enforcing ADR-035 / VO-056 database invariants.
 */
export class UnprovisionedDurablePendingActionStore implements IPendingActionStore {
  async createOrFindByIdempotency(): Promise<{
    action: PendingActionRecord;
    deduplicated: boolean;
  }> {
    throw new PendingActionPersistenceUnavailableError();
  }

  async getActionById(): Promise<PendingActionRecord | null> {
    throw new PendingActionPersistenceUnavailableError();
  }

  async claimForExecution(): Promise<
    | { claimed: true; action: PendingActionRecord }
    | { claimed: false; existing: PendingActionRecord }
  > {
    throw new PendingActionPersistenceUnavailableError();
  }

  async transitionState(): Promise<PendingActionRecord> {
    throw new PendingActionPersistenceUnavailableError();
  }
}

/**
 * Concurrency-safe, tenant-scoped in-memory PendingAction store for automated tests
 * and offline development previews (`@internal`).
 */
export class InMemoryPendingActionStore implements IPendingActionStore {
  private readonly actions = new Map<string, PendingActionRecord>();
  private readonly idempotencyIndex = new Map<string, string>();
  private readonly locks = new Map<string, Promise<void>>();

  private buildIdempotencyKey(
    workspaceId: string,
    businessId: string,
    actionType: ApprovedMutationActionType,
    idempotencyKey: string,
  ): string {
    return `${workspaceId}:${businessId}:${actionType}:${idempotencyKey}`;
  }

  private async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    while (this.locks.has(key)) {
      await this.locks.get(key);
    }
    let release: () => void = () => {};
    const lock = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.locks.set(key, lock);
    try {
      return await fn();
    } finally {
      this.locks.delete(key);
      release();
    }
  }

  async createOrFindByIdempotency(
    record: PendingActionRecord,
  ): Promise<{ action: PendingActionRecord; deduplicated: boolean }> {
    const compositeKey = this.buildIdempotencyKey(
      record.workspaceId,
      record.businessId,
      record.actionType,
      record.idempotencyKey,
    );

    return this.withLock(`idem:${compositeKey}`, async () => {
      const existingId = this.idempotencyIndex.get(compositeKey);
      if (existingId) {
        const existing = this.actions.get(existingId);
        if (existing) {
          if (existing.payloadHash !== record.payloadHash) {
            throw new PendingActionError(
              "IDEMPOTENCY_CONFLICT",
              409,
              "Idempotency key was reused with a modified action payload",
            );
          }
          return { action: existing, deduplicated: true };
        }
      }

      this.actions.set(record.id, record);
      this.idempotencyIndex.set(compositeKey, record.id);
      return { action: record, deduplicated: false };
    });
  }

  async getActionById(params: {
    workspaceId: string;
    businessId: string;
    actionId: string;
  }): Promise<PendingActionRecord | null> {
    const record = this.actions.get(params.actionId);
    if (
      !record ||
      record.workspaceId !== params.workspaceId ||
      record.businessId !== params.businessId
    ) {
      return null;
    }
    return record;
  }

  async claimForExecution(params: {
    workspaceId: string;
    businessId: string;
    actionId: string;
    confirmedByUserId: string;
    expectedPayloadHash: string;
  }): Promise<
    | { claimed: true; action: PendingActionRecord }
    | { claimed: false; existing: PendingActionRecord }
  > {
    return this.withLock(`action:${params.actionId}`, async () => {
      const existing = this.actions.get(params.actionId);
      if (
        !existing ||
        existing.workspaceId !== params.workspaceId ||
        existing.businessId !== params.businessId
      ) {
        throw new PendingActionError("NOT_FOUND", 404, "Pending action not found");
      }

      if (existing.payloadHash !== params.expectedPayloadHash) {
        throw new PendingActionError(
          "PAYLOAD_INTEGRITY_MISMATCH",
          409,
          "PendingAction payload integrity verification failed",
        );
      }

      // Only awaiting_confirmation or proposed can transition cleanly into executing
      if (existing.status !== "awaiting_confirmation" && existing.status !== "proposed") {
        return { claimed: false, existing };
      }

      if (Date.now() > Date.parse(existing.expiresAt)) {
        const expired = applyStateUpdate(existing, "expired");
        this.actions.set(expired.id, expired);
        return { claimed: false, existing: expired };
      }

      const nowIso = new Date().toISOString();
      const confirmed: PendingActionRecord = {
        ...existing,
        status: "confirmed",
        confirmedAt: nowIso,
        confirmedByUserId: params.confirmedByUserId,
      };
      const executing: PendingActionRecord = {
        ...confirmed,
        status: "executing",
        executedAt: nowIso,
        confirmationCard: projectConfirmationCardForState(confirmed, "executing"),
      };
      this.actions.set(executing.id, executing);
      return { claimed: true, action: executing };
    });
  }

  async transitionState(params: {
    workspaceId: string;
    businessId: string;
    actionId: string;
    toStatus: PendingActionStatus;
    actorUserId?: string;
    rejectionReason?: string;
    executionResult?: PendingActionExecutionResult;
  }): Promise<PendingActionRecord> {
    return this.withLock(`action:${params.actionId}`, async () => {
      const existing = this.actions.get(params.actionId);
      if (
        !existing ||
        existing.workspaceId !== params.workspaceId ||
        existing.businessId !== params.businessId
      ) {
        throw new PendingActionError("NOT_FOUND", 404, "Pending action not found");
      }

      const allowedTargets = LEGAL_PENDING_ACTION_TRANSITIONS[existing.status] ?? [];
      if (!allowedTargets.includes(params.toStatus)) {
        throw new PendingActionError(
          "ILLEGAL_STATE_TRANSITION",
          409,
          `Cannot transition PendingAction from '${existing.status}' to '${params.toStatus}'`,
        );
      }

      const updated = applyStateUpdate(existing, params.toStatus, {
        actorUserId: params.actorUserId,
        rejectionReason: params.rejectionReason,
        executionResult: params.executionResult,
      });
      this.actions.set(updated.id, updated);
      return updated;
    });
  }
}

function applyStateUpdate(
  existing: PendingActionRecord,
  toStatus: PendingActionStatus,
  extras?: {
    actorUserId?: string;
    rejectionReason?: string;
    executionResult?: PendingActionExecutionResult;
  },
): PendingActionRecord {
  const nowIso = new Date().toISOString();
  const base: PendingActionRecord = {
    ...existing,
    status: toStatus,
    ...(toStatus === "rejected"
      ? {
          rejectedAt: nowIso,
          rejectedByUserId: extras?.actorUserId,
          rejectionReason: extras?.rejectionReason,
        }
      : {}),
    ...(toStatus === "completed"
      ? {
          completedAt: nowIso,
          executionResult: extras?.executionResult,
        }
      : {}),
    ...(toStatus === "failed"
      ? {
          failedAt: nowIso,
          executionResult: extras?.executionResult,
        }
      : {}),
  };
  return {
    ...base,
    confirmationCard: projectConfirmationCardForState(base, toStatus),
  };
}
