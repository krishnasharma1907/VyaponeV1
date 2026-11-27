import { describe, it, expect, beforeEach } from "vitest";
import { CircuitBreaker, CircuitBreakerRegistry } from "@/lib/ai/circuit-breaker";
import { AiCircuitBreakerError } from "@/lib/ai/errors";

describe("AI Gateway - Circuit Breaker Resilience", () => {
  beforeEach(() => {
    CircuitBreakerRegistry.getInstance().resetAll();
  });

  it("starts in CLOSED state and allows execution", () => {
    const breaker = new CircuitBreaker("anthropic", { failureThreshold: 3 });
    expect(breaker.getState()).toBe("CLOSED");
    expect(breaker.canExecute()).toBe(true);
    expect(() => breaker.assertCanExecute()).not.toThrow();
  });

  it("trips to OPEN state after reaching failure threshold", () => {
    const breaker = new CircuitBreaker("anthropic", { failureThreshold: 3 });

    breaker.recordFailure();
    expect(breaker.getState()).toBe("CLOSED");

    breaker.recordFailure();
    expect(breaker.getState()).toBe("CLOSED");

    breaker.recordFailure();
    expect(breaker.getState()).toBe("OPEN");
    expect(breaker.canExecute()).toBe(false);
    expect(() => breaker.assertCanExecute()).toThrow(AiCircuitBreakerError);
  });

  it("transitions to HALF_OPEN after reset timeout expires", async () => {
    const breaker = new CircuitBreaker("gemini", {
      failureThreshold: 2,
      resetTimeoutMs: 50,
      halfOpenSuccessThreshold: 2,
    });

    breaker.recordFailure();
    breaker.recordFailure();
    expect(breaker.getState()).toBe("OPEN");

    // Wait past reset timeout
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(breaker.getState()).toBe("HALF_OPEN");
    expect(breaker.canExecute()).toBe(true);
  });

  it("re-trips to OPEN immediately if failure occurs during HALF_OPEN state", async () => {
    const breaker = new CircuitBreaker("gemini", {
      failureThreshold: 2,
      resetTimeoutMs: 30,
    });

    breaker.recordFailure();
    breaker.recordFailure();
    expect(breaker.getState()).toBe("OPEN");

    await new Promise((resolve) => setTimeout(resolve, 35));
    expect(breaker.getState()).toBe("HALF_OPEN");

    // Failure during half-open canary probe
    breaker.recordFailure();
    expect(breaker.getState()).toBe("OPEN");
  });

  it("closes circuit after consecutive successes in HALF_OPEN state", async () => {
    const breaker = new CircuitBreaker("anthropic", {
      failureThreshold: 2,
      resetTimeoutMs: 30,
      halfOpenSuccessThreshold: 2,
    });

    breaker.recordFailure();
    breaker.recordFailure();
    expect(breaker.getState()).toBe("OPEN");

    await new Promise((resolve) => setTimeout(resolve, 35));
    expect(breaker.getState()).toBe("HALF_OPEN");

    breaker.recordSuccess();
    expect(breaker.getState()).toBe("HALF_OPEN");

    breaker.recordSuccess();
    expect(breaker.getState()).toBe("CLOSED");
    expect(breaker.canExecute()).toBe(true);
  });
});
