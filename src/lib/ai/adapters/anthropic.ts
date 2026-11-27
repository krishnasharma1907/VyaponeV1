import type { AiJobResultMap, AiJobType, AiGatewayRequest } from "../types";
import { AI_MODELS } from "../types";
import type { AdapterExecutionResult, AiProviderAdapter } from "./interface";
import { calculateCostMicroRupees } from "../accounting";
import { normalizeProviderError, AiAuthenticationError, AiInvalidRequestError } from "../errors";

export class AnthropicProviderAdapter implements AiProviderAdapter {
  readonly provider = "anthropic" as const;
  private apiKey?: string;

  constructor(apiKey?: string) {
    this.apiKey = apiKey || process.env.ANTHROPIC_API_KEY;
  }

  isConfigured(): boolean {
    return Boolean(this.apiKey && this.apiKey.trim().length > 0);
  }

  async execute<TJob extends AiJobType>(
    request: AiGatewayRequest<TJob>,
    model: string = AI_MODELS.CLAUDE_SONNET,
    timeoutMs = 15_000,
  ): Promise<AdapterExecutionResult<TJob>> {
    if (!this.isConfigured()) {
      throw new AiAuthenticationError(
        "Anthropic API key is not configured in server environment",
        "anthropic",
      );
    }

    const { messages, systemPrompt, maxTokens, temperature } = this.formatPayload(
      request.jobType,
      request.payload,
    );

    const controller = new AbortController();
    const timeoutHandle = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "x-api-key": this.apiKey!,
          "anthropic-version": "2023-06-01",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model,
          messages,
          system: systemPrompt,
          max_tokens: maxTokens,
          temperature,
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`Anthropic HTTP ${response.status}: ${errorText}`);
      }

      const json = await response.json();
      const rawContent = json.content?.[0]?.text ?? "";

      const promptTokens = json.usage?.input_tokens ?? 100;
      const completionTokens = json.usage?.output_tokens ?? 50;
      const totalTokens = promptTokens + completionTokens;
      const costMicroRupees = calculateCostMicroRupees(model, promptTokens, completionTokens);

      const parsedData = this.parseResponse(request.jobType, rawContent);

      return {
        data: parsedData as AiJobResultMap[TJob],
        usage: {
          promptTokens,
          completionTokens,
          totalTokens,
          costMicroRupees,
        },
        rawResponse: json,
      };
    } catch (err) {
      throw normalizeProviderError({
        error: err,
        provider: "anthropic",
        model,
        defaultMessage: "Anthropic API execution failed",
      });
    } finally {
      clearTimeout(timeoutHandle);
    }
  }

  private formatPayload(
    jobType: AiJobType,
    payload: unknown,
  ): {
    messages: Array<{ role: string; content: string }>;
    systemPrompt?: string;
    maxTokens: number;
    temperature: number;
  } {
    switch (jobType) {
      case "chat": {
        const p = payload as {
          messages: Array<{ role: string; content: string }>;
          systemPrompt?: string;
          maxTokens?: number;
          temperature?: number;
        };
        return {
          messages: p.messages.filter((m) => m.role !== "system"),
          systemPrompt:
            p.systemPrompt ||
            p.messages.find((m) => m.role === "system")?.content ||
            "You are Vya, the helpful AI assistant for Indian business owners on VyapOne.",
          maxTokens: p.maxTokens ?? 1024,
          temperature: p.temperature ?? 0.7,
        };
      }

      case "site_plan": {
        return {
          messages: [
            {
              role: "user",
              content: `Generate a structured website proposal JSON for this business:\n${JSON.stringify(payload)}\nReturn ONLY valid JSON with keys: tagline, primaryColorRecommendation, secondaryColorRecommendation, pages (array with slug, title, description, suggestedSections), and rationale.`,
            },
          ],
          systemPrompt:
            "You are an expert website architect for Indian SMBs. Output strict JSON without markdown backticks.",
          maxTokens: 2048,
          temperature: 0.2,
        };
      }

      case "copy": {
        return {
          messages: [
            {
              role: "user",
              content: `Generate high-converting business copy for:\n${JSON.stringify(payload)}\nReturn ONLY JSON with keys: variants (array of strings), and explanation.`,
            },
          ],
          systemPrompt:
            "You are a master Indian advertising copywriter. Output strict JSON without markdown code fences.",
          maxTokens: 1024,
          temperature: 0.7,
        };
      }

      case "classify": {
        return {
          messages: [
            {
              role: "user",
              content: `Classify the following text into candidate labels:\n${JSON.stringify(payload)}\nReturn ONLY JSON with keys: assignedLabels (array of strings), confidenceScores (record label->0..1), and reasoning.`,
            },
          ],
          systemPrompt: "You are an accurate intent classifier. Output strict JSON.",
          maxTokens: 512,
          temperature: 0.0,
        };
      }

      case "summarize": {
        return {
          messages: [
            {
              role: "user",
              content: `Summarize the following text:\n${JSON.stringify(payload)}\nReturn ONLY JSON with keys: summary, bulletPoints (array), originalWordCount, summaryWordCount.`,
            },
          ],
          systemPrompt: "You are a concise business summarizer. Output strict JSON.",
          maxTokens: 1024,
          temperature: 0.3,
        };
      }

      case "extract_from_image": {
        // Claude Messages API image content block
        const p = payload as { imageBase64: string; mimeType: string; extractionType: string };
        return {
          messages: [
            {
              role: "user",
              content: `Extract structured items from this image (${p.extractionType}). Return JSON with keys: extractionType, items (array with name, priceMinor, category, description), keyValues, rawTranscript, confidence.`,
            },
          ],
          systemPrompt: "You are a precise document extraction model. Output strict JSON.",
          maxTokens: 2048,
          temperature: 0.1,
        };
      }

      case "translate": {
        const p = payload as { text: string; targetLanguage: string; sourceLanguage?: string };
        return {
          messages: [
            {
              role: "user",
              content: `Translate to ${p.targetLanguage}:\n${p.text}\nReturn ONLY JSON with keys: translatedText, detectedSourceLanguage, targetLanguage.`,
            },
          ],
          systemPrompt: "You are an Indic language translator. Output strict JSON.",
          maxTokens: 1024,
          temperature: 0.2,
        };
      }

      default:
        throw new AiInvalidRequestError(`Unsupported job type for Anthropic adapter: ${jobType}`);
    }
  }

  private parseResponse(jobType: AiJobType, rawContent: string): unknown {
    if (jobType === "chat") {
      return {
        reply: rawContent.trim(),
        finishReason: "stop",
      };
    }

    // For structured JSON jobs, strip any markdown backticks if present
    const cleaned = rawContent
      .replace(/^```json\s*/i, "")
      .replace(/^```\s*/i, "")
      .replace(/\s*```$/i, "")
      .trim();

    try {
      return JSON.parse(cleaned);
    } catch {
      // Fallback for non-JSON or partial response
      if (jobType === "copy") {
        return { variants: [rawContent.trim()], explanation: "Direct response text" };
      }
      if (jobType === "summarize") {
        return {
          summary: rawContent.trim(),
          bulletPoints: [],
          originalWordCount: 0,
          summaryWordCount: rawContent.split(/\s+/).length,
        };
      }
      if (jobType === "translate") {
        return {
          translatedText: rawContent.trim(),
          detectedSourceLanguage: "auto",
          targetLanguage: "hi",
        };
      }
      throw new AiInvalidRequestError(
        `Failed to parse structured JSON response from Anthropic for ${jobType}`,
      );
    }
  }
}
