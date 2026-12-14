import { TenantAccessError, sanitizeTenantError } from "@/lib/auth/tenant-access";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import { AiGatewayError, sanitizeSecretText } from "../errors";
import { ConversationOrchestrator } from "./orchestrator";
import { createSseStreamResponse } from "./sse";
import { ConversationPersistenceUnavailableError } from "./store";
import type { OrchestratorTurnRequestInput } from "./types";

function buildChatErrorResponse(error: unknown): Response {
  if (error instanceof TenantAccessError) {
    const mapped = sanitizeTenantError(error);
    return Response.json(
      {
        success: false,
        error: {
          code: mapped.code,
          message: mapped.error,
        },
      },
      { status: mapped.status },
    );
  }

  if (error instanceof ConversationPersistenceUnavailableError) {
    return Response.json(
      {
        success: false,
        error: {
          code: "PERSISTENCE_SCHEMA_REQUIRED",
          message: error.message,
        },
      },
      { status: 501 },
    );
  }

  if (error instanceof AiGatewayError) {
    const status = error.statusCode ?? 500;
    return Response.json(
      {
        success: false,
        error: {
          code: error.category,
          message: sanitizeSecretText(error.message),
          retryable: error.retryable,
        },
      },
      { status },
    );
  }

  return Response.json(
    {
      success: false,
      error: {
        code: "INTERNAL_SERVER_ERROR",
        message: "Unable to process Vya conversation request",
      },
    },
    { status: 500 },
  );
}

/**
 * Shared HTTP POST handler for `/api/vya/chat`.
 * Extracted from route.ts so Next.js App Router only exports valid route fields (`dynamic`, `POST`),
 * while enabling deterministic unit/integration testing via `orchestratorOverride`.
 */
export async function handleVyaChatPost(
  request: Request,
  orchestratorOverride?: ConversationOrchestrator,
): Promise<Response> {
  let body: OrchestratorTurnRequestInput;
  try {
    body = (await request.json()) as OrchestratorTurnRequestInput;
  } catch {
    return Response.json(
      {
        success: false,
        error: {
          code: "INVALID_JSON",
          message: "Request body must be valid JSON",
        },
      },
      { status: 400 },
    );
  }

  try {
    let orchestrator = orchestratorOverride;
    if (!orchestrator) {
      const supabase = await createServerSupabaseClient();
      orchestrator = new ConversationOrchestrator({ supabase });
    }

    const wantsStream = body.stream !== false;

    if (!wantsStream) {
      const result = await orchestrator.handleTurn(body, request.signal);
      return Response.json(
        {
          success: true,
          data: result,
        },
        {
          status: 200,
          headers: {
            "X-Request-Id": result.requestId,
            "X-Trace-Id": result.traceId,
          },
        },
      );
    }

    const { stream, abortController, requestId, traceId } = await orchestrator.handleTurnStream(
      body,
      request.signal,
    );

    return createSseStreamResponse({
      events: stream,
      abortController,
      requestId,
      traceId,
      requestSignal: request.signal,
    });
  } catch (error) {
    return buildChatErrorResponse(error);
  }
}
