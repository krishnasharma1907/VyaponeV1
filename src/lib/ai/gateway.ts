import {
  type AiJobType,
  type AiGatewayRequest,
  type AiGatewayResponse,
  type AiStreamEvent,
  ChatJobPayloadSchema,
  SitePlanJobPayloadSchema,
  CopyJobPayloadSchema,
  ClassifyJobPayloadSchema,
  SummarizeJobPayloadSchema,
  ExtractFromImageJobPayloadSchema,
  TranslateJobPayloadSchema,
} from "./types";
import { deepRedactPii, validateImageExtractionInput } from "./privacy";
import {
  AiInvalidRequestError,
  AiTenantAuthorizationError,
  normalizeProviderError,
  sanitizeSecretText,
} from "./errors";
import { AiRouter } from "./router";
import { type IAiBudgetTracker, InMemoryAiBudgetTracker } from "./accounting";
import { MockAiProviderAdapter } from "./adapters/mock";
import { AnthropicProviderAdapter } from "./adapters/anthropic";
import { GeminiProviderAdapter } from "./adapters/gemini";
import { defaultPromptRegistry, type PromptRegistry } from "./prompts";
import type { PromptContextVariables } from "./prompts/types";

export interface AiGatewayConfig {
  router?: AiRouter;
  budgetTracker?: IAiBudgetTracker;
  promptRegistry?: PromptRegistry;
  anthropicApiKey?: string;
  geminiApiKey?: string;
}

export class AiGatewayService {
  private router: AiRouter;
  private budgetTracker: IAiBudgetTracker;
  private promptRegistry: PromptRegistry;

  constructor(config: AiGatewayConfig = {}) {
    if (config.router) {
      this.router = config.router;
    } else {
      const mockAdapter = new MockAiProviderAdapter();
      const anthropicAdapter = new AnthropicProviderAdapter(config.anthropicApiKey);
      const geminiAdapter = new GeminiProviderAdapter(config.geminiApiKey);

      this.router = new AiRouter([anthropicAdapter, geminiAdapter, mockAdapter]);
    }

    this.budgetTracker = config.budgetTracker ?? new InMemoryAiBudgetTracker();
    this.promptRegistry = config.promptRegistry ?? defaultPromptRegistry;
  }

  getRouter(): AiRouter {
    return this.router;
  }

  getBudgetTracker(): IAiBudgetTracker {
    return this.budgetTracker;
  }

  getPromptRegistry(): PromptRegistry {
    return this.promptRegistry;
  }

  /**
   * Main server-side entry point for all AI capabilities.
   */
  async execute<TJob extends AiJobType>(
    request: AiGatewayRequest<TJob>,
  ): Promise<AiGatewayResponse<TJob>> {
    const startTime = Date.now();
    const requestId =
      request.requestId || `req_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    const traceId =
      request.traceId || `trc_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;

    // 1. Authorize & Validate Tenant Isolation
    this.assertTenantAuthorization(request.tenant);

    // 2. Validate Job Payload
    const validatedPayload = this.validateJobPayload(request.jobType, request.payload);

    // 3. Privacy & PII Redaction
    let sanitizedPayload = validatedPayload;
    let piiRedacted = false;
    if (request.options?.redactPii !== false) {
      const { data, totalRedactions } = deepRedactPii(validatedPayload);
      sanitizedPayload = data;
      piiRedacted = totalRedactions > 0;
    }

    // 4. Assemble Versioned Vya Persona & Job Prompt (fail-closed on invalid version)
    const tenantRole = this.mapTenantRole(request.tenant.role);
    const assembledPrompt =
      request.assembledPrompt ??
      this.promptRegistry.assemblePrompt({
        jobType: request.jobType,
        payload: sanitizedPayload,
        context: {
          userRole: tenantRole,
          ...request.options?.promptContext,
        },
        promptVersion: request.options?.promptVersion,
        personaVersion: request.options?.personaVersion,
        redactPersonalData: request.options?.redactPii !== false,
      });

    piiRedacted = piiRedacted || assembledPrompt.redactionApplied;

    // 5. Budget Estimation and Reservation
    const estimatedCostMicroRupees = this.estimateJobCostMicroRupees(request.jobType);
    const reservation = await this.budgetTracker.reserve(request.tenant, estimatedCostMicroRupees);

    try {
      // 6. Execute via Intelligent Router
      const outcome = await this.router.routeAndExecute(
        {
          ...request,
          payload: sanitizedPayload,
          requestId,
          traceId,
          assembledPrompt,
        },
        request.options,
      );

      // 7. Settle Budget with Exact Cost
      const actualCost = outcome.result.usage.costMicroRupees;
      await this.budgetTracker.settle(reservation, actualCost);

      const latencyMs = Date.now() - startTime;

      return {
        success: true,
        jobType: request.jobType,
        data: outcome.result.data,
        provider: outcome.provider,
        model: outcome.model,
        usage: outcome.result.usage,
        latencyMs,
        fallbackTriggered: outcome.fallbackTriggered,
        attempts: outcome.attempts,
        requestId,
        traceId,
        piiRedacted,
        promptVersion: assembledPrompt.promptVersion,
        personaVersion: assembledPrompt.personaVersion,
        promptFingerprint: assembledPrompt.promptHash,
      };
    } catch (error) {
      // Release reservation on failure so budget is not leaked
      await this.budgetTracker.release(reservation);

      // Safe error logging with sanitized secrets
      const errorMsg = error instanceof Error ? error.message : String(error);
      if (process.env.NODE_ENV !== "test") {
        console.error(
          `[AiGateway] Execution failed for ${request.jobType} (${requestId}): ${sanitizeSecretText(
            errorMsg,
          )}`,
        );
      }

      throw error;
    }
  }

