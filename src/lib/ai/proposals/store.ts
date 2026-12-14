import type { PersistedProposalDraftRecord } from "./types";

/**
 * Thrown when `saveDraft: true` is requested in production without an approved,
 * provisioned PostgreSQL `business_proposals` table/migration (`ADR-033`).
 */
export class ProposalPersistenceUnavailableError extends Error {
  readonly code = "PROPOSAL_PERSISTENCE_SCHEMA_REQUIRED" as const;
  readonly status = 501;

  constructor(
    message = "Durable proposal draft storage requires an approved PostgreSQL schema migration (see ADR-033)",
  ) {
    super(message);
    this.name = "ProposalPersistenceUnavailableError";
  }
}

export interface IProposalDraftStore {
  saveProposalDraft(params: {
    workspaceId: string;
    businessId: string;
    createdByUserId: string;
    proposal: PersistedProposalDraftRecord["proposal"];
    promptVersion: string;
    personaVersion: string;
    promptFingerprint: string;
  }): Promise<PersistedProposalDraftRecord>;

  getProposalDraft(params: {
    workspaceId: string;
    businessId: string;
    draftId: string;
  }): Promise<PersistedProposalDraftRecord | null>;
}

/**
 * Fail-closed production draft store enforcing ADR-033 / VO-054 database invariants:
 * never substitutes volatile in-memory state when durable persistence is requested.
 */
export class UnprovisionedDurableProposalStore implements IProposalDraftStore {
  async saveProposalDraft(): Promise<PersistedProposalDraftRecord> {
    throw new ProposalPersistenceUnavailableError();
  }

  async getProposalDraft(): Promise<PersistedProposalDraftRecord | null> {
    throw new ProposalPersistenceUnavailableError();
  }
}

/**
 * Test-only in-memory proposal draft store enforcing workspace + business tenant scoping.
 * @internal Strictly for automated tests; never wire as production durable persistence.
 */
export class InMemoryProposalDraftStore implements IProposalDraftStore {
  private readonly drafts = new Map<string, PersistedProposalDraftRecord>();

  async saveProposalDraft(params: {
    workspaceId: string;
    businessId: string;
    createdByUserId: string;
    proposal: PersistedProposalDraftRecord["proposal"];
    promptVersion: string;
    personaVersion: string;
    promptFingerprint: string;
  }): Promise<PersistedProposalDraftRecord> {
    if (!params.workspaceId || !params.businessId) {
      throw new Error("Both workspaceId and businessId are required");
    }

    const id =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `prop_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;

    const record: PersistedProposalDraftRecord = {
      id,
      workspaceId: params.workspaceId,
      businessId: params.businessId,
      createdByUserId: params.createdByUserId,
      proposal: params.proposal,
      promptVersion: params.promptVersion,
      personaVersion: params.personaVersion,
      promptFingerprint: params.promptFingerprint,
      createdAt: new Date().toISOString(),
    };

    this.drafts.set(id, record);
    return record;
  }

  async getProposalDraft(params: {
    workspaceId: string;
    businessId: string;
    draftId: string;
  }): Promise<PersistedProposalDraftRecord | null> {
    const existing = this.drafts.get(params.draftId);
    if (
      !existing ||
      existing.workspaceId !== params.workspaceId ||
      existing.businessId !== params.businessId
    ) {
      return null;
    }
    return existing;
  }
}
