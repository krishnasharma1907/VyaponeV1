import type { SupabaseClient } from "@supabase/supabase-js";
import { assertBusinessAccess, TenantAccessError } from "@/lib/auth/tenant-access";
import { normalizePlanId } from "@/lib/plans/constants";
import type { Database } from "@/lib/supabase/types";
import { AiInvalidRequestError } from "../errors";
import { AiGatewayService, getAiGateway } from "../gateway";
import { SupportedLanguageSchema, type SupportedLanguage } from "../prompts/types";
import type { AiStreamEvent, AiTenantContext } from "../types";
import { ContextAssembler } from "./context-assembler";
import { InMemoryConversationRateLimiter, type IConversationRateLimiter } from "./rate-limiter";
import { UnprovisionedDurableConversationStore, type IConversationStore } from "./store";
import {
  MAX_RECENT_TURNS,
  OrchestratorTurnRequestSchema,
  type AuthorizedConversationActor,
  type ConversationRecord,
  type ConversationTurnRecord,
  type EffectiveOrchestratorRole,
  type IConversationAuthorizer,
  type OrchestratorExecutionResult,
  type OrchestratorTurnRequest,
  type OrchestratorTurnRequestInput,
} from "./types";

export interface ConversationOrchestratorConfig {
  gateway?: AiGatewayService;
  contextAssembler?: ContextAssembler;
  conversationStore?: IConversationStore;
  rateLimiter?: IConversationRateLimiter;
  authorizer?: IConversationAuthorizer;
  supabase?: SupabaseClient<Database>;
}

/**
 * Coordinates authenticated, tenant-scoped Vya conversations with the
 * provider-neutral VO-050 AI Gateway and VO-051 Prompt Registry.
 * Supports both SSE streaming (`handleTurnStream`) and JSON (`handleTurn`) execution.
 */
export class ConversationOrchestrator {
  private readonly gateway: AiGatewayService;
  private readonly contextAssembler: ContextAssembler;
  private readonly conversationStore: IConversationStore;
  private readonly rateLimiter: IConversationRateLimiter;
  private readonly authorizer?: IConversationAuthorizer;
  private readonly supabase?: SupabaseClient<Database>;

  constructor(config: ConversationOrchestratorConfig = {}) {
    this.gateway = config.gateway ?? getAiGateway();
    this.contextAssembler = config.contextAssembler ?? new ContextAssembler();
    this.conversationStore =
      config.conversationStore ?? new UnprovisionedDurableConversationStore();
    this.rateLimiter = config.rateLimiter ?? new InMemoryConversationRateLimiter();
    this.authorizer = config.authorizer;
    this.supabase = config.supabase;
  }

  /**
   * Executes a single non-streaming conversation turn cleanly via AI Gateway.
   */
  async handleTurn(
    rawRequest: OrchestratorTurnRequestInput,
    signal?: AbortSignal,
  ): Promise<OrchestratorExecutionResult> {
    const validated = this.validateRequest(rawRequest);
    const requestId = validated.requestId ?? generateId("req");
    const traceId = validated.traceId ?? generateId("trc");

    const { actor, conversation, persistedTurns } = await this.prepareExecution(validated);

    if (signal?.aborted) {
      return {
        conversationId: conversation?.id,
        reply: "",
        finishReason: "cancelled",
        provider: "mock",
        model: "cancelled",
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, costMicroRupees: 0 },
        latencyMs: 0,
        fallbackTriggered: false,
        attempts: 0,
        piiRedacted: false,
        requestId,
        traceId,
        persisted: false,
        cancelled: true,
      };
    }

    const assembled = this.contextAssembler.assemble({
      actor,
      request: validated,
      storedTurns: persistedTurns,
      storedSummary: conversation?.summary ?? null,
    });

    const tenant: AiTenantContext = {
      workspaceId: actor.workspaceId,
      businessId: actor.businessId,
      userId: actor.userId,
      role: actor.effectiveRole,
      planId: actor.planId,
    };

