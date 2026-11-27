import { describe, it, expect } from "vitest";
import { AiGatewayService } from "@/lib/ai/gateway";
import { MockAiProviderAdapter } from "@/lib/ai/adapters/mock";
import { AiRouter } from "@/lib/ai/router";
import { InMemoryAiBudgetTracker } from "@/lib/ai/accounting";
import { AiInvalidRequestError } from "@/lib/ai/errors";
import type { AiTenantContext } from "@/lib/ai/types";

describe("AI Gateway - All 7 Job Types & Payload Validation", () => {
  const tenant: AiTenantContext = {
    workspaceId: "ws_test_01",
    businessId: "biz_test_01",
    userId: "usr_test_01",
    role: "owner",
    planId: "growth",
  };

  function createTestGateway(): AiGatewayService {
    const mockAdapter = new MockAiProviderAdapter();
    const router = new AiRouter([mockAdapter], {
      chat: {
        primaryProvider: "mock",
        primaryModel: "mock-model",
        fallbackProvider: "mock",
        fallbackModel: "mock-model",
        defaultTimeoutMs: 5000,
      },
      site_plan: {
        primaryProvider: "mock",
        primaryModel: "mock-model",
        fallbackProvider: "mock",
        fallbackModel: "mock-model",
        defaultTimeoutMs: 5000,
      },
      copy: {
        primaryProvider: "mock",
        primaryModel: "mock-model",
        fallbackProvider: "mock",
        fallbackModel: "mock-model",
        defaultTimeoutMs: 5000,
      },
      classify: {
        primaryProvider: "mock",
        primaryModel: "mock-model",
        fallbackProvider: "mock",
        fallbackModel: "mock-model",
        defaultTimeoutMs: 5000,
      },
      summarize: {
        primaryProvider: "mock",
        primaryModel: "mock-model",
        fallbackProvider: "mock",
        fallbackModel: "mock-model",
        defaultTimeoutMs: 5000,
      },
      extract_from_image: {
        primaryProvider: "mock",
        primaryModel: "mock-model",
        fallbackProvider: "mock",
        fallbackModel: "mock-model",
        defaultTimeoutMs: 5000,
      },
      translate: {
        primaryProvider: "mock",
        primaryModel: "mock-model",
        fallbackProvider: "mock",
        fallbackModel: "mock-model",
        defaultTimeoutMs: 5000,
      },
    });
    const budgetTracker = new InMemoryAiBudgetTracker();
    return new AiGatewayService({ router, budgetTracker });
  }

  it("1. chat: executes successfully with valid conversation history", async () => {
    const gateway = createTestGateway();
    const response = await gateway.execute({
      jobType: "chat",
      tenant,
      payload: {
        messages: [
          { role: "system", content: "You are Vya, the assistant." },
          { role: "user", content: "Meri dukan ke liye ek achhi tagline suggest karo." },
        ],
        temperature: 0.7,
      },
    });

    expect(response.success).toBe(true);
    expect(response.jobType).toBe("chat");
    expect(response.data.reply).toBeDefined();
    expect(response.data.finishReason).toBe("stop");
    expect(response.usage.totalTokens).toBeGreaterThan(0);
    expect(response.requestId).toMatch(/^req_/);
  });

  it("2. site_plan: generates structured proposal with pages and color recommendation", async () => {
    const gateway = createTestGateway();
    const response = await gateway.execute({
      jobType: "site_plan",
      tenant,
      payload: {
        businessName: "Sharma Sweets & Snacks",
        niche: "sweets_confectionery",
        city: "Jaipur",
        keyOfferings: ["Desi Ghee Sweets", "Namkeen", "Festival Gift Boxes"],
        tone: "warm",
      },
    });

    expect(response.success).toBe(true);
    expect(response.jobType).toBe("site_plan");
    expect(response.data.tagline).toBeDefined();
    expect(response.data.primaryColorRecommendation).toBe("#0F5132");
    expect(response.data.pages.length).toBeGreaterThanOrEqual(1);
  });

  it("3. copy: produces copy variants matching requested purpose and tone", async () => {
    const gateway = createTestGateway();
    const response = await gateway.execute({
      jobType: "copy",
      tenant,
      payload: {
        purpose: "hero_headline",
        context: "Diwali special discount on traditional sweets boxes",
        tone: "festive",
        variantCount: 2,
      },
    });

    expect(response.success).toBe(true);
    expect(response.jobType).toBe("copy");
    expect(response.data.variants.length).toBeGreaterThanOrEqual(1);
  });

  it("4. classify: accurately assigns intent labels with confidence scores", async () => {
    const gateway = createTestGateway();
    const response = await gateway.execute({
      jobType: "classify",
      tenant,
      payload: {
        text: "Kaju katli ka rate kya hai aur home delivery kab tak hogi?",
        candidateLabels: ["price_inquiry", "delivery_inquiry", "complaint", "order_placement"],
      },
    });

    expect(response.success).toBe(true);
    expect(response.jobType).toBe("classify");
    expect(response.data.assignedLabels.length).toBeGreaterThan(0);
    expect(response.data.confidenceScores).toBeDefined();
  });

  it("5. summarize: summarizes customer feedback into concise paragraphs and bullets", async () => {
    const gateway = createTestGateway();
    const response = await gateway.execute({
      jobType: "summarize",
      tenant,
      payload: {
        text: "The delivery arrived within 30 minutes, packaging was very secure and sweets were absolutely fresh. Highly recommend their Kaju Katli!",
        format: "paragraph",
        maxLengthWords: 50,
      },
    });

    expect(response.success).toBe(true);
    expect(response.jobType).toBe("summarize");
    expect(response.data.summary).toBeDefined();
    expect(response.data.originalWordCount).toBeGreaterThan(0);
  });

  it("6. extract_from_image: extracts structured items and pricing from image base64", async () => {
    const gateway = createTestGateway();
    // Valid 1x1 png base64
    const validPngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

    const response = await gateway.execute({
      jobType: "extract_from_image",
      tenant,
      payload: {
        imageBase64: validPngBase64,
        mimeType: "image/png",
        extractionType: "menu",
      },
    });

    expect(response.success).toBe(true);
    expect(response.jobType).toBe("extract_from_image");
    expect(response.data.items.length).toBeGreaterThan(0);
    expect(response.data.items[0].priceMinor).toBe(95000); // Integer minor units (₹950.00)
  });

  it("7. translate: translates text into target Indian language", async () => {
    const gateway = createTestGateway();
    const response = await gateway.execute({
      jobType: "translate",
      tenant,
      payload: {
        text: "Welcome to our store",
        targetLanguage: "hi",
      },
    });

    expect(response.success).toBe(true);
    expect(response.jobType).toBe("translate");
    expect(response.data.translatedText).toBeDefined();
    expect(response.data.targetLanguage).toBe("hi");
  });

  it("fails when payload schema is invalid (e.g. empty messages array)", async () => {
    const gateway = createTestGateway();
    await expect(
      gateway.execute({
        jobType: "chat",
        tenant,
        payload: { messages: [] },
      }),
    ).rejects.toThrow(AiInvalidRequestError);
  });

  it("fails when image extraction has unsupported MIME type", async () => {
    const gateway = createTestGateway();
    await expect(
      gateway.execute({
        jobType: "extract_from_image",
        tenant,
        payload: {
          imageBase64: "dGVzdA==",
          mimeType: "application/pdf" as unknown as "image/png",
          extractionType: "menu",
        },
      }),
    ).rejects.toThrow(AiInvalidRequestError);
  });
});
