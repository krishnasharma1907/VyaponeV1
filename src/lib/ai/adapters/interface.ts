import type {
  AiJobResultMap,
  AiJobType,
  AiProviderId,
  AiGatewayRequest,
  AiUsageMetadata,
} from "../types";

export interface AdapterExecutionResult<TJob extends AiJobType = AiJobType> {
  data: AiJobResultMap[TJob];
  usage: AiUsageMetadata;
  rawResponse?: unknown;
}

export interface AiProviderAdapter {
  readonly provider: AiProviderId;

  /**
   * Checks whether the provider has required credentials or configuration.
   */
  isConfigured(): boolean;

  /**
   * Executes a job through the provider and returns normalized data and usage.
   */
  execute<TJob extends AiJobType>(
    request: AiGatewayRequest<TJob>,
    model: string,
    timeoutMs?: number,
  ): Promise<AdapterExecutionResult<TJob>>;
}
