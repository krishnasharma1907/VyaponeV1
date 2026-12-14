import type { AiJobType, AiProviderId, AiGatewayRequest, AiGatewayOptions } from "./types";
import { AI_MODELS } from "./types";
import type {
  AdapterExecutionResult,
  AdapterStreamChunk,
  AiProviderAdapter,
} from "./adapters/interface";
import { CircuitBreakerRegistry } from "./circuit-breaker";
import {
  AiGatewayError,
  AiCircuitBreakerError,
  AiAuthenticationError,
  normalizeProviderError,
} from "./errors";

export interface ModelRouteDefinition {
  primaryProvider: AiProviderId;
  primaryModel: string;
  fallbackProvider: AiProviderId;
  fallbackModel: string;
  defaultTimeoutMs: number;
}

/**
 * Intelligent Model Routing Table adhering to PRD FINAL §6.8 and ADR-007.
 */
export const DEFAULT_ROUTING_TABLE: Record<AiJobType, ModelRouteDefinition> = {
  // Complex, high-nuance conversational assistant
  chat: {
    primaryProvider: "anthropic",
    primaryModel: AI_MODELS.CLAUDE_SONNET,
    fallbackProvider: "gemini",
    fallbackModel: AI_MODELS.GEMINI_FLASH,
    defaultTimeoutMs: 15_000,
  },
  // High-creativity website proposals and structured architecture
  site_plan: {
    primaryProvider: "anthropic",
    primaryModel: AI_MODELS.CLAUDE_SONNET,
    fallbackProvider: "gemini",
    fallbackModel: AI_MODELS.GEMINI_FLASH,
    defaultTimeoutMs: 20_000,
  },
  // Fast, catchy copy generation
  copy: {
    primaryProvider: "gemini",
    primaryModel: AI_MODELS.GEMINI_FLASH,
    fallbackProvider: "anthropic",
    fallbackModel: AI_MODELS.CLAUDE_HAIKU,
    defaultTimeoutMs: 10_000,
  },
  // Fast classification of intents and queries
  classify: {
    primaryProvider: "gemini",
    primaryModel: AI_MODELS.GEMINI_FLASH_LITE,
    fallbackProvider: "anthropic",
    fallbackModel: AI_MODELS.CLAUDE_HAIKU,
    defaultTimeoutMs: 8_000,
  },
  // Concise summarization of reviews and transcripts
  summarize: {
    primaryProvider: "gemini",
    primaryModel: AI_MODELS.GEMINI_FLASH,
    fallbackProvider: "anthropic",
    fallbackModel: AI_MODELS.CLAUDE_HAIKU,
    defaultTimeoutMs: 12_000,
  },
  // Multimodal visual extraction from cards, menus and price lists
  extract_from_image: {
    primaryProvider: "gemini",
    primaryModel: AI_MODELS.GEMINI_FLASH,
    fallbackProvider: "anthropic",
    fallbackModel: AI_MODELS.CLAUDE_SONNET,
    defaultTimeoutMs: 25_000,
  },
  // Fast Indian language translation
  translate: {
    primaryProvider: "gemini",
    primaryModel: AI_MODELS.GEMINI_FLASH,
    fallbackProvider: "anthropic",
    fallbackModel: AI_MODELS.CLAUDE_HAIKU,
    defaultTimeoutMs: 10_000,
  },
};

export interface RouterExecutionOutcome<TJob extends AiJobType = AiJobType> {
  result: AdapterExecutionResult<TJob>;
  provider: AiProviderId;
  model: string;
  fallbackTriggered: boolean;
  attempts: number;
}

export interface RouterStreamEvent {
  type: "start" | "delta" | "complete";
  provider: AiProviderId;
  model: string;
  fallbackTriggered: boolean;
  attempts: number;
  text?: string;
  usage?: AdapterExecutionResult["usage"];
  finishReason?: Extract<AdapterStreamChunk, { type: "complete" }>["finishReason"];
}

export class AiRouter {
  private adapters = new Map<AiProviderId, AiProviderAdapter>();
  private circuitBreakers = CircuitBreakerRegistry.getInstance();
  private routingTable: Record<AiJobType, ModelRouteDefinition>;

  constructor(
    adapters: AiProviderAdapter[],
    customRoutingTable?: Partial<Record<AiJobType, ModelRouteDefinition>>,
  ) {
    for (const adapter of adapters) {
      this.adapters.set(adapter.provider, adapter);
    }
    this.routingTable = {
      ...DEFAULT_ROUTING_TABLE,
      ...customRoutingTable,
    };
  }

  registerAdapter(adapter: AiProviderAdapter): void {
    this.adapters.set(adapter.provider, adapter);
  }

  getAdapter(provider: AiProviderId): AiProviderAdapter | undefined {
    return this.adapters.get(provider);
  }

  getRoute(jobType: AiJobType): ModelRouteDefinition {
    return this.routingTable[jobType];
  }

