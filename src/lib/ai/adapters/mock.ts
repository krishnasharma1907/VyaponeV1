import type { AiJobResultMap, AiJobType, AiGatewayRequest, AiUsageMetadata } from "../types";
import { AI_MODELS } from "../types";
import type {
  AdapterExecutionResult,
  AdapterStreamChunk,
  AdapterStreamOptions,
  AiProviderAdapter,
} from "./interface";
import { calculateCostMicroRupees } from "../accounting";
import {
  AiAuthenticationError,
  AiRateLimitError,
  AiTimeoutError,
  AiTransientError,
  AiInvalidRequestError,
} from "../errors";

export interface MockAdapterConfig {
  simulateLatencyMs?: number;
  failureMode?: "none" | "timeout" | "transient" | "rate_limit" | "auth" | "invalid_request";
  customUsage?: Partial<AiUsageMetadata>;
  alwaysConfigured?: boolean;
  streamChunks?: string[];
  chunkDelayMs?: number;
  failAfterChunkIndex?: number;
}

export class MockAiProviderAdapter implements AiProviderAdapter {
  readonly provider = "mock" as const;
  private config: MockAdapterConfig;

  constructor(config: MockAdapterConfig = {}) {
    this.config = {
      simulateLatencyMs: 0,
      failureMode: "none",
      alwaysConfigured: true,
      ...config,
    };
  }

  setConfig(config: Partial<MockAdapterConfig>): void {
    this.config = { ...this.config, ...config };
  }

  isConfigured(): boolean {
    return this.config.alwaysConfigured ?? true;
  }