    const response = await this.gateway.execute({
      jobType: "chat",
      tenant,
      requestId,
      traceId,
      assembledPrompt: assembled.assembledPrompt,
      payload: {
        messages: assembled.messages,
      },
      options: {
        timeoutMs: validated.timeoutMs,
        signal,
        promptVersion: assembled.assembledPrompt.promptVersion,
        personaVersion: assembled.assembledPrompt.personaVersion,
      },
    });

    let persisted = false;
    if (conversation && response.data.reply) {
      await this.persistTurnPair(conversation, validated.userMessage, response.data.reply, {
        requestId,
        promptVersion: response.promptVersion,
        provider: response.provider,
        model: response.model,
      });
      persisted = true;
    }

    return {
      conversationId: conversation?.id,
      reply: response.data.reply,
      finishReason: response.data.finishReason,
      provider: response.provider,
      model: response.model,
      usage: response.usage,
      latencyMs: response.latencyMs,
      fallbackTriggered: response.fallbackTriggered,
      attempts: response.attempts,
      piiRedacted: response.piiRedacted,
      requestId: response.requestId,
      traceId: response.traceId,
      promptVersion: response.promptVersion,
      personaVersion: response.personaVersion,
      promptFingerprint: response.promptFingerprint,
      persisted,
      cancelled: false,
    };
  }

  /**
   * Executes a single streaming conversation turn, running all authorization,
   * rate-limiting, validation, and context assembly BEFORE yielding any stream bytes.
   */
  async handleTurnStream(
    rawRequest: OrchestratorTurnRequestInput,
    externalSignal?: AbortSignal,
  ): Promise<{
    stream: AsyncIterable<AiStreamEvent>;
    abortController: AbortController;
    requestId: string;
    traceId: string;
    conversationId?: string;
  }> {
    const validated = this.validateRequest(rawRequest);
    const requestId = validated.requestId ?? generateId("req");
    const traceId = validated.traceId ?? generateId("trc");

    const { actor, conversation, persistedTurns } = await this.prepareExecution(validated);

    const assembled = this.contextAssembler.assemble({
      actor,
      request: validated,
      storedTurns: persistedTurns,
      storedSummary: conversation?.summary ?? null,
    });

    const tenant: AiTenantContext = {
      workspaceId: actor.workspaceId,
      businessId: actor.businessId,
      userId: actor.userId,
      role: actor.effectiveRole,
      planId: actor.planId,
    };

    const abortController = new AbortController();
    const onExternalAbort = () => {
      abortController.abort(externalSignal?.reason);
    };
    if (externalSignal) {
      if (externalSignal.aborted) {
        abortController.abort(externalSignal.reason);
      } else {
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    const gateway = this.gateway;
    const persistTurnPair = this.persistTurnPair.bind(this);

    async function* streamGenerator(): AsyncIterable<AiStreamEvent> {
      try {
        for await (const event of gateway.executeStream({
          jobType: "chat",
          tenant,
          requestId,
          traceId,
          assembledPrompt: assembled.assembledPrompt,
          payload: {
            messages: assembled.messages,
          },
          options: {
            timeoutMs: validated.timeoutMs,
            signal: abortController.signal,
            promptVersion: assembled.assembledPrompt.promptVersion,
            personaVersion: assembled.assembledPrompt.personaVersion,
          },
        })) {
          if (
            event.type === "done" &&
            conversation &&
            event.finishReason !== "cancelled" &&
            event.reply
          ) {
            await persistTurnPair(conversation, validated.userMessage, event.reply, {
              requestId,
              promptVersion: event.promptVersion,
              provider: event.provider,
              model: event.model,
            });
          }
          yield event;
        }
      } finally {
        if (externalSignal) {
          externalSignal.removeEventListener("abort", onExternalAbort);
        }
      }
    }

    return {
      stream: streamGenerator(),
      abortController,
      requestId,
      traceId,
      conversationId: conversation?.id,
    };
  }

  private validateRequest(rawRequest: OrchestratorTurnRequestInput): OrchestratorTurnRequest {
    const parsed = OrchestratorTurnRequestSchema.safeParse(rawRequest);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new AiInvalidRequestError(
        `Invalid conversation request: ${issue?.path.join(".") || "payload"} ${
          issue?.message ?? "validation failed"
        }`,
      );
    }
    return parsed.data;
  }

  private async prepareExecution(validated: OrchestratorTurnRequest): Promise<{
    actor: AuthorizedConversationActor;
    conversation?: ConversationRecord;
    persistedTurns?: ConversationTurnRecord[];
  }> {
    // 1. Authoritative server-side tenant & session check
    const actor = await this.resolveAuthorizedActor(validated.businessId, validated.locationId);

    // 2. Per-user & per-business rate limiting
    await this.rateLimiter.checkAndRecord({
      userId: actor.userId,
      businessId: actor.businessId,
    });

    // 3. Optional conversation continuity (fails closed if unprovisioned DB store)
    let conversation: ConversationRecord | undefined;
    let persistedTurns: ConversationTurnRecord[] | undefined;

    if (validated.persistConversation || validated.conversationId) {
      if (validated.conversationId) {
        const existing = await this.conversationStore.getConversation({
          workspaceId: actor.workspaceId,
          businessId: actor.businessId,
          conversationId: validated.conversationId,
        });
        if (!existing) {
          throw new TenantAccessError("Conversation not found", "NOT_FOUND", 404);
        }
        conversation = existing;
        persistedTurns = await this.conversationStore.getRecentTurns({
          workspaceId: actor.workspaceId,
          businessId: actor.businessId,
          conversationId: existing.id,
          limit: MAX_RECENT_TURNS,
        });
      } else {
        conversation = await this.conversationStore.createConversation({
          workspaceId: actor.workspaceId,
          businessId: actor.businessId,
          userId: actor.userId,
          channel: validated.channel,
          language: validated.language ?? actor.preferredLanguage ?? "en",
        });
        persistedTurns = [];
      }
    }

    return { actor, conversation, persistedTurns };
  }

  private async persistTurnPair(
    conversation: ConversationRecord,
    userMessage: string,
    assistantReply: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    await this.conversationStore.appendTurn({
      workspaceId: conversation.workspaceId,
      businessId: conversation.businessId,
      conversationId: conversation.id,
      role: "user",
      content: userMessage,
      metadata: { requestId: metadata.requestId },
    });
    await this.conversationStore.appendTurn({
      workspaceId: conversation.workspaceId,
      businessId: conversation.businessId,
      conversationId: conversation.id,
      role: "assistant",
      content: assistantReply,
      metadata,
    });
  }

  private async resolveAuthorizedActor(
    businessId: string,
    locationId?: string,
  ): Promise<AuthorizedConversationActor> {
    if (this.authorizer) {
      return await this.authorizer.authorize({ businessId, locationId });
    }

    if (!this.supabase) {
      throw new TenantAccessError(
        "Server authentication context is required to authorize business conversations",
        "UNAUTHENTICATED",
        401,
      );
    }

    const access = await assertBusinessAccess(this.supabase, businessId, {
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
    const { data: subscription } = await this.supabase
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

    const parsedLanguage = SupportedLanguageSchema.safeParse(access.business.preferred_language);
    const preferredLanguage: SupportedLanguage = parsedLanguage.success
      ? parsedLanguage.data
      : "en";

    const businessName =
      access.business.trade_name?.trim() || access.business.legal_name?.trim() || "VyapOne Store";

    return {
      workspaceId,
      businessId: access.business.id,
      userId: access.callerUserId,
      effectiveRole: mapBusinessRoleToPromptRole(access.effectiveRole),
      planId,
      businessName,
      niche: access.business.category || "local_commerce",
      city,
      preferredLanguage,
      locationId: access.locationId,
    };
  }
}

function mapBusinessRoleToPromptRole(role: string | null): EffectiveOrchestratorRole {
  switch (role) {
    case "owner":
    case "manager":
    case "cashier":
    case "staff":
      return role;
    default:
      return "owner";
  }
}

function generateId(prefix: string): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
}
