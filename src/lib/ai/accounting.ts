import { AiBudgetExceededError } from "./errors";
import type { AiTenantContext } from "./types";
import { AI_MODELS } from "./types";

/**
 * Rates in integer micro-rupees per single token.
 * 1 INR = 100 paise = 1,000,000 micro-rupees.
 *
 * Example:
 * Claude 3.5 Sonnet:
 *   Prompt: ₹250 per 1M tokens = 250 micro-rupees/token
 *   Completion: ₹1,250 per 1M tokens = 1250 micro-rupees/token
 * Gemini 1.5 Flash:
 *   Prompt: ₹30 per 1M tokens = 30 micro-rupees/token
 *   Completion: ₹120 per 1M tokens = 120 micro-rupees/token
 * Gemini 1.5 Flash-8B:
 *   Prompt: ₹10 per 1M tokens = 10 micro-rupees/token
 *   Completion: ₹40 per 1M tokens = 40 micro-rupees/token
 */
export interface ModelTokenPricing {
  promptMicroRupeesPerToken: number; // Integer
  completionMicroRupeesPerToken: number; // Integer
}

export const MODEL_PRICING_TABLE: Record<string, ModelTokenPricing> = {
  [AI_MODELS.CLAUDE_SONNET]: {
    promptMicroRupeesPerToken: 250,
    completionMicroRupeesPerToken: 1250,
  },
  [AI_MODELS.CLAUDE_HAIKU]: {
    promptMicroRupeesPerToken: 80,
    completionMicroRupeesPerToken: 400,
  },
  [AI_MODELS.GEMINI_FLASH]: {
    promptMicroRupeesPerToken: 30,
    completionMicroRupeesPerToken: 120,
  },
  [AI_MODELS.GEMINI_FLASH_LITE]: {
    promptMicroRupeesPerToken: 10,
    completionMicroRupeesPerToken: 40,
  },
  [AI_MODELS.GEMINI_2_FLASH]: {
    promptMicroRupeesPerToken: 30,
    completionMicroRupeesPerToken: 120,
  },
  [AI_MODELS.MOCK]: {
    promptMicroRupeesPerToken: 0,
    completionMicroRupeesPerToken: 0,
  },
};

/**
 * Calculates the total cost of an AI execution in integer micro-rupees.
 * Guaranteed zero floating-point arithmetic.
 */
export function calculateCostMicroRupees(
  model: string,
  promptTokens: number,
  completionTokens: number,
): number {
  const pricing = MODEL_PRICING_TABLE[model] ?? {
    promptMicroRupeesPerToken: 50,
    completionMicroRupeesPerToken: 200,
  };

  const pTokens = Math.max(0, Math.floor(promptTokens));
  const cTokens = Math.max(0, Math.floor(completionTokens));

  const promptCost = pTokens * pricing.promptMicroRupeesPerToken;
  const completionCost = cTokens * pricing.completionMicroRupeesPerToken;

  return promptCost + completionCost;
}

/**
 * Monthly plan AI budget caps in integer micro-rupees.
 * Starter: ₹50/mo = 50,000,000 micro-rupees
 * Growth / Pro: ₹250/mo = 250,000,000 micro-rupees
 * Agency: ₹1,000/mo = 1,000,000,000 micro-rupees
 * Scale: ₹5,000/mo = 5,000,000,000 micro-rupees
 */
export const PLAN_MONTHLY_BUDGETS_MICRO_RUPEES: Record<string, number> = {
  starter: 50_000_000,
  growth: 250_000_000,
  pro: 250_000_000,
  agency: 1_000_000_000,
  scale: 5_000_000_000,
};

export const DEFAULT_MONTHLY_BUDGET_MICRO_RUPEES = 50_000_000;

export interface BudgetStatus {
  workspaceId: string;
  totalBudgetMicroRupees: number;
  consumedMicroRupees: number;
  reservedMicroRupees: number;
  availableMicroRupees: number;
}

export interface AiBudgetReservation {
  reservationId: string;
  workspaceId: string;
  reservedMicroRupees: number;
  createdAt: number;
}