  async execute<TJob extends AiJobType>(
    request: AiGatewayRequest<TJob>,
    model: string = AI_MODELS.MOCK,
    _timeoutMs?: number,
  ): Promise<AdapterExecutionResult<TJob>> {
    if (this.config.simulateLatencyMs && this.config.simulateLatencyMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.config.simulateLatencyMs));
    }

    // Handle simulated failures
    this.throwConfiguredFailure();

    const data = this.generateDeterministicResult(request.jobType, request.payload);

    const promptTokens = this.config.customUsage?.promptTokens ?? 120;
    const completionTokens = this.config.customUsage?.completionTokens ?? 80;
    const totalTokens = promptTokens + completionTokens;
    const costMicroRupees =
      this.config.customUsage?.costMicroRupees ??
      calculateCostMicroRupees(model, promptTokens, completionTokens);

    return {
      data: data as AiJobResultMap[TJob],
      usage: {
        promptTokens,
        completionTokens,
        totalTokens,
        costMicroRupees,
      },
    };
  }

  async *executeStream<TJob extends AiJobType>(
    request: AiGatewayRequest<TJob>,
    model: string = AI_MODELS.MOCK,
    options?: AdapterStreamOptions,
  ): AsyncIterable<AdapterStreamChunk> {
    if (options?.signal?.aborted) {
      throw new AiTimeoutError("Stream aborted before start", "mock");
    }

    if (this.config.simulateLatencyMs && this.config.simulateLatencyMs > 0) {
      await delayWithAbort(this.config.simulateLatencyMs, options?.signal);
    }

    // Pre-stream failure simulation
    if (this.config.failAfterChunkIndex === undefined) {
      this.throwConfiguredFailure();
    }

    const fullResult = this.generateDeterministicResult(request.jobType, request.payload);
    const defaultText =
      request.jobType === "chat"
        ? (fullResult as { reply: string }).reply
        : JSON.stringify(fullResult);

    const chunks =
      this.config.streamChunks && this.config.streamChunks.length > 0
        ? this.config.streamChunks
        : chunkString(defaultText, 18);

    const delayMs = this.config.chunkDelayMs ?? 0;

    for (let i = 0; i < chunks.length; i++) {
      if (options?.signal?.aborted) {
        yield {
          type: "complete",
          finishReason: "cancelled",
          usage: {
            promptTokens: this.config.customUsage?.promptTokens ?? 120,
            completionTokens: Math.max(1, i * 4),
            totalTokens: (this.config.customUsage?.promptTokens ?? 120) + Math.max(1, i * 4),
            costMicroRupees: calculateCostMicroRupees(
              model,
              this.config.customUsage?.promptTokens ?? 120,
              Math.max(1, i * 4),
            ),
          },
        };
        return;
      }

      if (delayMs > 0) {
        await delayWithAbort(delayMs, options?.signal);
      }

      yield { type: "delta", text: chunks[i] ?? "" };

      if (this.config.failAfterChunkIndex !== undefined && i === this.config.failAfterChunkIndex) {
        this.throwConfiguredFailure();
      }
    }

    const promptTokens = this.config.customUsage?.promptTokens ?? 120;
    const completionTokens = this.config.customUsage?.completionTokens ?? 80;
    const totalTokens = promptTokens + completionTokens;
    const costMicroRupees =
      this.config.customUsage?.costMicroRupees ??
      calculateCostMicroRupees(model, promptTokens, completionTokens);

    yield {
      type: "complete",
      finishReason: "stop",
      usage: {
        promptTokens,
        completionTokens,
        totalTokens,
        costMicroRupees,
      },
    };
  }

  private throwConfiguredFailure(): void {
    switch (this.config.failureMode) {
      case "timeout":
        throw new AiTimeoutError("Simulated mock timeout", "mock");
      case "transient":
        throw new AiTransientError("Simulated 503 transient error", "mock", 503);
      case "rate_limit":
        throw new AiRateLimitError("Simulated 429 rate limit", "mock", 1000);
      case "auth":
        throw new AiAuthenticationError("Simulated 401 invalid key", "mock");
      case "invalid_request":
        throw new AiInvalidRequestError("Simulated 400 invalid request", "mock");
      case "none":
      default:
        break;
    }
  }

  private generateDeterministicResult(jobType: AiJobType, payload: unknown): unknown {
    switch (jobType) {
      case "chat":
        return {
          reply:
            "Namaste! Main Vya hoon, aapka digital assistant. Main aapki kya madad kar sakta hoon?",
          finishReason: "stop",
        };

      case "site_plan": {
        const p = payload as { businessName?: string; city?: string };
        return {
          tagline: `Shandar vyapar, shandar pehchan - ${p.businessName || "Store"}`,
          primaryColorRecommendation: "#0F5132",
          secondaryColorRecommendation: "#D97706",
          pages: [
            {
              slug: "home",
              title: "Home",
              description: `Welcome to ${p.businessName || "Store"} in ${p.city || "India"}`,
              suggestedSections: ["hero", "offerings", "about", "contact"],
            },
            {
              slug: "products",
              title: "Catalogue",
              description: "Explore our latest catalogue and services",
              suggestedSections: ["product_grid", "pricing_table"],
            },
          ],
          rationale: "Tailored for high local discovery and WhatsApp enquiry conversion.",
        };
      }

      case "copy":
        return {
          variants: [
            "Shuddhata aur swad ka vishwas, har din aapke paas.",
            "Aapka bharosemand vyapar, behtareen gunvatta ke saath.",
          ],
          explanation: "Crafted for warm cultural resonance and clear customer trust.",
        };

      case "classify": {
        const p = payload as { candidateLabels?: string[] };
        const label = p.candidateLabels?.[0] || "general_inquiry";
        return {
          assignedLabels: [label],
          confidenceScores: { [label]: 0.94 },
          reasoning: "Matched highest intent keyword patterns.",
        };
      }

      case "summarize":
        return {
          summary: "Customer praised quick local delivery and authentic product freshness.",
          bulletPoints: [
            "Positive review regarding product taste and packing",
            "Express same-day delivery appreciated",
          ],
          originalWordCount: 120,
          summaryWordCount: 22,
        };

      case "extract_from_image":
        return {
          extractionType: "menu",
          items: [
            {
              name: "Special Kaju Katli",
              priceMinor: 95000, // ₹950.00
              category: "Sweets",
              description: "Pure cashew sweet",
            },
            {
              name: "Desi Ghee Gulab Jamun",
              priceMinor: 45000, // ₹450.00
              category: "Sweets",
              description: "Hot gulab jamun in pure ghee",
            },
          ],
          keyValues: {
            businessName: "Sharma Sweets",
            phone: "9876543210",
          },
          rawTranscript: "Special Kaju Katli 950/kg Desi Ghee Gulab Jamun 450/kg",
          confidence: 0.96,
        };

      case "translate": {
        const p = payload as { targetLanguage?: string; text?: string };
        const lang = p.targetLanguage || "hi";
        return {
          translatedText:
            lang === "hi" ? "नमस्ते! आपका स्वागत है।" : "Hello! Welcome to our store.",
          detectedSourceLanguage: "en",
          targetLanguage: lang,
        };
      }

      default:
        throw new Error(`Unsupported job type in mock adapter: ${jobType}`);
    }
  }
}

function chunkString(text: string, size: number): string[] {
  if (!text) return [];
  const parts: string[] = [];
  for (let i = 0; i < text.length; i += size) {
    parts.push(text.slice(i, i + size));
  }
  return parts;
}

function delayWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
