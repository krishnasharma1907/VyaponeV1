import { z } from "zod";
import {
  AddressFormSchema,
  PromptChannelSchema,
  SupportedLanguageSchema,
  type AssembledPrompt,
  type PromptChannel,
  type SupportedLanguage,
} from "../prompts/types";
import type { AiFinishReason, AiProviderId, AiUsageMetadata, ChatMessage } from "../types";
import {
  MAX_TOOL_ROUNDS_PER_TURN,
  OrchestratorToolCallRequestSchema,
  type ToolInvocationResult,
} from "../tools/types";

export const MAX_RECENT_TURNS = 20;
export const MAX_CONTEXT_CHAR_BUDGET = 12_000;

export const ClientTurnSchema = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.string().trim().min(1, "Turn content cannot be empty").max(4000),
  createdAt: z.string().optional(),
});
export type ClientTurn = z.infer<typeof ClientTurnSchema>;

export const ScreenContextSchema = z.object({
  route: z.string().trim().min(1).max(160),
  section: z.string().trim().max(80).optional(),
  entityId: z.string().trim().max(80).optional(),
});
export type ScreenContext = z.infer<typeof ScreenContextSchema>;

/**
 * Validated request contract for Vya conversation turns.
 * Security: Never accepts caller userId, role, or workspaceId from client payload;
 * those are resolved strictly server-side from session & database authorization.
 */
export const OrchestratorTurnRequestSchema = z
  .object({
    businessId: z.string().uuid("Valid businessId UUID is required"),
    conversationId: z.string().uuid("Valid conversationId UUID required").optional(),
    locationId: z.string().uuid("Valid locationId UUID required").optional(),
    channel: PromptChannelSchema.default("app"),
    language: SupportedLanguageSchema.optional(),
    addressForm: AddressFormSchema.optional(),
    userMessage: z
      .string()
      .trim()
      .min(1, "Message cannot be empty")
      .max(4000, "Message exceeds 4000 character limit"),
    recentTurns: z.array(ClientTurnSchema).max(MAX_RECENT_TURNS).optional(),
    conversationSummary: z.string().trim().max(2000).optional(),
    screenContext: ScreenContextSchema.optional(),
    persistConversation: z.boolean().optional().default(false),
    stream: z.boolean().optional().default(true),
    promptVersion: z.string().trim().max(64).optional(),
    personaVersion: z.string().trim().max(64).optional(),
    timeoutMs: z.number().int().min(1000).max(60_000).optional(),
    toolCalls: z.array(OrchestratorToolCallRequestSchema).max(MAX_TOOL_ROUNDS_PER_TURN).optional(),
    requestId: z.string().trim().max(80).optional(),
    traceId: z.string().trim().max(80).optional(),
  })
  .strict();

export type OrchestratorTurnRequestInput = z.input<typeof OrchestratorTurnRequestSchema>;
export type OrchestratorTurnRequest = z.infer<typeof OrchestratorTurnRequestSchema>;

export type EffectiveOrchestratorRole =
  "owner" | "reseller" | "manager" | "staff" | "cashier" | "customer";

/**
 * Server-authorized actor and tenant context resolved prior to context assembly.
 */
export interface AuthorizedConversationActor {
  readonly userId: string;
  readonly workspaceId: string;
  readonly businessId: string;
  readonly businessName: string;
  readonly niche: string;
  readonly city: string;
  readonly preferredLanguage?: SupportedLanguage;
  readonly addressForm?: "aap" | "tum";
  readonly effectiveRole: EffectiveOrchestratorRole;
  readonly planId?: string;
  readonly locationId?: string | null;
}

export interface IConversationAuthorizer {
  authorize(params: {
    businessId: string;
    locationId?: string;
  }): Promise<AuthorizedConversationActor>;
}

export interface ConversationRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly businessId: string;
  readonly userId: string;
  readonly channel: PromptChannel;
  readonly language: SupportedLanguage;
  readonly summary: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ConversationTurnRecord {
  readonly id: string;
  readonly conversationId: string;
  readonly businessId: string;
  readonly role: "user" | "assistant";
  readonly content: string;
  readonly createdAt: string;
  readonly metadata?: Record<string, unknown>;
}

export interface AssembledConversationContext {
  readonly actor: AuthorizedConversationActor;
  readonly messages: ChatMessage[];
  readonly assembledPrompt: AssembledPrompt;
  readonly historyTurnCount: number;
  readonly truncatedTurnCount: number;
}

export interface OrchestratorExecutionResult {
  readonly conversationId?: string;
  readonly reply: string;
  readonly finishReason: AiFinishReason;
  readonly provider: AiProviderId;
  readonly model: string;
  readonly usage: AiUsageMetadata;
  readonly latencyMs: number;
  readonly promptVersion?: string;
  readonly personaVersion?: string;
  readonly promptFingerprint?: string;
  readonly fallbackTriggered: boolean;
  readonly attempts: number;
  readonly piiRedacted: boolean;
  readonly requestId: string;
  readonly traceId: string;
  readonly persisted: boolean;
  readonly cancelled: boolean;
  readonly toolResults?: readonly ToolInvocationResult[];
}
