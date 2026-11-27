import { describe, it, expect, vi, beforeEach } from "vitest";
import { AnthropicProviderAdapter } from "@/lib/ai/adapters/anthropic";
import { GeminiProviderAdapter } from "@/lib/ai/adapters/gemini";
import { MockAiProviderAdapter } from "@/lib/ai/adapters/mock";
import {
  AiAuthenticationError,
  AiRateLimitError,
  AiTransientError,
  AiTimeoutError,
} from "@/lib/ai/errors";
import type { AiGatewayRequest } from "@/lib/ai/types";

describe("AI Gateway - Provider Adapters Normalization & Error Handling", () => {
  const tenant = { workspaceId: "ws_adapt_01", userId: "usr_1" };

  const chatRequest: AiGatewayRequest<"chat"> = {
    jobType: "chat",
    tenant,
    payload: {
      messages: [{ role: "user", content: "Suggest a banner text" }],
    },
  };

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  describe("AnthropicProviderAdapter", () => {
    it("reports not configured when API key is missing", () => {
      const adapter = new AnthropicProviderAdapter("");
      expect(adapter.isConfigured()).toBe(false);
    });

    it("throws AiAuthenticationError when executing while unconfigured", async () => {
      const adapter = new AnthropicProviderAdapter("");
      await expect(adapter.execute(chatRequest)).rejects.toThrow(AiAuthenticationError);
    });

    it("normalizes HTTP 429 to AiRateLimitError", async () => {
      const adapter = new AnthropicProviderAdapter("sk-ant-test-key-12345");

      global.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 429,
        text: () => Promise.resolve("rate limit exceeded"),
      });

      await expect(adapter.execute(chatRequest)).rejects.toThrow(AiRateLimitError);
    });

    it("normalizes HTTP 529 / 500 to AiTransientError", async () => {
      const adapter = new AnthropicProviderAdapter("sk-ant-test-key-12345");

      global.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 529,
        text: () => Promise.resolve("Overloaded"),
      });

      await expect(adapter.execute(chatRequest)).rejects.toThrow(AiTransientError);
    });

    it("normalizes timeout to AiTimeoutError", async () => {
      const adapter = new AnthropicProviderAdapter("sk-ant-test-key-12345");

      global.fetch = vi.fn().mockImplementation(() => {
        const error = new Error("The operation was aborted");
        error.name = "AbortError";
        return Promise.reject(error);
      });

      await expect(adapter.execute(chatRequest, undefined, 10)).rejects.toThrow(AiTimeoutError);
    });

    it("normalizes successful chat response and extracts usage tokens", async () => {
      const adapter = new AnthropicProviderAdapter("sk-ant-test-key-12345");

      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            id: "msg_123",
            content: [{ type: "text", text: "Namaste! Special Diwali discount on all sweets." }],
            usage: { input_tokens: 150, output_tokens: 60 },
          }),
      });

      const result = await adapter.execute(chatRequest);

      expect(result.data.reply).toContain("Namaste!");
      expect(result.usage.promptTokens).toBe(150);
      expect(result.usage.completionTokens).toBe(60);
      expect(result.usage.costMicroRupees).toBeGreaterThan(0);
    });

    it("executes all structured job types and cleans markdown fences", async () => {
      const adapter = new AnthropicProviderAdapter("sk-ant-test-key-12345");

      // 1. site_plan
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            content: [
              {
                type: "text",
                text: '```json\n{"tagline":"Best Sweets","primaryColorRecommendation":"#0F5132","secondaryColorRecommendation":"#D97706","pages":[],"rationale":"Test"}\n```',
              },
            ],
            usage: { input_tokens: 100, output_tokens: 50 },
          }),
      });

      const sitePlanRes = await adapter.execute({
        jobType: "site_plan",
        tenant,
        payload: { businessName: "Test", niche: "sweets", city: "Delhi", keyOfferings: ["kaju"] },
      });
      expect(sitePlanRes.data.tagline).toBe("Best Sweets");

      // 2. copy
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            content: [{ type: "text", text: '{"variants":["Sample Copy"],"explanation":"Clean"}' }],
            usage: { input_tokens: 80, output_tokens: 40 },
          }),
      });

      const copyRes = await adapter.execute({
        jobType: "copy",
        tenant,
        payload: { purpose: "hero_headline", context: "Test" },
      });
      expect(copyRes.data.variants[0]).toBe("Sample Copy");

      // 3. classify
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            content: [
              { type: "text", text: '{"assignedLabels":["lead"],"confidenceScores":{"lead":0.9}}' },
            ],
            usage: { input_tokens: 50, output_tokens: 20 },
          }),
      });

      const classRes = await adapter.execute({
        jobType: "classify",
        tenant,
        payload: { text: "Price please", candidateLabels: ["lead", "spam"] },
      });
      expect(classRes.data.assignedLabels).toContain("lead");

      // 4. summarize
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            content: [
              {
                type: "text",
                text: '{"summary":"Good food","bulletPoints":["Tasty"],"originalWordCount":10,"summaryWordCount":2}',
              },
            ],
            usage: { input_tokens: 60, output_tokens: 25 },
          }),
      });

      const sumRes = await adapter.execute({
        jobType: "summarize",
        tenant,
        payload: { text: "Very tasty food" },
      });
      expect(sumRes.data.summary).toBe("Good food");

      // 5. extract_from_image
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            content: [
              {
                type: "text",
                text: '{"extractionType":"menu","items":[],"keyValues":{},"rawTranscript":"text","confidence":0.9}',
              },
            ],
            usage: { input_tokens: 150, output_tokens: 50 },
          }),
      });

      const extRes = await adapter.execute({
        jobType: "extract_from_image",
        tenant,
        payload: { imageBase64: "dGVzdA==", mimeType: "image/png", extractionType: "menu" },
      });
      expect(extRes.data.rawTranscript).toBe("text");

      // 6. translate
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            content: [
              {
                type: "text",
                text: '{"translatedText":"नमस्ते","detectedSourceLanguage":"en","targetLanguage":"hi"}',
              },
            ],
            usage: { input_tokens: 50, output_tokens: 20 },
          }),
      });

      const transRes = await adapter.execute({
        jobType: "translate",
        tenant,
        payload: { text: "Hello", targetLanguage: "hi" },
      });
      expect(transRes.data.translatedText).toBe("नमस्ते");
    });
  });

  describe("GeminiProviderAdapter", () => {
    it("reports not configured when API key is missing", () => {
      const adapter = new GeminiProviderAdapter("");
      expect(adapter.isConfigured()).toBe(false);
    });

    it("normalizes HTTP 403 quota exhaustion or auth failure", async () => {
      const adapter = new GeminiProviderAdapter("AIzaSy-fake-key-12345");

      global.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 403,
        text: () => Promise.resolve("quota exhausted"),
      });

      await expect(adapter.execute(chatRequest)).rejects.toThrow();
    });

    it("normalizes HTTP 503 transient failure to AiTransientError", async () => {
      const adapter = new GeminiProviderAdapter("AIzaSy-fake-key-12345");

      global.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 503,
        text: () => Promise.resolve("Service Unavailable"),
      });

      await expect(adapter.execute(chatRequest)).rejects.toThrow(AiTransientError);
    });

    it("executes all structured job types and extracts usage", async () => {
      const adapter = new GeminiProviderAdapter("AIzaSy-fake-key-12345");

      // 1. site_plan
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: '{"tagline":"Gemini Site","primaryColorRecommendation":"#0F5132","secondaryColorRecommendation":"#D97706","pages":[],"rationale":"Test"}',
                    },
                  ],
                },
              },
            ],
            usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50 },
          }),
      });

      const spRes = await adapter.execute({
        jobType: "site_plan",
        tenant,
        payload: { businessName: "Test", niche: "sweets", city: "Delhi", keyOfferings: ["kaju"] },
      });
      expect(spRes.data.tagline).toBe("Gemini Site");

      // 2. copy
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            candidates: [
              { content: { parts: [{ text: '{"variants":["Gemini Copy"],"explanation":"Ok"}' }] } },
            ],
            usageMetadata: { promptTokenCount: 80, candidatesTokenCount: 30 },
          }),
      });

      const copyRes = await adapter.execute({
        jobType: "copy",
        tenant,
        payload: { purpose: "hero_headline", context: "Test" },
      });
      expect(copyRes.data.variants[0]).toBe("Gemini Copy");

      // 3. classify
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            candidates: [
              {
                content: {
                  parts: [{ text: '{"assignedLabels":["lead"],"confidenceScores":{"lead":0.95}}' }],
                },
              },
            ],
            usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 20 },
          }),
      });

      const classRes = await adapter.execute({
        jobType: "classify",
        tenant,
        payload: { text: "Price check", candidateLabels: ["lead", "spam"] },
      });
      expect(classRes.data.assignedLabels).toContain("lead");

      // 4. summarize
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: '{"summary":"Short","bulletPoints":[],"originalWordCount":10,"summaryWordCount":1}',
                    },
                  ],
                },
              },
            ],
            usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 20 },
          }),
      });

      const sumRes = await adapter.execute({
        jobType: "summarize",
        tenant,
        payload: { text: "Long text" },
      });
      expect(sumRes.data.summary).toBe("Short");

      // 5. extract_from_image with multimodal payload
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: '{"extractionType":"menu","items":[],"keyValues":{},"rawTranscript":"Gemini OCR","confidence":0.92}',
                    },
                  ],
                },
              },
            ],
            usageMetadata: { promptTokenCount: 150, candidatesTokenCount: 60 },
          }),
      });

      const extRes = await adapter.execute({
        jobType: "extract_from_image",
        tenant,
        payload: { imageBase64: "dGVzdA==", mimeType: "image/png", extractionType: "menu" },
      });
      expect(extRes.data.rawTranscript).toBe("Gemini OCR");

      // 6. translate
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: '{"translatedText":"नमस्कार","detectedSourceLanguage":"en","targetLanguage":"hi"}',
                    },
                  ],
                },
              },
            ],
            usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 15 },
          }),
      });

      const transRes = await adapter.execute({
        jobType: "translate",
        tenant,
        payload: { text: "Hello", targetLanguage: "hi" },
      });
      expect(transRes.data.translatedText).toBe("नमस्कार");
    });
  });

  describe("MockAiProviderAdapter", () => {
    it("allows updating simulation config at runtime", async () => {
      const adapter = new MockAiProviderAdapter();
      adapter.setConfig({ failureMode: "timeout" });

      await expect(adapter.execute(chatRequest)).rejects.toThrow(AiTimeoutError);

      adapter.setConfig({ failureMode: "none" });
      const result = await adapter.execute(chatRequest);
      expect(result.data.reply).toBeDefined();
    });
  });
});
