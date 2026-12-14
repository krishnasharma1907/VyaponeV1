import { AiGatewayError } from "../errors";
import type { PromptChannel, SupportedLanguage } from "../prompts/types";
import type { ConversationRecord, ConversationTurnRecord } from "./types";

/**
 * Raised when durable conversation persistence is requested before PostgreSQL
 * schema tables (`conversations`, `conversation_turns`, `business_memories`, `ai_actions`)
 * are approved and migrated (see ADR-031).
 */
export class ConversationPersistenceUnavailableError extends AiGatewayError {
  constructor(
    message = "Durable conversation persistence requires pending PostgreSQL migrations (ADR-031: conversations, conversation_turns, business_memories, ai_actions).",
  ) {
    super({
      message,
      category: "INVALID_REQUEST",
      statusCode: 501,
      retryable: false,
      details: { code: "PERSISTENCE_SCHEMA_REQUIRED", adr: "ADR-031" },
    });
    this.name = "ConversationPersistenceUnavailableError";
  }
}

export interface IConversationStore {
  readonly isDurable: boolean;

  getConversation(params: {
    workspaceId: string;
    businessId: string;
    conversationId: string;
  }): Promise<ConversationRecord | null>;

  createConversation(params: {
    workspaceId: string;
    businessId: string;
    userId: string;
    channel: PromptChannel;
    language: SupportedLanguage;
  }): Promise<ConversationRecord>;

  getRecentTurns(params: {
    workspaceId: string;
    businessId: string;
    conversationId: string;
    limit: number;
  }): Promise<ConversationTurnRecord[]>;

  appendTurn(params: {
    workspaceId: string;
    businessId: string;
    conversationId: string;
    role: "user" | "assistant";
    content: string;
    metadata?: Record<string, unknown>;
  }): Promise<ConversationTurnRecord>;

  updateSummary(params: {
    workspaceId: string;
    businessId: string;
    conversationId: string;
    summary: string;
  }): Promise<void>;
}

/**
 * Fail-closed guard for production/default environments prior to ADR-031 migration approval.
 * Prevents silently substituting volatile in-memory storage for required durable database storage.
 */
export class UnprovisionedDurableConversationStore implements IConversationStore {
  readonly isDurable = false;

  async getConversation(): Promise<ConversationRecord | null> {
    throw new ConversationPersistenceUnavailableError();
  }

  async createConversation(): Promise<ConversationRecord> {
    throw new ConversationPersistenceUnavailableError();
  }

  async getRecentTurns(): Promise<ConversationTurnRecord[]> {
    throw new ConversationPersistenceUnavailableError();
  }

  async appendTurn(): Promise<ConversationTurnRecord> {
    throw new ConversationPersistenceUnavailableError();
  }

  async updateSummary(): Promise<void> {
    throw new ConversationPersistenceUnavailableError();
  }
}

/**
 * Ephemeral in-memory store strictly for automated unit tests and local mock harnesses.
 * Enforces strict tenant scoping (`workspaceId` + `businessId`) on every lookup and write.
 * @internal Non-durable test harness only.
 */
export class InMemoryConversationStore implements IConversationStore {
  readonly isDurable = false;
  private conversations = new Map<string, ConversationRecord>();
  private turns = new Map<string, ConversationTurnRecord[]>();

  async getConversation(params: {
    workspaceId: string;
    businessId: string;
    conversationId: string;
  }): Promise<ConversationRecord | null> {
    const rec = this.conversations.get(params.conversationId);
    if (!rec) return null;

    if (rec.workspaceId !== params.workspaceId || rec.businessId !== params.businessId) {
      return null; // Fail-closed anti-enumeration isolation
    }
    return rec;
  }

  async createConversation(params: {
    workspaceId: string;
    businessId: string;
    userId: string;
    channel: PromptChannel;
    language: SupportedLanguage;
  }): Promise<ConversationRecord> {
    const now = new Date().toISOString();
    const id =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `00000000-0000-4000-8000-${Date.now().toString().padStart(12, "0").slice(-12)}`;

    const record: ConversationRecord = {
      id,
      workspaceId: params.workspaceId,
      businessId: params.businessId,
      userId: params.userId,
      channel: params.channel,
      language: params.language,
      summary: null,
      createdAt: now,
      updatedAt: now,
    };

    this.conversations.set(id, record);
    this.turns.set(id, []);
    return record;
  }

  async getRecentTurns(params: {
    workspaceId: string;
    businessId: string;
    conversationId: string;
    limit: number;
  }): Promise<ConversationTurnRecord[]> {
    const conv = await this.getConversation(params);
    if (!conv) return [];

    const all = this.turns.get(params.conversationId) ?? [];
    if (all.length <= params.limit) {
      return [...all];
    }
    return all.slice(all.length - params.limit);
  }

  async appendTurn(params: {
    workspaceId: string;
    businessId: string;
    conversationId: string;
    role: "user" | "assistant";
    content: string;
    metadata?: Record<string, unknown>;
  }): Promise<ConversationTurnRecord> {
    const conv = await this.getConversation(params);
    if (!conv) {
      throw new AiGatewayError({
        message: "Conversation not found for authorized business tenant",
        category: "TENANT_RESTRICTED",
        statusCode: 404,
        retryable: false,
      });
    }

    const turn: ConversationTurnRecord = {
      id: `turn_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      conversationId: params.conversationId,
      businessId: params.businessId,
      role: params.role,
      content: params.content,
      createdAt: new Date().toISOString(),
      metadata: params.metadata,
    };

    const existing = this.turns.get(params.conversationId) ?? [];
    existing.push(turn);
    this.turns.set(params.conversationId, existing);

    this.conversations.set(conv.id, {
      ...conv,
      updatedAt: turn.createdAt,
    });

    return turn;
  }

  async updateSummary(params: {
    workspaceId: string;
    businessId: string;
    conversationId: string;
    summary: string;
  }): Promise<void> {
    const conv = await this.getConversation(params);
    if (!conv) {
      throw new AiGatewayError({
        message: "Conversation not found for authorized business tenant",
        category: "TENANT_RESTRICTED",
        statusCode: 404,
        retryable: false,
      });
    }
    this.conversations.set(conv.id, {
      ...conv,
      summary: params.summary,
      updatedAt: new Date().toISOString(),
    });
  }

  reset(): void {
    this.conversations.clear();
    this.turns.clear();
  }
}
