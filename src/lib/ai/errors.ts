import type { AiProviderId } from "./types";

export type AiErrorCategory =
  | "AUTHENTICATION"
  | "RATE_LIMIT"
  | "QUOTA_EXCEEDED"
  | "TIMEOUT"
  | "TRANSIENT"
  | "INVALID_REQUEST"
  | "CIRCUIT_OPEN"
  | "TENANT_RESTRICTED"
  | "BUDGET_EXCEEDED"
  | "UNKNOWN";

/**
 * Base normalized error for all AI Gateway operations.
 */
export class AiGatewayError extends Error {
  readonly category: AiErrorCategory;
  readonly provider?: AiProviderId;
  readonly model?: string;
  readonly statusCode?: number;
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;

  constructor(params: {
    message: string;
    category: AiErrorCategory;
    provider?: AiProviderId;
    model?: string;
    statusCode?: number;
    retryable?: boolean;
    details?: Record<string, unknown>;
    cause?: unknown;
  }) {
    super(params.message);
    this.name = "AiGatewayError";
    this.category = params.category;
    this.provider = params.provider;
    this.model = params.model;
    this.statusCode = params.statusCode;
    this.retryable = params.retryable ?? isCategoryRetryable(params.category);
    this.details = params.details;

    if (params.cause) {
      this.cause = params.cause;
    }
  }
}

export class AiAuthenticationError extends AiGatewayError {
  constructor(
    message = "AI Provider authentication failed",
    provider?: AiProviderId,
    cause?: unknown,
  ) {
    super({
      message,
      category: "AUTHENTICATION",
      provider,
      statusCode: 401,
      retryable: false,
      cause,
    });
    this.name = "AiAuthenticationError";
  }
}

export class AiRateLimitError extends AiGatewayError {
  readonly retryAfterMs?: number;

  constructor(
    message = "AI Provider rate limit reached",
    provider?: AiProviderId,
    retryAfterMs?: number,
    cause?: unknown,
  ) {
    super({
      message,
      category: "RATE_LIMIT",
      provider,
      statusCode: 429,
      retryable: true,
      details: retryAfterMs ? { retryAfterMs } : undefined,
      cause,
    });
    this.name = "AiRateLimitError";
    this.retryAfterMs = retryAfterMs;
  }
}

export class AiTimeoutError extends AiGatewayError {
  constructor(message = "AI request timed out", provider?: AiProviderId, cause?: unknown) {
    super({
      message,
      category: "TIMEOUT",
      provider,
      statusCode: 504,
      retryable: true,
      cause,
    });
    this.name = "AiTimeoutError";
  }
}

export class AiTransientError extends AiGatewayError {
  constructor(
    message = "AI service temporarily unavailable",
    provider?: AiProviderId,
    statusCode = 503,
    cause?: unknown,
  ) {
    super({
      message,
      category: "TRANSIENT",
      provider,
      statusCode,
      retryable: true,
      cause,
    });
    this.name = "AiTransientError";
  }
}

export class AiInvalidRequestError extends AiGatewayError {
  constructor(message: string, provider?: AiProviderId, details?: Record<string, unknown>) {
    super({
      message,
      category: "INVALID_REQUEST",
      provider,
      statusCode: 400,
      retryable: false,
      details,
    });
    this.name = "AiInvalidRequestError";
  }
}

export class AiCircuitBreakerError extends AiGatewayError {
  constructor(provider: AiProviderId, message?: string) {
    super({
      message:
        message ??
        `Circuit breaker is OPEN for provider '${provider}'. Immediate failover requested.`,
      category: "CIRCUIT_OPEN",
      provider,
      statusCode: 503,
      retryable: false, // Don't retry the same open circuit, router should switch or fail
    });
    this.name = "AiCircuitBreakerError";
  }
}

export class AiBudgetExceededError extends AiGatewayError {
  constructor(
    message = "Monthly AI token budget exceeded for this business workspace",
    details?: Record<string, unknown>,
  ) {
    super({
      message,
      category: "BUDGET_EXCEEDED",
      statusCode: 403,
      retryable: false,
      details,
    });
    this.name = "AiBudgetExceededError";
  }
}

