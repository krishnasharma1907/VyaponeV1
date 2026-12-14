import type { AiJobResultMap, AiJobType, AiGatewayRequest } from "../types";
import { AI_MODELS } from "../types";
import type {
  AdapterExecutionResult,
  AdapterStreamChunk,
  AdapterStreamOptions,
  AiProviderAdapter,
} from "./interface";
import { calculateCostMicroRupees } from "../accounting";
import {
  normalizeProviderError,
  AiAuthenticationError,
  AiInvalidRequestError,
  AiTimeoutError,
} from "../errors";
import { defaultPromptRegistry } from "../prompts";
import type { AssembledPrompt } from "../prompts/types";
import { createTimeoutAbortController, parseSseStream } from "./sse-parser";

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
      request.assembledPrompt,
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

  async *executeStream<TJob extends AiJobType>(
    request: AiGatewayRequest<TJob>,
    model: string = AI_MODELS.GEMINI_FLASH,
    options?: AdapterStreamOptions,
  ): AsyncIterable<AdapterStreamChunk> {
    if (!this.isConfigured() || !this.apiKey) {
      throw new AiAuthenticationError(
        "Google Gemini API key is not configured in server environment",
        "gemini",
      );
    }

    const timeoutMs = options?.timeoutMs ?? 15_000;
    const { contents, systemInstruction, generationConfig } = this.formatPayload(
      request.jobType,
      request.payload,
      request.assembledPrompt,
    );

    const { signal, cleanup, wasTimeoutTriggered } = createTimeoutAbortController(
      timeoutMs,
      options?.signal,
    );

    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      model,
    )}:streamGenerateContent?alt=sse&key=${encodeURIComponent(this.apiKey)}`;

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
        signal,
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`Gemini HTTP ${response.status}: ${errorText}`);
      }

      if (!response.body) {
        throw new Error("Gemini streaming response did not include a readable body");
      }

      let promptTokens = 100;
      let completionTokens = 0;

      for await (const frame of parseSseStream(response.body, signal)) {
        if (frame.data === "[DONE]") {
          break;
        }
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(frame.data) as Record<string, unknown>;
        } catch {
          continue;
        }

        const candidates = parsed.candidates as
          Array<{ content?: { parts?: Array<{ text?: string }> } }> | undefined;
        const deltaText = candidates?.[0]?.content?.parts?.[0]?.text;
        if (typeof deltaText === "string" && deltaText.length > 0) {
          yield { type: "delta", text: deltaText };
        }

        const usage = parsed.usageMetadata as
          { promptTokenCount?: number; candidatesTokenCount?: number } | undefined;
        if (typeof usage?.promptTokenCount === "number") {
          promptTokens = usage.promptTokenCount;
        }
        if (typeof usage?.candidatesTokenCount === "number") {
          completionTokens = usage.candidatesTokenCount;
        }
      }

      const finishReason = signal.aborted ? "cancelled" : "stop";
      yield {
        type: "complete",
        finishReason,
        usage: {
          promptTokens,
          completionTokens,
          totalTokens: promptTokens + completionTokens,
          costMicroRupees: calculateCostMicroRupees(model, promptTokens, completionTokens),
        },
      };
    } catch (err) {
      if (wasTimeoutTriggered()) {
        throw new AiTimeoutError(`Gemini stream timed out after ${timeoutMs}ms`, "gemini", err);
      }
      throw normalizeProviderError({
        error: err,
        provider: "gemini",
        model,
        defaultMessage: "Google Gemini streaming execution failed",
      });
    } finally {
      cleanup();
    }
  }

  private formatPayload(
    jobType: AiJobType,
    payload: unknown,
    assembledPrompt?: AssembledPrompt,
  ): {
    contents: Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    systemInstruction?: { parts: Array<{ text: string }> };
    generationConfig: Record<string, unknown>;
  } {
    const resolvedPrompt =
      assembledPrompt ??
      defaultPromptRegistry.assemblePrompt({
        jobType,
        payload: payload as never,
      });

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

        const supplementalSystem =
          p.systemPrompt || p.messages.find((m) => m.role === "system")?.content;
        const systemText = supplementalSystem
          ? `${resolvedPrompt.systemPrompt}\n\nSession Note: ${supplementalSystem}`
          : resolvedPrompt.systemPrompt;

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
          contents: [{ role: "user", parts: [{ text: resolvedPrompt.userPrompt }] }],
          systemInstruction: { parts: [{ text: resolvedPrompt.systemPrompt }] },
          generationConfig: {
            temperature: 0.2,
            responseMimeType: "application/json",
          },
        };
      }

      case "copy": {
        return {
          contents: [{ role: "user", parts: [{ text: resolvedPrompt.userPrompt }] }],
          systemInstruction: { parts: [{ text: resolvedPrompt.systemPrompt }] },
          generationConfig: {
            temperature: 0.7,
            responseMimeType: "application/json",
          },
        };
      }

      case "classify": {
        return {
          contents: [{ role: "user", parts: [{ text: resolvedPrompt.userPrompt }] }],
          systemInstruction: { parts: [{ text: resolvedPrompt.systemPrompt }] },
          generationConfig: {
            temperature: 0.0,
            responseMimeType: "application/json",
          },
        };
      }

      case "summarize": {
        return {
          contents: [{ role: "user", parts: [{ text: resolvedPrompt.userPrompt }] }],
          systemInstruction: { parts: [{ text: resolvedPrompt.systemPrompt }] },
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
                  text: resolvedPrompt.userPrompt,
                },
              ],
            },
          ],
          systemInstruction: { parts: [{ text: resolvedPrompt.systemPrompt }] },
          generationConfig: {
            temperature: 0.1,
            responseMimeType: "application/json",
          },
        };
      }

      case "translate": {
        return {
          contents: [{ role: "user", parts: [{ text: resolvedPrompt.userPrompt }] }],
          systemInstruction: { parts: [{ text: resolvedPrompt.systemPrompt }] },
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
