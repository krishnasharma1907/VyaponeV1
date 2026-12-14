import { AiRateLimitError } from "../errors";

export interface ConversationRateLimitOptions {
  userRequestsPerMinute?: number;
  businessRequestsPerMinute?: number;
  windowMs?: number;
}

export interface IConversationRateLimiter {
  checkAndRecord(params: { userId: string; businessId: string }): Promise<void>;
}

/**
 * In-memory sliding-window rate limiter enforcing PRD FINAL §6.18 & §17.1
 * per-user and per-business request limits.
 * Note: Distributed cross-edge enforcement uses Redis/KV in production worker deployments.
 */
export class InMemoryConversationRateLimiter implements IConversationRateLimiter {
  private readonly userLimit: number;
  private readonly businessLimit: number;
  private readonly windowMs: number;
  private readonly timestamps = new Map<string, number[]>();

  constructor(options: ConversationRateLimitOptions = {}) {
    this.userLimit = options.userRequestsPerMinute ?? 20;
    this.businessLimit = options.businessRequestsPerMinute ?? 60;
    this.windowMs = options.windowMs ?? 60_000;
  }

  async checkAndRecord(params: { userId: string; businessId: string }): Promise<void> {
    const now = Date.now();
    this.assertUnderLimit(`user:${params.userId}`, this.userLimit, now);
    this.assertUnderLimit(`biz:${params.businessId}`, this.businessLimit, now);

    this.record(`user:${params.userId}`, now);
    this.record(`biz:${params.businessId}`, now);
  }

  private assertUnderLimit(key: string, limit: number, now: number): void {
    const windowStart = now - this.windowMs;
    const recent = (this.timestamps.get(key) ?? []).filter((ts) => ts > windowStart);
    this.timestamps.set(key, recent);

    if (recent.length >= limit) {
      const oldestInWindow = recent[0] ?? now;
      const retryAfterMs = Math.max(100, oldestInWindow + this.windowMs - now);
      throw new AiRateLimitError(
        "Too many Vya messages in a short period. Please wait a moment before sending another request.",
        undefined,
        retryAfterMs,
      );
    }
  }

  private record(key: string, now: number): void {
    const existing = this.timestamps.get(key) ?? [];
    existing.push(now);
    this.timestamps.set(key, existing);
  }

  reset(): void {
    this.timestamps.clear();
  }
}
