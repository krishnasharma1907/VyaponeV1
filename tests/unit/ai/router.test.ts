import { describe, it, expect, beforeEach } from "vitest";
import { AiRouter, DEFAULT_ROUTING_TABLE } from "@/lib/ai/router";
import { MockAiProviderAdapter } from "@/lib/ai/adapters/mock";
import { CircuitBreakerRegistry } from "@/lib/ai/circuit-breaker";
import { AI_MODELS } from "@/lib/ai/types";
import { AiInvalidRequestError } from "@/lib/ai/errors";
import type { AiGatewayRequest } from "@/lib/ai/types";

describe("AI Gateway - Router & Intelligent Fallback", () => {
  beforeEach(() => {
    CircuitBreakerRegistry.getInstance().resetAll();
  });

  const baseRequest: AiGatewayRequest<"chat"> = {
    jobType: "chat",
    tenant: { workspaceId: "ws_router_01", userId: "usr_1" },
    payload: {
      messages: [{ role: "user", content: "Hello Vya" }],
    },
  };

  it("verifies default routing table assigns heavy models to complex jobs and lightweight to fast jobs", () => {
    // Chat and Site Plan are heavy tasks -> Primary is Claude Sonnet
    expect(DEFAULT_ROUTING_TABLE.chat.primaryModel).toBe(AI_MODELS.CLAUDE_SONNET);
    expect(DEFAULT_ROUTING_TABLE.site_plan.primaryModel).toBe(AI_MODELS.CLAUDE_SONNET);

    // Copy, Classify, Translate are lightweight -> Primary is Gemini Flash / Flash-Lite
    expect(DEFAULT_ROUTING_TABLE.copy.primaryModel).toBe(AI_MODELS.GEMINI_FLASH);
    expect(DEFAULT_ROUTING_TABLE.classify.primaryModel).toBe(AI_MODELS.GEMINI_FLASH_LITE);
    expect(DEFAULT_ROUTING_TABLE.translate.primaryModel).toBe(AI_MODELS.GEMINI_FLASH);
  });

  it("routes to primary adapter when primary is healthy", async () => {
    const primaryMock = new MockAiProviderAdapter({ failureMode: "none" });
    const fallbackMock = new MockAiProviderAdapter({ failureMode: "none" });

    // Custom test router mapping chat to primary 'mock'
    const router = new AiRouter([primaryMock, fallbackMock], {
      chat: {
        primaryProvider: "mock",
        primaryModel: "mock-model",
        fallbackProvider: "mock",
        fallbackModel: "mock-model",
        defaultTimeoutMs: 5000,
      },
    });

    const outcome = await router.routeAndExecute(baseRequest);

    expect(outcome.provider).toBe("mock");
    expect(outcome.fallbackTriggered).toBe(false);
    expect(outcome.attempts).toBe(1);
  });

  it("transparently triggers fallback when primary encounters a transient error", async () => {
    const failingPrimary = new MockAiProviderAdapter({ failureMode: "transient" });
    // Define an adapter standing in for fallback
    const healthyFallback = new MockAiProviderAdapter({ failureMode: "none" });
    // Override provider id of fallback adapter for test
    Object.defineProperty(healthyFallback, "provider", { value: "gemini" });

    const router = new AiRouter([failingPrimary, healthyFallback], {
      chat: {
        primaryProvider: "mock",
        primaryModel: "mock-primary",
        fallbackProvider: "gemini",
        fallbackModel: "gemini-fallback",
        defaultTimeoutMs: 5000,
      },
    });

    const outcome = await router.routeAndExecute(baseRequest);

    expect(outcome.fallbackTriggered).toBe(true);
    expect(outcome.provider).toBe("gemini");
    expect(outcome.model).toBe("gemini-fallback");
  });

  it("triggers fallback immediately when primary circuit breaker is OPEN", async () => {
    const primaryAdapter = new MockAiProviderAdapter();
    const fallbackAdapter = new MockAiProviderAdapter();
    Object.defineProperty(fallbackAdapter, "provider", { value: "gemini" });

    // Force trip primary circuit breaker
    const primaryBreaker = CircuitBreakerRegistry.getInstance().get("mock");
    primaryBreaker.recordFailure();
    primaryBreaker.recordFailure();
    primaryBreaker.recordFailure();
    expect(primaryBreaker.getState()).toBe("OPEN");

    const router = new AiRouter([primaryAdapter, fallbackAdapter], {
      chat: {
        primaryProvider: "mock",
        primaryModel: "mock-model",
        fallbackProvider: "gemini",
        fallbackModel: "gemini-model",
        defaultTimeoutMs: 5000,
      },
    });

    const outcome = await router.routeAndExecute(baseRequest);

    expect(outcome.fallbackTriggered).toBe(true);
    expect(outcome.provider).toBe("gemini");
  });

  it("fails fast on non-retryable errors (e.g. invalid request) without falling back", async () => {
    const primaryMock = new MockAiProviderAdapter({ failureMode: "invalid_request" });
    const fallbackMock = new MockAiProviderAdapter({ failureMode: "none" });
    Object.defineProperty(fallbackMock, "provider", { value: "gemini" });

    const router = new AiRouter([primaryMock, fallbackMock], {
      chat: {
        primaryProvider: "mock",
        primaryModel: "mock-model",
        fallbackProvider: "gemini",
        fallbackModel: "gemini-model",
        defaultTimeoutMs: 5000,
      },
    });

    await expect(router.routeAndExecute(baseRequest)).rejects.toThrow(AiInvalidRequestError);
  });

  it("respects forceProvider option and avoids fallback when explicit provider is requested", async () => {
    const primaryMock = new MockAiProviderAdapter({ failureMode: "transient" });
    const fallbackMock = new MockAiProviderAdapter({ failureMode: "none" });
    Object.defineProperty(fallbackMock, "provider", { value: "gemini" });

    const router = new AiRouter([primaryMock, fallbackMock], {
      chat: {
        primaryProvider: "mock",
        primaryModel: "mock-model",
        fallbackProvider: "gemini",
        fallbackModel: "gemini-model",
        defaultTimeoutMs: 5000,
      },
    });

    // Force mock provider even if it fails
    await expect(
      router.routeAndExecute(baseRequest, { forceProvider: "mock", maxRetries: 0 }),
    ).rejects.toThrow();
  });
});
