import type { SupabaseClient } from "@supabase/supabase-js";
import { assertBusinessAccess, TenantAccessError } from "@/lib/auth/tenant-access";
import { normalizePlanId } from "@/lib/plans/constants";
import type { Database } from "@/lib/supabase/types";
import { AiInvalidRequestError } from "../errors";
import { AiGatewayService, getAiGateway } from "../gateway";
import {
  SupportedLanguageSchema,
  type PromptChannel,
  type SupportedLanguage,
} from "../prompts/types";
import {
  CatalogueExtractionService,
  type CatalogueExtractionDraftResult,
  type CatalogueExtractionRequestInput,
} from "../catalogue-extraction";
import {
  PendingActionService,
  type ConfirmPendingActionInput,
  type ProposeActionResponse,
  type ProposePendingActionInput,
  type ResolvePendingActionResponse,
} from "../pending-actions";
import {
  ProposalGenerationService,
  type ProposalGenerationRequestInput,
  type ProposalGenerationResult,
} from "../proposals";
import {
  ProposalSiteGenerationService,
  type GenerateSiteDraftFromProposalResult,
  type ProposalSiteGenerationRequestInput,
} from "../site-generation";
import { BusinessMemoryService, type IMemoryStore } from "../memory";
import { getReadOnlyToolRegistry, type ReadOnlyToolRegistry } from "../tools/registry";
import {
  MAX_TOOL_ROUNDS_PER_TURN,
  OrchestratorToolCallRequestSchema,
  type OrchestratorToolCallRequest,
  type ToolExecutionContext,
  type ToolInvocationResult,
} from "../tools/types";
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
  toolRegistry?: ReadOnlyToolRegistry;
  proposalService?: ProposalGenerationService;
  extractionService?: CatalogueExtractionService;
  pendingActionService?: PendingActionService;
  siteGenerationService?: ProposalSiteGenerationService;
  memoryService?: BusinessMemoryService;
  memoryStore?: IMemoryStore;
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
  private readonly toolRegistry: ReadOnlyToolRegistry;
  private readonly proposalService: ProposalGenerationService;
  private readonly extractionService: CatalogueExtractionService;
  private readonly pendingActionService: PendingActionService;
  private readonly siteGenerationService: ProposalSiteGenerationService;
  private readonly memoryService: BusinessMemoryService;
  private readonly supabase?: SupabaseClient<Database>;

  constructor(config: ConversationOrchestratorConfig = {}) {
    this.gateway = config.gateway ?? getAiGateway();
    this.contextAssembler = config.contextAssembler ?? new ContextAssembler();
    this.conversationStore =
      config.conversationStore ?? new UnprovisionedDurableConversationStore();
    this.rateLimiter = config.rateLimiter ?? new InMemoryConversationRateLimiter();
    this.authorizer = config.authorizer;
    this.toolRegistry = config.toolRegistry ?? getReadOnlyToolRegistry();
    this.supabase = config.supabase;
    this.proposalService =
      config.proposalService ??
      new ProposalGenerationService({
        gateway: this.gateway,
        toolRegistry: this.toolRegistry,
        authorizer: this.authorizer,
        supabase: this.supabase,
      });
    this.extractionService =
      config.extractionService ??
      new CatalogueExtractionService({
        gateway: this.gateway,
        authorizer: this.authorizer,
        supabase: this.supabase,
      });
    this.pendingActionService =
      config.pendingActionService ??
      new PendingActionService({
        authorizer: this.authorizer,
        supabase: this.supabase,
      });
    this.siteGenerationService =
      config.siteGenerationService ??
      new ProposalSiteGenerationService({
        supabase: this.supabase,
        pendingActionStore: this.pendingActionService.getStore(),
      });
    this.memoryService =
      config.memoryService ??
      new BusinessMemoryService({
        store: config.memoryStore,
        authorizer: this.authorizer,
        supabase: this.supabase,
      });
  }

  getToolRegistry(): ReadOnlyToolRegistry {
    return this.toolRegistry;
  }

  getProposalService(): ProposalGenerationService {
    return this.proposalService;
  }

  getExtractionService(): CatalogueExtractionService {
    return this.extractionService;
  }

  getPendingActionService(): PendingActionService {
    return this.pendingActionService;
  }

  getSiteGenerationService(): ProposalSiteGenerationService {
    return this.siteGenerationService;
  }

  getMemoryService(): BusinessMemoryService {
    return this.memoryService;
  }

  /**
   * Translates an explicitly user-approved BusinessProposal into a validated VO-040/VO-041
   * structured WebsiteConfiguration draft without publishing (`VO-057`).
   */
  async generateSiteDraftFromProposal(
    rawRequest: ProposalSiteGenerationRequestInput,
    supabaseOverride?: SupabaseClient<Database>,
  ): Promise<GenerateSiteDraftFromProposalResult> {
    return this.siteGenerationService.generateDraftFromProposal(
      rawRequest,
      supabaseOverride ?? this.supabase,
    );
  }

  /**
   * Proposes an approval-gated PendingAction and ConfirmationCard without executing
   * any material write before explicit human confirmation (`VO-056`).
   */
  async proposePendingAction(input: ProposePendingActionInput): Promise<ProposeActionResponse> {
    return this.pendingActionService.proposeAction(input, this.supabase);
  }

  /**
   * Resolves a user's explicit confirmation, rejection, or cancellation of a PendingAction (`VO-056`).
   */
  async resolvePendingActionConfirmation(
    input: ConfirmPendingActionInput,
  ): Promise<ResolvePendingActionResponse> {
    return this.pendingActionService.confirmAndExecuteAction(input, this.supabase);
  }

  /**
   * Generates a structured, review-gated pre-build proposal grounded in verified business
   * profile, VO-053 read-only tools, niche defaults, and workspace plan entitlements.
   */
  async generateProposal(
    rawRequest: ProposalGenerationRequestInput,
    signal?: AbortSignal,
  ): Promise<ProposalGenerationResult> {
    return this.proposalService.generateProposal(rawRequest, {
      signal,
      supabaseOverride: this.supabase,
    });
  }

  /**
   * Extracts draft catalogue items/prices from authorized business photos or documents
   * without directly mutating live `catalogue_items` (`VO-055`).
   */
  async extractCatalogueFromMedia(
    rawRequest: CatalogueExtractionRequestInput,
    signal?: AbortSignal,
  ): Promise<CatalogueExtractionDraftResult> {
    return this.extractionService.extractDraftItems(rawRequest, {
      signal,
      supabaseOverride: this.supabase,
    });
  }

  /**
   * Executes a single read-only business tool call independently with full server-side
   * actor authorization, tenant scoping, input/output Zod checks, and trace propagation.
   */
  async executeReadOnlyTool(
    rawToolCall: OrchestratorToolCallRequest,
    params: {
      businessId: string;
      locationId?: string;
      channel?: PromptChannel;
      requestId?: string;
      traceId?: string;
      supabaseOverride?: SupabaseClient<Database>;
    },
  ): Promise<ToolInvocationResult> {
    const startedAt = Date.now();
    const requestId = params.requestId ?? generateId("req");
    const traceId = params.traceId ?? generateId("trc");
    const parsedCall = OrchestratorToolCallRequestSchema.safeParse(rawToolCall);
    if (!parsedCall.success) {
      return {
        ok: false,
        toolName:
          typeof (rawToolCall as { toolName?: unknown })?.toolName === "string"
            ? (rawToolCall as { toolName: string }).toolName
            : "unknown",
        code: "INVALID_TOOL_CALL",
        message: "Malformed tool call payload",
        statusCode: 400,
        latencyMs: Date.now() - startedAt,
        requestId,
        traceId,
      };
    }

    let actor: AuthorizedConversationActor;
    try {
      actor = await this.resolveAuthorizedActor(params.businessId, params.locationId);
    } catch (err) {
      if (err instanceof TenantAccessError) {
        return {
          ok: false,
          toolName: parsedCall.data.toolName,
          code: err.code,
          message: err.message,
          statusCode: err.status,
          latencyMs: Date.now() - startedAt,
          requestId,
          traceId,
        };
      }
      return {
        ok: false,
        toolName: parsedCall.data.toolName,
        code: "AUTHORIZATION_FAILED",
        message: "Unable to authorize business tool execution",
        statusCode: 403,
        latencyMs: Date.now() - startedAt,
        requestId,
        traceId,
      };
    }

    const dbClient = params.supabaseOverride ?? this.supabase;
    if (!dbClient) {
      return {
        ok: false,
        toolName: parsedCall.data.toolName,
        code: "UNAVAILABLE",
        message: "Database client is required to execute business tools",
        statusCode: 503,
        latencyMs: Date.now() - startedAt,
        requestId,
        traceId,
      };
    }

    const toolCtx: ToolExecutionContext = {
      userId: actor.userId,
      workspaceId: actor.workspaceId,
      businessId: actor.businessId,
      effectiveRole: actor.effectiveRole,
      locationId: actor.locationId,
      channel: params.channel ?? "app",
      requestId,
      traceId,
      supabase: dbClient,
      skipSupabaseSessionAssertion: Boolean(this.authorizer),
    };

    return this.toolRegistry.execute(parsedCall.data.toolName, parsedCall.data.arguments, toolCtx);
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

    const toolResults = await this.executeRequestedTools({
      actor,
      validated,
      requestId,
      traceId,
      signal,
    });

    const retrievedMemory = await this.memoryService.retrieveSafeContextForActor({
      actor,
      query: validated.userMessage,
      channel: validated.channel,
      authoritativeBusiness: {
        businessName: actor.businessName,
        city: actor.city,
        preferredLanguage: actor.preferredLanguage,
      },
      fallbackOnStoreError: true,
    });

    const allowedTools =
      validated.toolCalls && validated.toolCalls.length > 0
        ? this.toolRegistry.listAllowedTools(actor.effectiveRole, validated.channel)
        : undefined;

    const assembled = this.contextAssembler.assemble({
      actor,
      request: validated,
      storedTurns: persistedTurns,
      storedSummary: conversation?.summary ?? null,
      retrievedMemory,
      toolResults,
      allowedTools,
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
      ...(toolResults.length > 0 ? { toolResults } : {}),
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

    const toolResults = await this.executeRequestedTools({
      actor,
      validated,
      requestId,
      traceId,
      signal: externalSignal,
    });

    const retrievedMemory = await this.memoryService.retrieveSafeContextForActor({
      actor,
      query: validated.userMessage,
      channel: validated.channel,
      authoritativeBusiness: {
        businessName: actor.businessName,
        city: actor.city,
        preferredLanguage: actor.preferredLanguage,
      },
      fallbackOnStoreError: true,
    });

    const allowedTools =
      validated.toolCalls && validated.toolCalls.length > 0
        ? this.toolRegistry.listAllowedTools(actor.effectiveRole, validated.channel)
        : undefined;

    const assembled = this.contextAssembler.assemble({
      actor,
      request: validated,
      storedTurns: persistedTurns,
      storedSummary: conversation?.summary ?? null,
      retrievedMemory,
      toolResults,
      allowedTools,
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

  private async executeRequestedTools(params: {
    actor: AuthorizedConversationActor;
    validated: OrchestratorTurnRequest;
    requestId: string;
    traceId: string;
    signal?: AbortSignal;
  }): Promise<ToolInvocationResult[]> {
    const calls = params.validated.toolCalls;
    if (!calls || calls.length === 0) {
      return [];
    }

    const boundedCalls = calls.slice(0, MAX_TOOL_ROUNDS_PER_TURN);
    const results: ToolInvocationResult[] = [];

    for (const call of boundedCalls) {
      if (params.signal?.aborted) {
        break;
      }

      if (!this.supabase) {
        results.push({
          ok: false,
          toolName: call.toolName,
          code: "UNAVAILABLE",
          message: "Database client is required to execute business tools",
          statusCode: 503,
          latencyMs: 0,
          requestId: params.requestId,
          traceId: params.traceId,
        });
        continue;
      }

      const result = await this.toolRegistry.execute(call.toolName, call.arguments ?? {}, {
        userId: params.actor.userId,
        workspaceId: params.actor.workspaceId,
        businessId: params.actor.businessId,
        effectiveRole: params.actor.effectiveRole,
        locationId: params.actor.locationId,
        channel: params.validated.channel,
        requestId: params.requestId,
        traceId: params.traceId,
        supabase: this.supabase,
        skipSupabaseSessionAssertion: Boolean(this.authorizer),
      });
      results.push(result);
    }

    return results;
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