export class AiTenantAuthorizationError extends AiGatewayError {
  constructor(
    message = "Tenant is not authorized to use this AI capability",
    details?: Record<string, unknown>,
  ) {
    super({
      message,
      category: "TENANT_RESTRICTED",
      statusCode: 403,
      retryable: false,
      details,
    });
    this.name = "AiTenantAuthorizationError";
  }
}

function isCategoryRetryable(category: AiErrorCategory): boolean {
  switch (category) {
    case "RATE_LIMIT":
    case "TIMEOUT":
    case "TRANSIENT":
      return true;
    case "AUTHENTICATION":
    case "QUOTA_EXCEEDED":
    case "INVALID_REQUEST":
    case "CIRCUIT_OPEN":
    case "TENANT_RESTRICTED":
    case "BUDGET_EXCEEDED":
    case "UNKNOWN":
    default:
      return false;
  }
}

/**
 * Sanitizes an error message or string so no API keys, auth headers, or raw tokens are exposed.
 */
export function sanitizeSecretText(text: string): string {
  if (!text) return "";
  return text
    .replace(/sk-ant-[a-zA-Z0-9_\-]{10,}/gi, "sk-ant-[REDACTED]")
    .replace(/AIzaSy[a-zA-Z0-9_\-]{25,}/gi, "AIzaSy[REDACTED]")
    .replace(/Bearer\s+[a-zA-Z0-9._\-]{15,}/gi, "Bearer [REDACTED]")
    .replace(/x-api-key:\s*[^\s,]+/gi, "x-api-key: [REDACTED]");
}

/**
 * Normalizes HTTP or Provider errors into an AiGatewayError.
 */
export function normalizeProviderError(params: {
  error: unknown;
  provider: AiProviderId;
  model?: string;
  defaultMessage?: string;
}): AiGatewayError {
  const { error, provider, model, defaultMessage } = params;

  if (error instanceof AiGatewayError) {
    return error;
  }

  const rawMessage = error instanceof Error ? error.message : String(error);
  const cleanMessage = sanitizeSecretText(
    rawMessage || defaultMessage || "Unknown AI provider error",
  );

  // Check for timeout
  if (
    cleanMessage.toLowerCase().includes("timeout") ||
    cleanMessage.toLowerCase().includes("timed out") ||
    (error instanceof DOMException && error.name === "TimeoutError") ||
    (error instanceof Error && error.name === "AbortError")
  ) {
    return new AiTimeoutError(cleanMessage, provider, error);
  }

  // Check for status code patterns if present
  const statusMatch = cleanMessage.match(/\b(400|401|403|404|429|500|502|503|504|529)\b/);
  const status = statusMatch ? parseInt(statusMatch[1], 10) : undefined;

  if (status === 401 || status === 403) {
    if (
      cleanMessage.toLowerCase().includes("quota") ||
      cleanMessage.toLowerCase().includes("exhausted")
    ) {
      return new AiGatewayError({
        message: cleanMessage,
        category: "QUOTA_EXCEEDED",
        provider,
        model,
        statusCode: status,
        retryable: false,
        cause: error,
      });
    }
    return new AiAuthenticationError(cleanMessage, provider, error);
  }

  if (status === 429) {
    return new AiRateLimitError(cleanMessage, provider, undefined, error);
  }

  if (status && status >= 500) {
    return new AiTransientError(cleanMessage, provider, status, error);
  }

  if (status === 400) {
    return new AiInvalidRequestError(cleanMessage, provider, { raw: cleanMessage });
  }

  // Default to transient if network failure
  if (
    cleanMessage.toLowerCase().includes("econnreset") ||
    cleanMessage.toLowerCase().includes("fetch failed") ||
    cleanMessage.toLowerCase().includes("network error")
  ) {
    return new AiTransientError(cleanMessage, provider, 503, error);
  }

  return new AiGatewayError({
    message: cleanMessage,
    category: "UNKNOWN",
    provider,
    model,
    statusCode: status,
    retryable: false,
    cause: error,
  });
}