  /**
   * Executes a job through the router with:
   * 1. Primary provider execution.
   * 2. Circuit-breaker check.
   * 3. Bounded transient retry.
   * 4. Automatic transparent failover to fallback provider.
   */
  async routeAndExecute<TJob extends AiJobType>(
    request: AiGatewayRequest<TJob>,
    options?: AiGatewayOptions,
  ): Promise<RouterExecutionOutcome<TJob>> {
    const route = this.getRoute(request.jobType);
    if (!route) {
      throw new AiGatewayError({
        message: `No route defined for job type: ${request.jobType}`,
        category: "INVALID_REQUEST",
        retryable: false,
      });
    }

    // Determine target primary provider and model (allowing options override)
    const primaryProviderId = options?.forceProvider ?? route.primaryProvider;
    const primaryModel = options?.forceModel ?? route.primaryModel;
    const timeoutMs = options?.timeoutMs ?? route.defaultTimeoutMs;
    const maxRetries = options?.maxRetries ?? 1;

    let attempts = 0;

    // Check primary adapter
    const primaryAdapter = this.adapters.get(primaryProviderId);
    const primaryBreaker = this.circuitBreakers.get(primaryProviderId);

    const isPrimaryUsable =
      primaryAdapter && primaryAdapter.isConfigured() && primaryBreaker.canExecute();

    if (isPrimaryUsable) {
      try {
        attempts++;
        const result = await this.executeWithRetry(
          primaryAdapter,
          request,
          primaryModel,
          timeoutMs,
          maxRetries,
        );
        primaryBreaker.recordSuccess();

        return {
          result,
          provider: primaryProviderId,
          model: primaryModel,
          fallbackTriggered: false,
          attempts,
        };
      } catch (primaryError) {
        primaryBreaker.recordFailure();

        // If forceProvider was set explicitly, do not fallback
        if (options?.forceProvider) {
          throw primaryError;
        }

        const normalized = normalizeProviderError({
          error: primaryError,
          provider: primaryProviderId,
          model: primaryModel,
        });

        // If non-retryable error (e.g. invalid request or budget exceeded), fail immediately
        if (
          normalized.category === "INVALID_REQUEST" ||
          normalized.category === "BUDGET_EXCEEDED" ||
          normalized.category === "TENANT_RESTRICTED"
        ) {
          throw normalized;
        }

        // Continue to fallback below
      }
    } else {
      // Primary not usable (not configured or circuit OPEN)
      if (options?.forceProvider) {
        if (!primaryAdapter?.isConfigured()) {
          throw new AiAuthenticationError(
            `Forced provider '${primaryProviderId}' is not configured`,
            primaryProviderId,
          );
        }
        throw new AiCircuitBreakerError(primaryProviderId);
      }
    }

    // Execute fallback
    const fallbackProviderId = route.fallbackProvider;
    const fallbackModel = route.fallbackModel;
    const fallbackAdapter = this.adapters.get(fallbackProviderId);
    const fallbackBreaker = this.circuitBreakers.get(fallbackProviderId);

    if (!fallbackAdapter || !fallbackAdapter.isConfigured()) {
      throw new AiAuthenticationError(
        `Both primary and fallback provider '${fallbackProviderId}' are unavailable or unconfigured`,
        fallbackProviderId,
      );
    }

    if (!fallbackBreaker.canExecute()) {
      throw new AiCircuitBreakerError(fallbackProviderId);
    }

    try {
      attempts++;
      const result = await this.executeWithRetry(
        fallbackAdapter,
        request,
        fallbackModel,
        timeoutMs,
        maxRetries,
      );
      fallbackBreaker.recordSuccess();

      return {
        result,
        provider: fallbackProviderId,
        model: fallbackModel,
        fallbackTriggered: true,
        attempts,
      };
    } catch (fallbackError) {
      fallbackBreaker.recordFailure();
      throw normalizeProviderError({
        error: fallbackError,
        provider: fallbackProviderId,
        model: fallbackModel,
      });
    }
  }

