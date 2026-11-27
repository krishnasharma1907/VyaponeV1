import type { AiJobResultMap, AiJobType, AiGatewayRequest } from "../types";
import { AI_MODELS } from "../types";
import type { AdapterExecutionResult, AiProviderAdapter } from "./interface";
import { calculateCostMicroRupees } from "../accounting";
import { normalizeProviderError, AiAuthenticationError, AiInvalidRequestError } from "../errors";

export class GeminiProviderAdapter implements AiProviderAdapter {
  readonly provider = "gemini" as const;
  private apiKey?: string;

  constructor(apiKey?: string) {
    this.apiKey = apiKey || process.env.GEMINI_API_KEY || process.env.GOOGLE_AI_KEY;
  }

  isConfigured(): boolean {
    return Boolean(this.apiKey && this.apiKey.trim().length > 0);
  }

  async execute<TJob extends AiJobType>(
    request: AiGatewayRequest<TJob>,
    model: string = AI_MODELS.GEMINI_FLASH,
    timeoutMs = 15_000,
  ): Promise<AdapterExecutionResult<TJob>> {
    if (!this.isConfigured()) {
      throw new AiAuthenticationError(
        "Google Gemini API key is not configured in server environment",
        "gemini",
      );
    }

    const { contents, systemInstruction, generationConfig } = this.formatPayload(
      request.jobType,
      request.payload,
    );

    const controller = new AbortController();
    const timeoutHandle = setTimeout(() => controller.abort(), timeoutMs);

    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      model,
    )}:generateContent?key=${encodeURIComponent(this.apiKey!)}`;

    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify({
          contents,
          systemInstruction,
          generationConfig,
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`Gemini HTTP ${response.status}: ${errorText}`);
      }

      const json = await response.json();
      const rawContent = json.candidates?.[0]?.content?.parts?.[0]?.text ?? "";

      const promptTokens = json.usageMetadata?.promptTokenCount ?? 120;
      const completionTokens = json.usageMetadata?.candidatesTokenCount ?? 60;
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
        provider: "gemini",
        model,
        defaultMessage: "Google Gemini API execution failed",
      });
    } finally {
      clearTimeout(timeoutHandle);
    }
  }

  private formatPayload(
    jobType: AiJobType,
    payload: unknown,
  ): {
    contents: Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    systemInstruction?: { parts: Array<{ text: string }> };
    generationConfig: Record<string, unknown>;
  } {
    switch (jobType) {
      case "chat": {
        const p = payload as {
          messages: Array<{ role: string; content: string }>;
          systemPrompt?: string;
          maxTokens?: number;
          temperature?: number;
        };

        const contents = p.messages
          .filter((m) => m.role !== "system")
          .map((m) => ({
            role: m.role === "assistant" ? "model" : "user",
            parts: [{ text: m.content }],
          }));

        const systemText =
          p.systemPrompt ||
          p.messages.find((m) => m.role === "system")?.content ||
          "You are Vya, the digital assistant for VyapOne business owners.";

        return {
          contents,
          systemInstruction: { parts: [{ text: systemText }] },
          generationConfig: {
            temperature: p.temperature ?? 0.7,
            maxOutputTokens: p.maxTokens ?? 1024,
          },
        };
      }

      case "site_plan": {
        return {
          contents: [
            {
              role: "user",
              parts: [
                {
                  text: `Create a website proposal JSON for this business:\n${JSON.stringify(payload)}\nReturn strict JSON schema with keys: tagline, primaryColorRecommendation, secondaryColorRecommendation, pages, rationale.`,
                },
              ],
            },
          ],
          systemInstruction: {
            parts: [{ text: "You are an expert website architect. Output valid JSON only." }],
          },
          generationConfig: {
            temperature: 0.2,
            responseMimeType: "application/json",
          },
        };
      }

      case "copy": {
        return {
          contents: [
            {
              role: "user",
              parts: [
                {
                  text: `Write business copy for:\n${JSON.stringify(payload)}\nReturn JSON with keys: variants (array of strings), explanation.`,
                },
              ],
            },
          ],
          systemInstruction: {
            parts: [
              {
                text: "You are a master advertising copywriter for Indian local commerce. Output valid JSON only.",
              },
            ],
          },
          generationConfig: {
            temperature: 0.7,
            responseMimeType: "application/json",
          },
        };
      }

      case "classify": {
        return {
          contents: [
            {
              role: "user",
              parts: [
                {
                  text: `Classify the intent of this text:\n${JSON.stringify(payload)}\nReturn JSON with keys: assignedLabels, confidenceScores, reasoning.`,
                },
              ],
            },
          ],
          systemInstruction: {
            parts: [{ text: "You are a precise intent classifier. Output valid JSON only." }],
          },
          generationConfig: {
            temperature: 0.0,
            responseMimeType: "application/json",
          },
        };
      }

      case "summarize": {
        return {
          contents: [
            {
              role: "user",
              parts: [
                {
                  text: `Summarize the following text:\n${JSON.stringify(payload)}\nReturn JSON with keys: summary, bulletPoints, originalWordCount, summaryWordCount.`,
                },
              ],
            },
          ],
          systemInstruction: {
            parts: [{ text: "You are a concise business summarizer. Output valid JSON only." }],
          },
          generationConfig: {
            temperature: 0.3,
            responseMimeType: "application/json",
          },
        };
      }

      case "extract_from_image": {
        const p = payload as { imageBase64: string; mimeType: string; extractionType: string };
        return {
          contents: [
            {
              role: "user",
              parts: [
                {
                  inlineData: {
                    mimeType: p.mimeType,
                    data: p.imageBase64,
                  },
                },
                {
                  text: `Extract items and key details from this image (${p.extractionType}). Return JSON with keys: extractionType, items (name, priceMinor, category, description), keyValues, rawTranscript, confidence.`,
                },
              ],
            },
          ],
          systemInstruction: {
            parts: [
              {
                text: "You are an accurate OCR extraction model for Indian businesses. Output valid JSON only.",
              },
            ],
          },
          generationConfig: {
            temperature: 0.1,
            responseMimeType: "application/json",
          },
        };
      }

      case "translate": {
        const p = payload as { text: string; targetLanguage: string; sourceLanguage?: string };
        return {
          contents: [
            {
              role: "user",
              parts: [
                {
                  text: `Translate to ${p.targetLanguage}:\n${p.text}\nReturn JSON with keys: translatedText, detectedSourceLanguage, targetLanguage.`,
                },
              ],
            },
          ],
          systemInstruction: {
            parts: [{ text: "You are an Indian language translator. Output valid JSON only." }],
          },
          generationConfig: {
            temperature: 0.2,
            responseMimeType: "application/json",
          },
        };
      }

      default:
        throw new AiInvalidRequestError(`Unsupported job type for Gemini adapter: ${jobType}`);
    }
  }

  private parseResponse(jobType: AiJobType, rawContent: string): unknown {
    if (jobType === "chat") {
      return {
        reply: rawContent.trim(),
        finishReason: "stop",
      };
    }

    const cleaned = rawContent
      .replace(/^```json\s*/i, "")
      .replace(/^```\s*/i, "")
      .replace(/\s*```$/i, "")
      .trim();

    try {
      return JSON.parse(cleaned);
    } catch {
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
        `Failed to parse structured JSON response from Gemini for ${jobType}`,
      );
    }
  }
}
