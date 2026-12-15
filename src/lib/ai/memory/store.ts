import { sanitizeContextVariable } from "../prompts/sanitizer";
import { normalizeMemoryKey } from "./sanitizer";
import {
  MEMORY_SCHEMA_VERSION,
  type BusinessMemoryRecord,
  type MemoryLifecycleStatus,
  type MemoryVerificationStatus,
  type ShopProfilePreferences,
} from "./types";

/**
 * Thrown when durable business memory operations execute in production without the
 * provisioned PostgreSQL `business_memories` schema & RLS/RPC layer (`ADR-031`/`ADR-036`).
 */
export class MemoryPersistenceUnavailableError extends Error {
  readonly code = "MEMORY_PERSISTENCE_SCHEMA_REQUIRED" as const;
  readonly status = 501;

  constructor(
    message = "Durable business memory requires approved PostgreSQL `business_memories` schema and RLS migration (see ADR-031 / ADR-036)",
  ) {
    super(message);
    this.name = "MemoryPersistenceUnavailableError";
  }
}

export class MemoryStoreConflictError extends Error {
  readonly code: string;
  readonly status = 409;

  constructor(message: string, code = "MEMORY_VERSION_CONFLICT") {
    super(message);
    this.name = "MemoryStoreConflictError";
    this.code = code;
  }
}

export interface UpsertMemoryCandidateParams {
  readonly record: Omit<BusinessMemoryRecord, "id" | "version" | "createdAt" | "updatedAt">;
  readonly expectedVersion?: number;
  readonly overwriteExistingVerified?: boolean;
}

export interface UpsertMemoryCandidateResult {
  readonly memory: BusinessMemoryRecord;
  readonly created: boolean;
  readonly deduplicated: boolean;
  readonly conflictDetected: boolean;
}

export interface IMemoryStore {
  readonly isDurable: boolean;

  listMemories(params: {
    workspaceId: string;
    businessId: string;
    includeInactive?: boolean;
  }): Promise<BusinessMemoryRecord[]>;

  getMemoryById(params: {
    workspaceId: string;
    businessId: string;
    memoryId: string;
  }): Promise<BusinessMemoryRecord | null>;

  getShopProfile(params: {
    workspaceId: string;
    businessId: string;
  }): Promise<{ preferences: ShopProfilePreferences; version: number; updatedAt: string } | null>;

  upsertShopProfile(params: {
    workspaceId: string;
    businessId: string;
    actorUserId: string;
    preferences: ShopProfilePreferences;
    expectedVersion?: number;
  }): Promise<{ preferences: ShopProfilePreferences; version: number; updatedAt: string }>;

  upsertMemoryCandidate(params: UpsertMemoryCandidateParams): Promise<UpsertMemoryCandidateResult>;

  updateMemory(params: {
    workspaceId: string;
    businessId: string;
    memoryId: string;
    actorUserId: string;
    label?: string;
    valueText?: string;
    tags?: readonly string[];
    expiresAt?: string | null;
    verificationStatus?: MemoryVerificationStatus;
    lifecycleStatus?: MemoryLifecycleStatus;
    approvalSource?: BusinessMemoryRecord["approvalSource"];
    approvedByUserId?: string | null;
    lastVerifiedAt?: string | null;
    expectedVersion?: number;
  }): Promise<BusinessMemoryRecord | null>;

  softDeleteMemory(params: {
    workspaceId: string;
    businessId: string;
    memoryId: string;
    actorUserId: string;
  }): Promise<BusinessMemoryRecord | null>;
}

/**
 * Fail-closed guard for unprovisioned production environments pending `ADR-031`/`ADR-036`
 * PostgreSQL `business_memories` table and atomic upsert/forget RPC approvals.
 */
export class UnprovisionedDurableMemoryStore implements IMemoryStore {
  readonly isDurable = false;

  async listMemories(): Promise<BusinessMemoryRecord[]> {
    throw new MemoryPersistenceUnavailableError();
  }

  async getMemoryById(): Promise<BusinessMemoryRecord | null> {
    throw new MemoryPersistenceUnavailableError();
  }

  async getShopProfile(): Promise<{
    preferences: ShopProfilePreferences;
    version: number;
    updatedAt: string;
  } | null> {
    throw new MemoryPersistenceUnavailableError();
  }