  /**
   * Streams tokens through primary -> fallback routing.
   * Failover is permitted ONLY before the first text chunk has been emitted so output
   * never mixes partial responses from two different models.
   */
  async *routeAndExecuteStream<TJob extends AiJobType>(
    request: AiGatewayRequest<TJob>,
    options?: AiGatewayOptions,
  ): AsyncIterable<RouterStreamEvent> {
    const route = this.getRoute(request.jobType);
    if (!route) {
      throw new AiGatewayError({
        message: `No route defined for job type: ${request.jobType}`,
        category: "INVALID_REQUEST",
        retryable: false,
      });
    }

    const primaryProviderId = options?.forceProvider ?? route.primaryProvider;
    const primaryModel = options?.forceModel ?? route.primaryModel;
    const timeoutMs = options?.timeoutMs ?? route.defaultTimeoutMs;
    const signal = options?.signal;

    let attempts = 0;

    const primaryAdapter = this.adapters.get(primaryProviderId);
    const primaryBreaker = this.circuitBreakers.get(primaryProviderId);
    const isPrimaryUsable =
      primaryAdapter && primaryAdapter.isConfigured() && primaryBreaker.canExecute();

    if (isPrimaryUsable) {
      attempts++;
      let emittedDelta = false;
      try {
        yield {
          type: "start",
          provider: primaryProviderId,
          model: primaryModel,
          fallbackTriggered: false,
          attempts,
        };

        for await (const chunk of this.streamFromAdapter(
          primaryAdapter,
          request,
          primaryModel,
          timeoutMs,
          signal,
        )) {
          if (chunk.type === "delta") {
            emittedDelta = true;
            yield {
              type: "delta",
              provider: primaryProviderId,
              model: primaryModel,
              fallbackTriggered: false,
              attempts,
              text: chunk.text,
            };
          } else {
            primaryBreaker.recordSuccess();
            yield {
              type: "complete",
              provider: primaryProviderId,
              model: primaryModel,
              fallbackTriggered: false,
              attempts,
              usage: chunk.usage,
              finishReason: chunk.finishReason,
            };
            return;
          }
        }
        primaryBreaker.recordSuccess();
        return;
      } catch (primaryError) {
        primaryBreaker.recordFailure();
        const normalized = normalizeProviderError({
          error: primaryError,
          provider: primaryProviderId,
          model: primaryModel,
        });

        // If client aborted, forced provider, non-retryable validation error, or chunks already streamed -> fail immediately
        if (
          signal?.aborted ||
          emittedDelta ||
          options?.forceProvider ||
          normalized.category === "INVALID_REQUEST" ||
          normalized.category === "BUDGET_EXCEEDED" ||
          normalized.category === "TENANT_RESTRICTED"
        ) {
          throw normalized;
        }
      }
    } else if (options?.forceProvider) {
      if (!primaryAdapter?.isConfigured()) {
        throw new AiAuthenticationError(
          `Forced provider '${primaryProviderId}' is not configured`,
          primaryProviderId,
        );
      }
      throw new AiCircuitBreakerError(primaryProviderId);
    }

    // Fallback provider execution
    const fallbackProviderId = route.fallbackProvider;
    const fallbackModel = route.fallbackModel;
    const fallbackAdapter = this.adapters.get(fallbackProviderId);
    const fallbackBreaker = this.circuitBreakers.get(fallbackProviderId);

    if (!fallbackAdapter || !fallbackAdapter.isConfigured()) {
      throw new AiAuthenticationError(
        `Both primary and fallback provider '${fallbackProviderId}' are unavailable or unconfigured`,
        fallbackProviderId,
      );
    }

    if (!fallbackBreaker.canExecute()) {
      throw new AiCircuitBreakerError(fallbackProviderId);
    }

    attempts++;
    try {
      yield {
        type: "start",
        provider: fallbackProviderId,
        model: fallbackModel,
        fallbackTriggered: true,
        attempts,
      };

      for await (const chunk of this.streamFromAdapter(
        fallbackAdapter,
        request,
        fallbackModel,
        timeoutMs,
        signal,
      )) {
        if (chunk.type === "delta") {
          yield {
            type: "delta",
            provider: fallbackProviderId,
            model: fallbackModel,
            fallbackTriggered: true,
            attempts,
            text: chunk.text,
          };
        } else {
          fallbackBreaker.recordSuccess();
          yield {
            type: "complete",
            provider: fallbackProviderId,
            model: fallbackModel,
            fallbackTriggered: true,
            attempts,
            usage: chunk.usage,
            finishReason: chunk.finishReason,
          };
          return;
        }
      }
      fallbackBreaker.recordSuccess();
    } catch (fallbackError) {
      fallbackBreaker.recordFailure();
      throw normalizeProviderError({
        error: fallbackError,
        provider: fallbackProviderId,
        model: fallbackModel,
      });
    }
  }

  private async *streamFromAdapter<TJob extends AiJobType>(
    adapter: AiProviderAdapter,
    request: AiGatewayRequest<TJob>,
    model: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): AsyncIterable<AdapterStreamChunk> {
    if (adapter.executeStream) {
      yield* adapter.executeStream(request, model, { timeoutMs, signal });
      return;
    }

    const res = await adapter.execute(request, model, timeoutMs);
    const text =
      request.jobType === "chat"
        ? ((res.data as { reply?: string }).reply ?? "")
        : JSON.stringify(res.data);

    if (text) {
      yield { type: "delta", text };
    }
    yield {
      type: "complete",
      finishReason: "stop",
      usage: res.usage,
    };
  }

  private async executeWithRetry<TJob extends AiJobType>(
    adapter: AiProviderAdapter,
    request: AiGatewayRequest<TJob>,
    model: string,
    timeoutMs: number,
    maxRetries: number,
  ): Promise<AdapterExecutionResult<TJob>> {
    let lastError: unknown;
    for (let i = 0; i <= maxRetries; i++) {
      try {
        return await adapter.execute(request, model, timeoutMs);
      } catch (err) {
        lastError = err;
        const normalized = normalizeProviderError({
          error: err,
          provider: adapter.provider,
          model,
        });

        // Only retry if retryable and retries remain
        if (!normalized.retryable || i >= maxRetries) {
          throw normalized;
        }

        // Exponential backoff with jitter
        const backoffMs = Math.min(100 * Math.pow(2, i) + Math.random() * 50, 1000);
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
      }
    }
    throw lastError;
  }
}
