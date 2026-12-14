/**
 * Web-Standards Server-Sent Events (SSE) Parser for Cloudflare Workers & Node 24.
 * Consumes a Fetch Response ReadableStream<Uint8Array> and yields parsed JSON/text data lines.
 */

export interface ParsedSseFrame {
  event?: string;
  data: string;
}

export async function* parseSseStream(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncIterable<ParsedSseFrame> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let currentEvent: string | undefined;

  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  if (signal) {
    if (signal.aborted) {
      await reader.cancel().catch(() => {});
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
  }

  try {
    while (true) {
      if (signal?.aborted) {
        return;
      }

      const { value, done } = await reader.read();
      if (done) {
        break;
      }

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        if (line === "") {
          currentEvent = undefined;
          continue;
        }
        if (line.startsWith(":")) {
          // SSE heartbeat comment
          continue;
        }
        if (line.startsWith("event:")) {
          currentEvent = line.slice(6).trim();
          continue;
        }
        if (line.startsWith("data:")) {
          const data = line.slice(5).trim();
          if (data) {
            yield { event: currentEvent, data };
          }
        }
      }
    }

    // Flush trailing buffered data frame if stream closed without trailing newline
    const remaining = buffer.trim();
    if (remaining.startsWith("data:")) {
      const data = remaining.slice(5).trim();
      if (data) {
        yield { event: currentEvent, data };
      }
    }
  } finally {
    if (signal) {
      signal.removeEventListener("abort", onAbort);
    }
    try {
      reader.releaseLock();
    } catch {
      // Lock may already be released after cancel
    }
  }
}

/**
 * Composes a timeout AbortController with an optional external caller AbortSignal.
 * Returns both the composed signal and a cleanup callback to release listeners and timers.
 */
export function createTimeoutAbortController(
  timeoutMs: number,
  externalSignal?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void; wasTimeoutTriggered: () => boolean } {
  const controller = new AbortController();
  let timedOut = false;

  const timeoutHandle = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`AI request timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason);
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timeoutHandle);
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    wasTimeoutTriggered: () => timedOut,
    cleanup: () => {
      clearTimeout(timeoutHandle);
      if (externalSignal) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
    },
  };
}