  /**
   * Streams normalized response events (`meta`, `text-delta`, `done`, `error`)
   * with full pre-flight tenant authorization, PII redaction, versioned prompt
   * assembly, atomic budget reservation, and guaranteed resource cleanup.
   */
  async *executeStream<TJob extends AiJobType>(
    request: AiGatewayRequest<TJob>,
  ): AsyncIterable<AiStreamEvent> {
    const startTime = Date.now();
    const requestId =
      request.requestId || `req_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    const traceId =
      request.traceId || `trc_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;

    // 1. Pre-flight auth, payload validation, PII redaction & prompt assembly
    this.assertTenantAuthorization(request.tenant);
    const validatedPayload = this.validateJobPayload(request.jobType, request.payload);

    let sanitizedPayload = validatedPayload;
    let piiRedacted = false;
    if (request.options?.redactPii !== false) {
      const { data, totalRedactions } = deepRedactPii(validatedPayload);
      sanitizedPayload = data;
      piiRedacted = totalRedactions > 0;
    }

    const tenantRole = this.mapTenantRole(request.tenant.role);
    const assembledPrompt =
      request.assembledPrompt ??
      this.promptRegistry.assemblePrompt({
        jobType: request.jobType,
        payload: sanitizedPayload,
        context: {
          userRole: tenantRole,
          ...request.options?.promptContext,
        },
        promptVersion: request.options?.promptVersion,
        personaVersion: request.options?.personaVersion,
        redactPersonalData: request.options?.redactPii !== false,
      });

    piiRedacted = piiRedacted || assembledPrompt.redactionApplied;

    // 2. Atomic budget reservation
    const estimatedCostMicroRupees = this.estimateJobCostMicroRupees(request.jobType);
    const reservation = await this.budgetTracker.reserve(request.tenant, estimatedCostMicroRupees);

    let settled = false;
    let deltaIndex = 0;
    let accumulatedReply = "";
    let lastProvider = this.router.getRoute(request.jobType)?.primaryProvider ?? "mock";
    let lastModel = this.router.getRoute(request.jobType)?.primaryModel ?? "mock-model";
    let fallbackTriggered = false;
    let attempts = 1;

    try {
      for await (const event of this.router.routeAndExecuteStream(
        {
          ...request,
          payload: sanitizedPayload,
          requestId,
          traceId,
          assembledPrompt,
        },
        request.options,
      )) {
        lastProvider = event.provider;
        lastModel = event.model;
        fallbackTriggered = event.fallbackTriggered;
        attempts = event.attempts;

        if (event.type === "start") {
          yield {
            type: "meta",
            requestId,
            traceId,
            provider: event.provider,
            model: event.model,
            promptVersion: assembledPrompt.promptVersion,
            personaVersion: assembledPrompt.personaVersion,
            promptFingerprint: assembledPrompt.promptHash,
            fallbackTriggered: event.fallbackTriggered,
            piiRedacted,
            timestamp: new Date().toISOString(),
          };
        } else if (event.type === "delta" && event.text) {
          accumulatedReply += event.text;
          yield {
            type: "text-delta",
            delta: event.text,
            index: deltaIndex++,
          };
        } else if (event.type === "complete") {
          const usage = event.usage ?? {
            promptTokens: 0,
            completionTokens: 0,
            totalTokens: 0,
            costMicroRupees: 0,
          };
          await this.budgetTracker.settle(reservation, usage.costMicroRupees);
          settled = true;

          yield {
            type: "done",
            reply: accumulatedReply,
            finishReason: event.finishReason ?? "stop",
            usage,
            latencyMs: Date.now() - startTime,
            provider: event.provider,
            model: event.model,
            fallbackTriggered: event.fallbackTriggered,
            attempts: event.attempts,
            requestId,
            traceId,
            promptVersion: assembledPrompt.promptVersion,
            personaVersion: assembledPrompt.personaVersion,
            promptFingerprint: assembledPrompt.promptHash,
          };
          return;
        }
      }

      if (!settled) {
        const cancelled = Boolean(request.options?.signal?.aborted);
        await this.budgetTracker.release(reservation);
        settled = true;
        yield {
          type: "done",
          reply: accumulatedReply,
          finishReason: cancelled ? "cancelled" : "stop",
          usage: {
            promptTokens: 0,
            completionTokens: 0,
            totalTokens: 0,
            costMicroRupees: 0,
          },
          latencyMs: Date.now() - startTime,
          provider: lastProvider,
          model: lastModel,
          fallbackTriggered,
          attempts,
          requestId,
          traceId,
          promptVersion: assembledPrompt.promptVersion,
          personaVersion: assembledPrompt.personaVersion,
          promptFingerprint: assembledPrompt.promptHash,
        };
      }
    } catch (error) {
      if (!settled) {
        await this.budgetTracker.release(reservation);
        settled = true;
      }

      const normalized = normalizeProviderError({
        error,
        provider: lastProvider,
        model: lastModel,
      });

      yield {
        type: "error",
        code: normalized.category,
        category: normalized.category,
        message: sanitizeSecretText(normalized.message),
        retryable: normalized.retryable,
        requestId,
        traceId,
        ...(accumulatedReply ? { partialReply: accumulatedReply } : {}),
      };
    } finally {
      if (!settled) {
        await this.budgetTracker.release(reservation);
      }
    }
  }

