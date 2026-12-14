import { sanitizeSecretText } from "../errors";
import type { AiStreamEvent } from "../types";

/**
 * Formats a normalized AiStreamEvent into a standard W3C Server-Sent Events frame.
 */
export function formatSseEvent(event: AiStreamEvent): string {
  const payload = JSON.stringify(event);
  return `event: ${event.type}\ndata: ${payload}\n\n`;
}

/**
 * Creates a Web-Standards ReadableStream<Uint8Array> SSE HTTP Response compatible
 * with Next.js App Router, Node 24, and Cloudflare Workers edge runtimes.
 *
 * Guarantees cleanup:
 * - Client stream cancellation invokes `abortController.abort()` immediately.
 * - Request AbortSignal propagates directly into `abortController`.
 */
export function createSseStreamResponse(params: {
  events: AsyncIterable<AiStreamEvent>;
  abortController: AbortController;
  requestId: string;
  traceId: string;
  requestSignal?: AbortSignal;
}): Response {
  const { events, abortController, requestId, traceId, requestSignal } = params;
  const encoder = new TextEncoder();
  const iterator = events[Symbol.asyncIterator]();
  let closed = false;

  const onRequestAbort = () => {
    closed = true;
    abortController.abort(requestSignal?.reason);
    if (iterator.return) {
      void iterator.return().catch(() => {});
    }
  };

  if (requestSignal) {
    if (requestSignal.aborted) {
      onRequestAbort();
    } else {
      requestSignal.addEventListener("abort", onRequestAbort, { once: true });
    }
  }

  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (closed) {
        controller.close();
        return;
      }

      try {
        const next = await iterator.next();
        if (next.done) {
          closed = true;
          if (requestSignal) {
            requestSignal.removeEventListener("abort", onRequestAbort);
          }
          controller.close();
          return;
        }

        const frame = formatSseEvent(next.value);
        controller.enqueue(encoder.encode(frame));
      } catch (err) {
        closed = true;
        if (requestSignal) {
          requestSignal.removeEventListener("abort", onRequestAbort);
        }
        const safeMsg = sanitizeSecretText(err instanceof Error ? err.message : "Stream error");
        const errorEvent: AiStreamEvent = {
          type: "error",
          code: "STREAM_ERROR",
          category: "TRANSIENT",
          message: safeMsg,
          retryable: false,
          requestId,
          traceId,
        };
        controller.enqueue(encoder.encode(formatSseEvent(errorEvent)));
        controller.close();
      }
    },

    async cancel() {
      closed = true;
      if (requestSignal) {
        requestSignal.removeEventListener("abort", onRequestAbort);
      }
      abortController.abort(new Error("Client closed SSE stream"));
      if (iterator.return) {
        await iterator.return().catch(() => {});
      }
    },
  });

  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      "X-Request-Id": requestId,
      "X-Trace-Id": traceId,
    },
  });
}