  async upsertShopProfile(): Promise<{
    preferences: ShopProfilePreferences;
    version: number;
    updatedAt: string;
  }> {
    throw new MemoryPersistenceUnavailableError();
  }

  async upsertMemoryCandidate(): Promise<UpsertMemoryCandidateResult> {
    throw new MemoryPersistenceUnavailableError();
  }

  async updateMemory(): Promise<BusinessMemoryRecord | null> {
    throw new MemoryPersistenceUnavailableError();
  }

  async softDeleteMemory(): Promise<BusinessMemoryRecord | null> {
    throw new MemoryPersistenceUnavailableError();
  }
}

/**
 * Concurrency-safe, tenant-isolated test harness implementing `IMemoryStore`.
 * @internal Strictly for automated unit/integration testing; NEVER durable production storage.
 */
export class InMemoryBusinessMemoryStore implements IMemoryStore {
  readonly isDurable = false;
  private readonly memories = new Map<string, BusinessMemoryRecord>();
  private readonly shopProfiles = new Map<
    string,
    {
      workspaceId: string;
      businessId: string;
      preferences: ShopProfilePreferences;
      version: number;
      updatedAt: string;
    }
  >();
  private writeQueue: Promise<void> = Promise.resolve();
  private seq = 0;

  private nextId(): string {
    this.seq += 1;
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return `mem_${crypto.randomUUID()}`;
    }
    return `mem_${Date.now()}_${this.seq}`;
  }

  private withMutex<T>(fn: () => Promise<T> | T): Promise<T> {
    const run = this.writeQueue.then(fn, fn);
    this.writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async listMemories(params: {
    workspaceId: string;
    businessId: string;
    includeInactive?: boolean;
  }): Promise<BusinessMemoryRecord[]> {
    const out: BusinessMemoryRecord[] = [];
    for (const rec of this.memories.values()) {
      if (rec.workspaceId !== params.workspaceId || rec.businessId !== params.businessId) {
        continue;
      }
      if (!params.includeInactive && rec.lifecycleStatus !== "active") {
        continue;
      }
      out.push(rec);
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async getMemoryById(params: {
    workspaceId: string;
    businessId: string;
    memoryId: string;
  }): Promise<BusinessMemoryRecord | null> {
    const rec = this.memories.get(params.memoryId);
    if (!rec) return null;
    if (rec.workspaceId !== params.workspaceId || rec.businessId !== params.businessId) {
      return null;
    }
    return rec;
  }

  async getShopProfile(params: {
    workspaceId: string;
    businessId: string;
  }): Promise<{ preferences: ShopProfilePreferences; version: number; updatedAt: string } | null> {
    const key = `${params.workspaceId}:${params.businessId}`;
    const entry = this.shopProfiles.get(key);
    if (!entry) return null;
    return {
      preferences: { ...entry.preferences },
      version: entry.version,
      updatedAt: entry.updatedAt,
    };
  }

  async upsertShopProfile(params: {
    workspaceId: string;
    businessId: string;
    actorUserId: string;
    preferences: ShopProfilePreferences;
    expectedVersion?: number;
  }): Promise<{ preferences: ShopProfilePreferences; version: number; updatedAt: string }> {
    return this.withMutex(() => {
      const key = `${params.workspaceId}:${params.businessId}`;
      const existing = this.shopProfiles.get(key);
      if (
        params.expectedVersion !== undefined &&
        existing &&
        existing.version !== params.expectedVersion
      ) {
        throw new MemoryStoreConflictError(
          `Shop profile version mismatch (expected ${params.expectedVersion}, actual ${existing.version})`,
        );
      }

      const now = new Date().toISOString();
      const merged: ShopProfilePreferences = {
        ...(existing?.preferences ?? {}),
        ...params.preferences,
      };
      const sanitized: ShopProfilePreferences = {};
      if (merged.addressForm) sanitized.addressForm = merged.addressForm;
      if (merged.preferredLanguage) sanitized.preferredLanguage = merged.preferredLanguage;
      if (merged.preferredTone) sanitized.preferredTone = merged.preferredTone;
      if (merged.ownerPreferredName) {
        sanitized.ownerPreferredName = sanitizeContextVariable(merged.ownerPreferredName, 80);
      }
      if (merged.deliveryAreaSummary) {
        sanitized.deliveryAreaSummary = sanitizeContextVariable(merged.deliveryAreaSummary, 240);
      }
      if (merged.paymentMethodsNote) {
        sanitized.paymentMethodsNote = sanitizeContextVariable(merged.paymentMethodsNote, 240);
      }
      if (merged.keyPolicies) {
        sanitized.keyPolicies = sanitizeContextVariable(merged.keyPolicies, 400);
      }
      if (merged.terminologyNotes) {
        sanitized.terminologyNotes = sanitizeContextVariable(merged.terminologyNotes, 240);
      }
      if (merged.websiteDesignPreference) {
        sanitized.websiteDesignPreference = sanitizeContextVariable(
          merged.websiteDesignPreference,
          240,
        );
      }

      const next = {
        workspaceId: params.workspaceId,
        businessId: params.businessId,
        preferences: sanitized,
        version: (existing?.version ?? 0) + 1,
        updatedAt: now,
      };
      this.shopProfiles.set(key, next);
      return {
        preferences: { ...next.preferences },
        version: next.version,
        updatedAt: next.updatedAt,
      };
    });
  }

  async upsertMemoryCandidate(
    params: UpsertMemoryCandidateParams,
  ): Promise<UpsertMemoryCandidateResult> {
    return this.withMutex(() => {
      const candidate = params.record;
      const normalizedKey = normalizeMemoryKey(candidate.factKey);
      const now = new Date().toISOString();

      let existingMatch: BusinessMemoryRecord | undefined;
      for (const rec of this.memories.values()) {
        if (
          rec.workspaceId === candidate.workspaceId &&
          rec.businessId === candidate.businessId &&
          rec.category === candidate.category &&
          rec.factKey === normalizedKey &&
          rec.lifecycleStatus === "active" &&
          rec.verificationStatus !== "rejected"
        ) {
          existingMatch = rec;
          break;
        }
      }

      if (existingMatch) {
        if (
          params.expectedVersion !== undefined &&
          existingMatch.version !== params.expectedVersion
        ) {
          throw new MemoryStoreConflictError(
            `Memory version mismatch (expected ${params.expectedVersion}, actual ${existingMatch.version})`,
          );
        }

        // Exact same normalized value -> idempotent deduplication without creating duplicates
        if (
          existingMatch.valueText.trim().toLowerCase() === candidate.valueText.trim().toLowerCase()
        ) {
          return {
            memory: existingMatch,
            created: false,
            deduplicated: true,
            conflictDetected: false,
          };
        }

        // Different value against an already verified memory without explicit overwrite -> store separate conflicting candidate awaiting approval
        if (existingMatch.verificationStatus === "verified" && !params.overwriteExistingVerified) {
          const conflictId = this.nextId();
          const conflictingRecord: BusinessMemoryRecord = {
            ...candidate,
            id: conflictId,
            schemaVersion: MEMORY_SCHEMA_VERSION,
            factKey: normalizedKey,
            verificationStatus: "awaiting_approval",
            approvalSource: "none",
            lifecycleStatus: "active",
            version: 1,
            conflictWithMemoryIds: [existingMatch.id],
            conflictNote: `Conflicts with verified fact '${existingMatch.label}' (${existingMatch.factKey})`,
            approvedByUserId: null,
            lastVerifiedAt: null,
            createdAt: now,
            updatedAt: now,
          };
          this.memories.set(conflictId, conflictingRecord);
          return {
            memory: conflictingRecord,
            created: true,
            deduplicated: false,
            conflictDetected: true,
          };
        }

        // Update existing unverified or explicitly confirmed replacement in place
        const updated: BusinessMemoryRecord = {
          ...existingMatch,
          label: candidate.label,
          valueText: candidate.valueText,
          structuredValue: candidate.structuredValue ?? existingMatch.structuredValue,
          tags: candidate.tags ?? existingMatch.tags,
          provenance: candidate.provenance,
          verificationStatus: candidate.verificationStatus,
          approvalSource: candidate.approvalSource,
          confidenceScore: candidate.confidenceScore,
          version: existingMatch.version + 1,
          updatedByUserId: candidate.updatedByUserId,
          approvedByUserId: candidate.approvedByUserId ?? existingMatch.approvedByUserId,
          lastVerifiedAt: candidate.lastVerifiedAt ?? existingMatch.lastVerifiedAt,
          expiresAt:
            candidate.expiresAt !== undefined ? candidate.expiresAt : existingMatch.expiresAt,
          updatedAt: now,
        };
        this.memories.set(updated.id, updated);
        return {
          memory: updated,
          created: false,
          deduplicated: false,
          conflictDetected: false,
        };
      }

      const id = this.nextId();
      const created: BusinessMemoryRecord = {
        ...candidate,
        id,
        schemaVersion: MEMORY_SCHEMA_VERSION,
        factKey: normalizedKey,
        version: 1,
        createdAt: now,
        updatedAt: now,
      };
      this.memories.set(id, created);
      return {
        memory: created,
        created: true,
        deduplicated: false,
        conflictDetected: false,
      };
    });
  }

  async updateMemory(params: {
    workspaceId: string;
    businessId: string;
    memoryId: string;
    actorUserId: string;
    label?: string;
    valueText?: string;
    tags?: readonly string[];
    expiresAt?: string | null;
    verificationStatus?: MemoryVerificationStatus;
    lifecycleStatus?: MemoryLifecycleStatus;
    approvalSource?: BusinessMemoryRecord["approvalSource"];
    approvedByUserId?: string | null;
    lastVerifiedAt?: string | null;
    expectedVersion?: number;
  }): Promise<BusinessMemoryRecord | null> {
    return this.withMutex(() => {
      const existing = this.memories.get(params.memoryId);
      if (
        !existing ||
        existing.workspaceId !== params.workspaceId ||
        existing.businessId !== params.businessId ||
        existing.lifecycleStatus === "deleted"
      ) {
        return null;
      }

      if (params.expectedVersion !== undefined && existing.version !== params.expectedVersion) {
        throw new MemoryStoreConflictError(
          `Memory version mismatch (expected ${params.expectedVersion}, actual ${existing.version})`,
        );
      }

      const now = new Date().toISOString();
      const updated: BusinessMemoryRecord = {
        ...existing,
        label: params.label ?? existing.label,
        valueText: params.valueText ?? existing.valueText,
        tags: params.tags ?? existing.tags,
        expiresAt: params.expiresAt !== undefined ? params.expiresAt : existing.expiresAt,
        verificationStatus: params.verificationStatus ?? existing.verificationStatus,
        lifecycleStatus: params.lifecycleStatus ?? existing.lifecycleStatus,
        approvalSource: params.approvalSource ?? existing.approvalSource,
        approvedByUserId:
          params.approvedByUserId !== undefined
            ? params.approvedByUserId
            : existing.approvedByUserId,
        lastVerifiedAt:
          params.lastVerifiedAt !== undefined ? params.lastVerifiedAt : existing.lastVerifiedAt,
        conflictWithMemoryIds:
          params.verificationStatus === "verified" ? undefined : existing.conflictWithMemoryIds,
        conflictNote: params.verificationStatus === "verified" ? undefined : existing.conflictNote,
        updatedByUserId: params.actorUserId,
        version: existing.version + 1,
        updatedAt: now,
      };
      this.memories.set(updated.id, updated);
      return updated;
    });
  }

  async softDeleteMemory(params: {
    workspaceId: string;
    businessId: string;
    memoryId: string;
    actorUserId: string;
  }): Promise<BusinessMemoryRecord | null> {
    return this.withMutex(() => {
      const existing = this.memories.get(params.memoryId);
      if (
        !existing ||
        existing.workspaceId !== params.workspaceId ||
        existing.businessId !== params.businessId
      ) {
        return null;
      }
      if (existing.lifecycleStatus === "deleted") {
        return existing;
      }

      const now = new Date().toISOString();
      const deletedRecord: BusinessMemoryRecord = {
        ...existing,
        lifecycleStatus: "deleted",
        deletedAt: now,
        updatedByUserId: params.actorUserId,
        version: existing.version + 1,
        updatedAt: now,
      };
      this.memories.set(deletedRecord.id, deletedRecord);
      return deletedRecord;
    });
  }
}
