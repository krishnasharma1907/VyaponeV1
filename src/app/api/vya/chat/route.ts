/**
 * VyapOne — Vya Conversation Streaming & Turn Route Handler [VO-052]
 *
 * Exposes authenticated, tenant-isolated Server-Sent Events (SSE) and JSON
 * conversation execution backed by ConversationOrchestrator & AiGatewayService.
 * Conforms to PRD FINAL §6.12, §6.18, §6.19, §15.2, and §17.
 */

import { handleVyaChatPost } from "@/lib/ai/orchestrator/http-handler";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  return await handleVyaChatPost(request);
}