/**
 * Interface for AI Budget Enforcement.
 * Production implementations bind to an atomic database RPC (e.g. fn_reserve_ai_budget).
 */
export interface IAiBudgetTracker {
  getStatus(workspaceId: string, planId?: string): Promise<BudgetStatus>;
  reserve(tenant: AiTenantContext, estimatedCostMicroRupees: number): Promise<AiBudgetReservation>;
  settle(reservation: AiBudgetReservation, actualCostMicroRupees: number): Promise<void>;
  release(reservation: AiBudgetReservation): Promise<void>;
}

/**
 * In-memory thread-safe budget tracker with mutex locking.
 * Used for unit tests, development, and local execution.
 */
export class InMemoryAiBudgetTracker implements IAiBudgetTracker {
  private consumed = new Map<string, number>();
  private activeReservations = new Map<string, AiBudgetReservation>();
  private locks = new Map<string, Promise<void>>();

  private async acquireLock(workspaceId: string): Promise<() => void> {
    while (this.locks.has(workspaceId)) {
      await this.locks.get(workspaceId);
    }
    let releaseLock: () => void = () => {};
    const lockPromise = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    this.locks.set(workspaceId, lockPromise);

    return () => {
      this.locks.delete(workspaceId);
      releaseLock();
    };
  }

  async getStatus(workspaceId: string, planId = "starter"): Promise<BudgetStatus> {
    const totalBudget =
      PLAN_MONTHLY_BUDGETS_MICRO_RUPEES[planId] ?? DEFAULT_MONTHLY_BUDGET_MICRO_RUPEES;
    const consumed = this.consumed.get(workspaceId) ?? 0;

    let reserved = 0;
    for (const r of this.activeReservations.values()) {
      if (r.workspaceId === workspaceId) {
        reserved += r.reservedMicroRupees;
      }
    }

    const available = Math.max(0, totalBudget - consumed - reserved);

    return {
      workspaceId,
      totalBudgetMicroRupees: totalBudget,
      consumedMicroRupees: consumed,
      reservedMicroRupees: reserved,
      availableMicroRupees: available,
    };
  }

  async reserve(
    tenant: AiTenantContext,
    estimatedCostMicroRupees: number,
  ): Promise<AiBudgetReservation> {
    const unlock = await this.acquireLock(tenant.workspaceId);
    try {
      const status = await this.getStatus(tenant.workspaceId, tenant.planId);
      if (status.availableMicroRupees < estimatedCostMicroRupees) {
        throw new AiBudgetExceededError(
          `AI budget limit reached for workspace ${tenant.workspaceId}. Available: ${status.availableMicroRupees} micro-rupees, Requested: ${estimatedCostMicroRupees} micro-rupees.`,
          {
            workspaceId: tenant.workspaceId,
            availableMicroRupees: status.availableMicroRupees,
            requestedMicroRupees: estimatedCostMicroRupees,
          },
        );
      }

      const reservation: AiBudgetReservation = {
        reservationId: `res_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`,
        workspaceId: tenant.workspaceId,
        reservedMicroRupees: estimatedCostMicroRupees,
        createdAt: Date.now(),
      };

      this.activeReservations.set(reservation.reservationId, reservation);
      return reservation;
    } finally {
      unlock();
    }
  }

  async settle(reservation: AiBudgetReservation, actualCostMicroRupees: number): Promise<void> {
    const unlock = await this.acquireLock(reservation.workspaceId);
    try {
      this.activeReservations.delete(reservation.reservationId);
      const current = this.consumed.get(reservation.workspaceId) ?? 0;
      this.consumed.set(reservation.workspaceId, current + actualCostMicroRupees);
    } finally {
      unlock();
    }
  }

  async release(reservation: AiBudgetReservation): Promise<void> {
    const unlock = await this.acquireLock(reservation.workspaceId);
    try {
      this.activeReservations.delete(reservation.reservationId);
    } finally {
      unlock();
    }
  }

  reset(): void {
    this.consumed.clear();
    this.activeReservations.clear();
    this.locks.clear();
  }
}
