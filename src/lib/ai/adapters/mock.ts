import type { AiJobResultMap, AiJobType, AiGatewayRequest, AiUsageMetadata } from "../types";
import { AI_MODELS } from "../types";
import type { AdapterExecutionResult, AiProviderAdapter } from "./interface";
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
