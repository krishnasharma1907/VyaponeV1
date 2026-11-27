import { describe, it, expect, beforeEach } from "vitest";
import { AiGatewayService } from "@/lib/ai/gateway";
import { MockAiProviderAdapter } from "@/lib/ai/adapters/mock";
import { AiRouter } from "@/lib/ai/router";
import { InMemoryAiBudgetTracker } from "@/lib/ai/accounting";
import { AiTenantAuthorizationError, AiBudgetExceededError } from "@/lib/ai/errors";
import { CircuitBreakerRegistry } from "@/lib/ai/circuit-breaker";

describe("AI Gateway - Gateway Service Orchestration & Tenant Isolation", () => {
  beforeEach(() => {
    CircuitBreakerRegistry.getInstance().resetAll();
  });

  function setupService(budgetTracker = new InMemoryAiBudgetTracker()) {
    const mockAdapter = new MockAiProviderAdapter();
    const router = new AiRouter([mockAdapter], {
      chat: {
        primaryProvider: "mock",
        primaryModel: "mock-model",
        fallbackProvider: "mock",
        fallbackModel: "mock-model",
        defaultTimeoutMs: 5000,
      },
    });
    return new AiGatewayService({ router, budgetTracker });
  }

  it("requires workspaceId and userId enforcing tenant isolation", async () => {
    const gateway = setupService();

    // Missing workspaceId
    await expect(
      gateway.execute({
        jobType: "chat",
        tenant: { workspaceId: "", userId: "usr_1" },
        payload: { messages: [{ role: "user", content: "Hi" }] },
      }),
    ).rejects.toThrow(AiTenantAuthorizationError);

    // Missing userId
    await expect(
      gateway.execute({
        jobType: "chat",
        tenant: { workspaceId: "ws_1", userId: "" },
        payload: { messages: [{ role: "user", content: "Hi" }] },
      }),
    ).rejects.toThrow(AiTenantAuthorizationError);
  });

  it("attaches traceId and requestId and computes latencyMs", async () => {
    const gateway = setupService();
    const response = await gateway.execute({
      jobType: "chat",
      tenant: { workspaceId: "ws_trace_01", userId: "usr_1" },
      requestId: "custom_req_123",
      traceId: "custom_trc_456",
      payload: { messages: [{ role: "user", content: "Hello" }] },
    });

    expect(response.requestId).toBe("custom_req_123");
    expect(response.traceId).toBe("custom_trc_456");
    expect(response.latencyMs).toBeGreaterThanOrEqual(0);
    expect(response.usage.costMicroRupees).toBeGreaterThanOrEqual(0);
  });

  it("automatically redacts PII before sending to model when redactPii is true", async () => {
    const gateway = setupService();
    const response = await gateway.execute({
      jobType: "chat",
      tenant: { workspaceId: "ws_pii_01", userId: "usr_1" },
      options: { redactPii: true },
      payload: {
        messages: [{ role: "user", content: "Call me at +91 9876543210 about sweet order." }],
      },
    });

    expect(response.piiRedacted).toBe(true);
  });

  it("blocks requests when tenant monthly budget is exhausted", async () => {
    const budgetTracker = new InMemoryAiBudgetTracker();
    const gateway = setupService(budgetTracker);

    const tenant = { workspaceId: "ws_exhausted_01", userId: "usr_1", planId: "starter" };

    // Consume all 50,000,000 micro-rupees of starter plan
    const res = await budgetTracker.reserve(tenant, 50_000_000);
    await budgetTracker.settle(res, 50_000_000);

    // Next request must be rejected with budget exceeded
    await expect(
      gateway.execute({
        jobType: "chat",
        tenant,
        payload: { messages: [{ role: "user", content: "Hi" }] },
      }),
    ).rejects.toThrow(AiBudgetExceededError);
  });
});
