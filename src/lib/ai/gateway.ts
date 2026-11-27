import {
  type AiJobType,
  type AiGatewayRequest,
  type AiGatewayResponse,
  ChatJobPayloadSchema,
  SitePlanJobPayloadSchema,
  CopyJobPayloadSchema,
  ClassifyJobPayloadSchema,
  SummarizeJobPayloadSchema,
  ExtractFromImageJobPayloadSchema,
  TranslateJobPayloadSchema,
} from "./types";
import { deepRedactPii, validateImageExtractionInput } from "./privacy";
import { AiInvalidRequestError, AiTenantAuthorizationError, sanitizeSecretText } from "./errors";
import { AiRouter } from "./router";
import { type IAiBudgetTracker, InMemoryAiBudgetTracker } from "./accounting";
import { MockAiProviderAdapter } from "./adapters/mock";
import { AnthropicProviderAdapter } from "./adapters/anthropic";
import { GeminiProviderAdapter } from "./adapters/gemini";

export interface AiGatewayConfig {
  router?: AiRouter;
  budgetTracker?: IAiBudgetTracker;
  anthropicApiKey?: string;
  geminiApiKey?: string;
}

export class AiGatewayService {
  private router: AiRouter;
  private budgetTracker: IAiBudgetTracker;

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
  }

  getRouter(): AiRouter {
    return this.router;
  }

  getBudgetTracker(): IAiBudgetTracker {
    return this.budgetTracker;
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

    // 4. Budget Estimation and Reservation
    const estimatedCostMicroRupees = this.estimateJobCostMicroRupees(request.jobType);
    const reservation = await this.budgetTracker.reserve(request.tenant, estimatedCostMicroRupees);

    try {
      // 5. Execute via Intelligent Router
      const outcome = await this.router.routeAndExecute(
        {
          ...request,
          payload: sanitizedPayload,
          requestId,
          traceId,
        },
        request.options,
      );

      // 6. Settle Budget with Exact Cost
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