  private mapTenantRole(role?: string): PromptContextVariables["userRole"] {
    switch (role) {
      case "owner":
      case "reseller":
      case "manager":
      case "staff":
      case "cashier":
      case "customer":
        return role;
      default:
        return "owner";
    }
  }

  private assertTenantAuthorization(tenant: AiGatewayRequest["tenant"]): void {
    if (!tenant) {
      throw new AiTenantAuthorizationError("Tenant context is required for AI gateway calls");
    }

    if (!tenant.workspaceId || tenant.workspaceId.trim().length === 0) {
      throw new AiTenantAuthorizationError("Workspace ID is required for AI gateway calls");
    }

    if (!tenant.userId || tenant.userId.trim().length === 0) {
      throw new AiTenantAuthorizationError("User ID is required for AI gateway calls");
    }
  }

  private validateJobPayload<TJob extends AiJobType>(
    jobType: TJob,
    payload: unknown,
  ): AiGatewayRequest<TJob>["payload"] {
    try {
      switch (jobType) {
        case "chat":
          return ChatJobPayloadSchema.parse(payload) as AiGatewayRequest<TJob>["payload"];
        case "site_plan":
          return SitePlanJobPayloadSchema.parse(payload) as AiGatewayRequest<TJob>["payload"];
        case "copy":
          return CopyJobPayloadSchema.parse(payload) as AiGatewayRequest<TJob>["payload"];
        case "classify":
          return ClassifyJobPayloadSchema.parse(payload) as AiGatewayRequest<TJob>["payload"];
        case "summarize":
          return SummarizeJobPayloadSchema.parse(payload) as AiGatewayRequest<TJob>["payload"];
        case "extract_from_image": {
          const parsed = ExtractFromImageJobPayloadSchema.parse(payload);
          const validation = validateImageExtractionInput(parsed.imageBase64, parsed.mimeType);
          if (!validation.valid) {
            throw new AiInvalidRequestError(validation.error || "Invalid image input");
          }
          return parsed as AiGatewayRequest<TJob>["payload"];
        }
        case "translate":
          return TranslateJobPayloadSchema.parse(payload) as AiGatewayRequest<TJob>["payload"];
        default:
          throw new AiInvalidRequestError(`Unknown job type: ${jobType}`);
      }
    } catch (err) {
      if (err instanceof AiInvalidRequestError) {
        throw err;
      }
      const msg = err instanceof Error ? err.message : "Validation error";
      throw new AiInvalidRequestError(`Invalid payload for job type '${jobType}': ${msg}`);
    }
  }

  private estimateJobCostMicroRupees(jobType: AiJobType): number {
    switch (jobType) {
      case "site_plan":
      case "extract_from_image":
        return 1_500_000; // ₹1.50 reservation
      case "chat":
        return 800_000; // ₹0.80 reservation
      case "copy":
      case "summarize":
      case "translate":
        return 200_000; // ₹0.20 reservation
      case "classify":
      default:
        return 100_000; // ₹0.10 reservation
    }
  }
}

/**
 * Singleton server-side AI Gateway instance.
 */
let gatewayInstance: AiGatewayService | undefined;

export function getAiGateway(): AiGatewayService {
  if (!gatewayInstance) {
    gatewayInstance = new AiGatewayService();
  }
  return gatewayInstance;
}
