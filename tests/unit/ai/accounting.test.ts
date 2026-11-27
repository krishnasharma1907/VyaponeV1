import { describe, it, expect, beforeEach } from "vitest";
import {
  calculateCostMicroRupees,
  InMemoryAiBudgetTracker,
  PLAN_MONTHLY_BUDGETS_MICRO_RUPEES,
} from "@/lib/ai/accounting";
import { AI_MODELS } from "@/lib/ai/types";
import { AiBudgetExceededError } from "@/lib/ai/errors";

describe("AI Gateway - Cost Accounting & Budget Enforcement", () => {
  let tracker: InMemoryAiBudgetTracker;

  beforeEach(() => {
    tracker = new InMemoryAiBudgetTracker();
  });

  it("calculates exact integer micro-rupees without floating point drift", () => {
    // Claude 3.5 Sonnet: 250 micro-rupees prompt, 1250 micro-rupees completion
    const cost = calculateCostMicroRupees(AI_MODELS.CLAUDE_SONNET, 1000, 500);
    // (1000 * 250) + (500 * 1250) = 250,000 + 625,000 = 875,000 micro-rupees (₹0.875)
    expect(cost).toBe(875_000);
    expect(Number.isInteger(cost)).toBe(true);

    // Gemini 1.5 Flash: 30 prompt, 120 completion
    const geminiCost = calculateCostMicroRupees(AI_MODELS.GEMINI_FLASH, 2000, 1000);
    // (2000 * 30) + (1000 * 120) = 60,000 + 120,000 = 180,000 micro-rupees (₹0.18)
    expect(geminiCost).toBe(180_000);
    expect(Number.isInteger(geminiCost)).toBe(true);
  });

  it("enforces plan monthly budget tiers in integer micro-rupees", async () => {
    // Starter: ₹50/mo = 50,000,000 micro-rupees
    expect(PLAN_MONTHLY_BUDGETS_MICRO_RUPEES.starter).toBe(50_000_000);
    // Growth/Pro: ₹250/mo = 250,000,000 micro-rupees
    expect(PLAN_MONTHLY_BUDGETS_MICRO_RUPEES.growth).toBe(250_000_000);
    // Agency: ₹1,000/mo = 1,000,000,000 micro-rupees
    expect(PLAN_MONTHLY_BUDGETS_MICRO_RUPEES.agency).toBe(1_000_000_000);

    const status = await tracker.getStatus("ws_starter", "starter");
    expect(status.totalBudgetMicroRupees).toBe(50_000_000);
    expect(status.availableMicroRupees).toBe(50_000_000);
  });

  it("handles budget reservation, settlement and release lifecycle", async () => {
    const tenant = { workspaceId: "ws_life_01", userId: "usr_1", planId: "starter" };

    // Reserve 5,000,000 micro-rupees
    const reservation = await tracker.reserve(tenant, 5_000_000);
    expect(reservation.reservedMicroRupees).toBe(5_000_000);

    let status = await tracker.getStatus(tenant.workspaceId, "starter");
    expect(status.reservedMicroRupees).toBe(5_000_000);
    expect(status.availableMicroRupees).toBe(45_000_000);

    // Settle with actual cost of 3,500,000 micro-rupees
    await tracker.settle(reservation, 3_500_000);

    status = await tracker.getStatus(tenant.workspaceId, "starter");
    expect(status.reservedMicroRupees).toBe(0);
    expect(status.consumedMicroRupees).toBe(3_500_000);
    expect(status.availableMicroRupees).toBe(46_500_000);
  });

  it("releases reserved budget if job fails", async () => {
    const tenant = { workspaceId: "ws_fail_01", userId: "usr_1", planId: "starter" };
    const reservation = await tracker.reserve(tenant, 2_000_000);

    await tracker.release(reservation);

    const status = await tracker.getStatus(tenant.workspaceId, "starter");
    expect(status.reservedMicroRupees).toBe(0);
    expect(status.consumedMicroRupees).toBe(0);
    expect(status.availableMicroRupees).toBe(50_000_000);
  });

  it("throws AiBudgetExceededError when requested reservation exceeds available limit", async () => {
    const tenant = { workspaceId: "ws_limit_01", userId: "usr_1", planId: "starter" };
    // Starter has 50M limit. Request 60M.
    await expect(tracker.reserve(tenant, 60_000_000)).rejects.toThrow(AiBudgetExceededError);
  });

  it("prevents budget bypass across concurrent requests using atomic locking", async () => {
    const tenant = { workspaceId: "ws_concurrent_01", userId: "usr_1", planId: "starter" };
    // Starter has 50,000,000 micro-rupees.
    // Fire 6 concurrent requests each attempting to reserve 10,000,000 micro-rupees (Total: 60M).
    // Exactly 5 should succeed and 1 must be rejected!
    const results = await Promise.allSettled(
      Array.from({ length: 6 }).map(() => tracker.reserve(tenant, 10_000_000)),
    );

    const succeeded = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");

    expect(succeeded.length).toBe(5);
    expect(rejected.length).toBe(1);
  });
});
