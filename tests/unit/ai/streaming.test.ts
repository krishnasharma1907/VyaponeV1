import { describe, it, expect, vi, beforeEach } from "vitest";
import { InMemoryAiBudgetTracker } from "@/lib/ai/accounting";
import { AnthropicProviderAdapter } from "@/lib/ai/adapters/anthropic";
import { GeminiProviderAdapter } from "@/lib/ai/adapters/gemini";
import { MockAiProviderAdapter } from "@/lib/ai/adapters/mock";
import { CircuitBreakerRegistry } from "@/lib/ai/circuit-breaker";
import { AiGatewayService } from "@/lib/ai/gateway";
import { createSseStreamResponse, formatSseEvent } from "@/lib/ai/orchestrator/sse";
import { ACTIVE_PERSONA_VERSION } from "@/lib/ai/prompts";
import { AiRouter } from "@/lib/ai/router";
import type { AiStreamEvent, AiTenantContext } from "@/lib/ai/types";

function createReadableSseBody(frames: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) {
        controller.enqueue(encoder.encode(frame));
      }
      controller.close();
    },
  });
}

describe("VO-052 — AI Gateway Streaming, Failover & Cancellation", () => {
  const tenant: AiTenantContext = {
    workspaceId: "ws_stream_01",
    businessId: "biz_stream_01",
    userId: "usr_stream_01",
    role: "owner",
    planId: "growth",
  };

  beforeEach(() => {
    CircuitBreakerRegistry.getInstance().resetAll();
    vi.restoreAllMocks();
  });

  it("streams incremental meta, text-delta, and done events with prompt traceability", async () => {
    const mockAdapter = new MockAiProviderAdapter({
      streamChunks: ["Namaste! ", "Main aapki ", "madad kar deta hoon."],
    });
    const router = new AiRouter([mockAdapter], {
      chat: {
        primaryProvider: "mock",
        primaryModel: "mock-model",
        fallbackProvider: "mock",
        fallbackModel: "mock-model",
        defaultTimeoutMs: 5000,
      },
    });
    const budgetTracker = new InMemoryAiBudgetTracker();
    const gateway = new AiGatewayService({ router, budgetTracker });

    const events: AiStreamEvent[] = [];
    for await (const ev of gateway.executeStream({
      jobType: "chat",
      tenant,
      requestId: "req_stream_01",
      traceId: "trc_stream_01",
      payload: {
        messages: [{ role: "user", content: "Aaj ki sale batao" }],
      },
    })) {
      events.push(ev);
    }

    expect(events[0]?.type).toBe("meta");
    if (events[0]?.type === "meta") {
      expect(events[0].promptVersion).toBe("vya.chat.v1");
      expect(events[0].personaVersion).toBe(ACTIVE_PERSONA_VERSION);
      expect(events[0].promptFingerprint).toMatch(/^fp_v1_/);
      expect(events[0].fallbackTriggered).toBe(false);
    }

    const deltas = events.filter((e) => e.type === "text-delta");
    expect(deltas).toHaveLength(3);

    const doneEvent = events[events.length - 1];
    expect(doneEvent?.type).toBe("done");
    if (doneEvent?.type === "done") {
      expect(doneEvent.reply).toBe("Namaste! Main aapki madad kar deta hoon.");
      expect(doneEvent.finishReason).toBe("stop");
      expect(doneEvent.usage.totalTokens).toBeGreaterThan(0);
    }

    // Reservation must be completely settled (0 active reserved remaining)
    const budget = await budgetTracker.getStatus(tenant.workspaceId, "growth");
    expect(budget.reservedMicroRupees).toBe(0);
  });

  it("fails over transparently to fallback provider when primary errors before first delta", async () => {
    const failingPrimary = new MockAiProviderAdapter({ failureMode: "transient" });
    const healthyFallback = new MockAiProviderAdapter({
      streamChunks: ["Fallback ", "reply ready!"],
    });
    Object.defineProperty(healthyFallback, "provider", { value: "gemini" });

    const router = new AiRouter([failingPrimary, healthyFallback], {
      chat: {
        primaryProvider: "mock",
        primaryModel: "mock-model",
        fallbackProvider: "gemini",
        fallbackModel: "gemini-1.5-flash",
        defaultTimeoutMs: 5000,
      },
    });
    const gateway = new AiGatewayService({
      router,
      budgetTracker: new InMemoryAiBudgetTracker(),
    });

    const events: AiStreamEvent[] = [];
    for await (const ev of gateway.executeStream({
      jobType: "chat",
      tenant,
      payload: { messages: [{ role: "user", content: "Hello" }] },
    })) {
      events.push(ev);
    }

    const deltas = events.filter((e) => e.type === "text-delta");
    expect(deltas).toHaveLength(2);

    const done = events.find((e) => e.type === "done");
    expect(done?.type).toBe("done");
    if (done?.type === "done") {
      expect(done.provider).toBe("gemini");
      expect(done.fallbackTriggered).toBe(true);
      expect(done.reply).toBe("Fallback reply ready!");
    }
  });

  it("emits normalized error with partialReply and releases budget if stream fails mid-response", async () => {
    const midFailAdapter = new MockAiProviderAdapter({
      streamChunks: ["First ", "Second ", "Third"],
      failureMode: "transient",
      failAfterChunkIndex: 0, // fails right after first chunk is emitted
    });
    const fallbackMock = new MockAiProviderAdapter({ streamChunks: ["Should not run"] });
    Object.defineProperty(fallbackMock, "provider", { value: "gemini" });

    const router = new AiRouter([midFailAdapter, fallbackMock], {
      chat: {
        primaryProvider: "mock",
        primaryModel: "mock-model",
        fallbackProvider: "gemini",
        fallbackModel: "gemini-1.5-flash",
        defaultTimeoutMs: 5000,
      },
    });
    const budgetTracker = new InMemoryAiBudgetTracker();
    const gateway = new AiGatewayService({ router, budgetTracker });

    const events: AiStreamEvent[] = [];
    for await (const ev of gateway.executeStream({
      jobType: "chat",
      tenant,
      payload: { messages: [{ role: "user", content: "Hi" }] },
    })) {
      events.push(ev);
    }

    const deltas = events.filter((e) => e.type === "text-delta");
    expect(deltas).toHaveLength(1);

    const errEvent = events.find((e) => e.type === "error");
    expect(errEvent?.type).toBe("error");
    if (errEvent?.type === "error") {
      expect(errEvent.category).toBe("TRANSIENT");
      expect(errEvent.partialReply).toBe("First ");
    }

    const budget = await budgetTracker.getStatus(tenant.workspaceId, "growth");
    expect(budget.reservedMicroRupees).toBe(0);
  });

  it("aborts upstream streaming cleanly on AbortSignal cancellation and frees budget reservation", async () => {
    const slowAdapter = new MockAiProviderAdapter({
      streamChunks: ["Part1 ", "Part2 ", "Part3 ", "Part4"],
      chunkDelayMs: 30,
    });
    const router = new AiRouter([slowAdapter], {
      chat: {
        primaryProvider: "mock",
        primaryModel: "mock-model",
        fallbackProvider: "mock",
        fallbackModel: "mock-model",
        defaultTimeoutMs: 5000,
      },
    });
    const budgetTracker = new InMemoryAiBudgetTracker();
    const gateway = new AiGatewayService({ router, budgetTracker });
    const abortController = new AbortController();

    const events: AiStreamEvent[] = [];
    for await (const ev of gateway.executeStream({
      jobType: "chat",
      tenant,
      payload: { messages: [{ role: "user", content: "Long reply" }] },
      options: { signal: abortController.signal },
    })) {
      events.push(ev);
      if (ev.type === "text-delta" && ev.index === 1) {
        abortController.abort();
      }
    }

    const deltas = events.filter((e) => e.type === "text-delta");
    expect(deltas.length).toBeLessThanOrEqual(2);

    const done = events.find((e) => e.type === "done");
    expect(done?.type).toBe("done");
    if (done?.type === "done") {
      expect(done.finishReason).toBe("cancelled");
    }

    const budget = await budgetTracker.getStatus(tenant.workspaceId, "growth");
    expect(budget.reservedMicroRupees).toBe(0);
  });

  it("parses real Anthropic SSE stream chunks and input/output token metadata", async () => {
    const adapter = new AnthropicProviderAdapter("sk-ant-test-key-stream");
    const sseFrames = [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":88}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Namaste "}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"VyapOne!"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":14}}\n\n',
      "event: message_stop\ndata: [DONE]\n\n",
    ];

    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      body: createReadableSseBody(sseFrames),
    });

    const receivedTexts: string[] = [];
    let finalUsage: { promptTokens: number; completionTokens: number } | undefined;

    for await (const chunk of adapter.executeStream({
      jobType: "chat",
      tenant,
      payload: { messages: [{ role: "user", content: "Hello" }] },
    })) {
      if (chunk.type === "delta") {
        receivedTexts.push(chunk.text);
      } else {
        finalUsage = chunk.usage;
      }
    }

    expect(receivedTexts.join("")).toBe("Namaste VyapOne!");
    expect(finalUsage?.promptTokens).toBe(88);
    expect(finalUsage?.completionTokens).toBe(14);
  });

  it("parses real Gemini SSE stream chunks and usageMetadata", async () => {
    const adapter = new GeminiProviderAdapter("AIzaSy-test-key-stream");
    const sseFrames = [
      'data: {"candidates":[{"content":{"parts":[{"text":"Ji haan, "}]}}]}\n\n',
      'data: {"candidates":[{"content":{"parts":[{"text":"order ready hai."}]}}],"usageMetadata":{"promptTokenCount":70,"candidatesTokenCount":12}}\n\n',
    ];

    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      body: createReadableSseBody(sseFrames),
    });

    const receivedTexts: string[] = [];
    let finalUsage: { promptTokens: number; completionTokens: number } | undefined;

    for await (const chunk of adapter.executeStream({
      jobType: "chat",
      tenant,
      payload: { messages: [{ role: "user", content: "Hello" }] },
    })) {
      if (chunk.type === "delta") {
        receivedTexts.push(chunk.text);
      } else {
        finalUsage = chunk.usage;
      }
    }

    expect(receivedTexts.join("")).toBe("Ji haan, order ready hai.");
    expect(finalUsage?.promptTokens).toBe(70);
    expect(finalUsage?.completionTokens).toBe(12);
  });

  it("encodes valid W3C SSE frames and aborts controller when consumer cancels ReadableStream", async () => {
    const abortController = new AbortController();
    async function* endlessGenerator(): AsyncIterable<AiStreamEvent> {
      yield {
        type: "meta",
        requestId: "req_sse_1",
        traceId: "trc_sse_1",
        provider: "mock",
        model: "mock-model",
        fallbackTriggered: false,
        piiRedacted: false,
        timestamp: new Date().toISOString(),
      };
      yield { type: "text-delta", delta: "First token", index: 0 };
      await new Promise((resolve) => setTimeout(resolve, 100));
      yield { type: "text-delta", delta: "Second token", index: 1 };
    }

    const sseResponse = createSseStreamResponse({
      events: endlessGenerator(),
      abortController,
      requestId: "req_sse_1",
      traceId: "trc_sse_1",
    });

    expect(sseResponse.status).toBe(200);
    expect(sseResponse.headers.get("Content-Type")).toContain("text/event-stream");
    expect(sseResponse.headers.get("X-Request-Id")).toBe("req_sse_1");

    const reader = sseResponse.body?.getReader();
    expect(reader).toBeDefined();
    if (!reader) return;

    const firstRead = await reader.read();
    const decodedFirst = new TextDecoder().decode(firstRead.value);
    expect(decodedFirst).toContain("event: meta");
    expect(decodedFirst).toContain('"requestId":"req_sse_1"');

    // Simulate client tab close / stream cancellation
    await reader.cancel();
    expect(abortController.signal.aborted).toBe(true);

    const formatted = formatSseEvent({ type: "text-delta", delta: "hi", index: 0 });
    expect(formatted).toBe(
      'event: text-delta\ndata: {"type":"text-delta","delta":"hi","index":0}\n\n',
    );
  });
});
