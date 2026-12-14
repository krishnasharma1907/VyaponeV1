import { z } from "zod";
import type { AssembledPrompt, PromptContextVariablesInput } from "./prompts/types";

/**
 * Standard supported AI job types across VyapOne platform.
 */
export const AI_JOB_TYPES = [
  "chat",
  "site_plan",
  "copy",
  "classify",
  "summarize",
  "extract_from_image",
  "translate",
] as const;

export type AiJobType = (typeof AI_JOB_TYPES)[number];

/**
 * Supported model provider identifiers.
 */
export const AI_PROVIDERS = ["anthropic", "gemini", "mock"] as const;
export type AiProviderId = (typeof AI_PROVIDERS)[number];

/**
 * Recognized model IDs.
 */
export const AI_MODELS = {
  CLAUDE_SONNET: "claude-3-5-sonnet-latest",
  CLAUDE_HAIKU: "claude-3-5-haiku-latest",
  GEMINI_FLASH: "gemini-1.5-flash",
  GEMINI_FLASH_LITE: "gemini-1.5-flash-8b",
  GEMINI_2_FLASH: "gemini-2.0-flash",
  MOCK: "mock-model",
} as const;

export type AiModelId = (typeof AI_MODELS)[keyof typeof AI_MODELS] | string;

/**
 * Job-specific Payload Schemas
 */

// 1. Chat Job
export const ChatMessageSchema = z.object({
  role: z.enum(["system", "user", "assistant"]),
  content: z.string().min(1, "Message content cannot be empty"),
  name: z.string().optional(),
});
export type ChatMessage = z.infer<typeof ChatMessageSchema>;

export const ChatJobPayloadSchema = z.object({
  messages: z.array(ChatMessageSchema).min(1, "At least one message is required"),
  systemPrompt: z.string().optional(),
  temperature: z.number().min(0).max(2).optional().default(0.7),
  maxTokens: z.number().int().positive().max(8192).optional().default(1024),
});
export type ChatJobPayload = z.input<typeof ChatJobPayloadSchema>;

export const ChatJobResultSchema = z.object({
  reply: z.string(),
  finishReason: z.enum(["stop", "length", "tool_calls", "unknown"]).default("stop"),
});
export type ChatJobResult = z.infer<typeof ChatJobResultSchema>;

// 2. Site Plan Job
export const SitePlanJobPayloadSchema = z.object({
  businessName: z.string().min(1),
  niche: z.string().min(1),
  city: z.string().min(1),
  targetAudience: z.string().optional(),
  keyOfferings: z.array(z.string()).min(1),
  tone: z.enum(["professional", "warm", "vibrant", "minimal", "traditional"]).default("warm"),
  preferredColors: z.array(z.string()).optional(),
  language: z.string().default("en"),
});
export type SitePlanJobPayload = z.input<typeof SitePlanJobPayloadSchema>;

export const SitePlanPageProposalSchema = z.object({
  slug: z.string(),
  title: z.string(),
  description: z.string(),
  suggestedSections: z.array(z.string()),
});

export const SitePlanJobResultSchema = z.object({
  tagline: z.string(),
  primaryColorRecommendation: z.string(),
  secondaryColorRecommendation: z.string(),
  pages: z.array(SitePlanPageProposalSchema),
  rationale: z.string(),
});
export type SitePlanJobResult = z.infer<typeof SitePlanJobResultSchema>;

// 3. Copy Job
export const CopyJobPayloadSchema = z.object({
  purpose: z.enum([
    "hero_headline",
    "about_section",
    "product_description",
    "cta_button",
    "faq_item",
  ]),
  context: z.string().min(1),
  tone: z.enum(["persuasive", "informative", "festive", "urgent", "friendly"]).default("friendly"),
  keywords: z.array(z.string()).optional().default([]),
  maxWords: z.number().int().positive().max(500).optional().default(100),
  variantCount: z.number().int().min(1).max(5).optional().default(1),
});
export type CopyJobPayload = z.input<typeof CopyJobPayloadSchema>;

export const CopyJobResultSchema = z.object({
  variants: z.array(z.string()).min(1),
  explanation: z.string().optional(),
});
export type CopyJobResult = z.infer<typeof CopyJobResultSchema>;

// 4. Classify Job
export const ClassifyJobPayloadSchema = z.object({
  text: z.string().min(1),
  candidateLabels: z.array(z.string().min(1)).min(2, "At least two candidate labels required"),
  multiLabel: z.boolean().optional().default(false),
});
export type ClassifyJobPayload = z.input<typeof ClassifyJobPayloadSchema>;

export const ClassifyJobResultSchema = z.object({
  assignedLabels: z.array(z.string()).min(1),
  confidenceScores: z.record(z.string(), z.number().min(0).max(1)),
  reasoning: z.string().optional(),
});
export type ClassifyJobResult = z.infer<typeof ClassifyJobResultSchema>;

// 5. Summarize Job
export const SummarizeJobPayloadSchema = z.object({
  text: z.string().min(1),
  format: z.enum(["bullets", "paragraph", "key_takeaways"]).default("paragraph"),
  maxLengthWords: z.number().int().positive().max(1000).optional().default(150),
});
export type SummarizeJobPayload = z.input<typeof SummarizeJobPayloadSchema>;

export const SummarizeJobResultSchema = z.object({
  summary: z.string(),
  bulletPoints: z.array(z.string()).optional(),
  originalWordCount: z.number().int().nonnegative(),
  summaryWordCount: z.number().int().nonnegative(),
});
export type SummarizeJobResult = z.infer<typeof SummarizeJobResultSchema>;

// 6. Extract from Image Job
export const ExtractFromImageJobPayloadSchema = z.object({
  imageBase64: z.string().min(1, "Base64 image content is required"),
  mimeType: z.enum(["image/jpeg", "image/png", "image/webp", "image/heic"]),
  extractionType: z.enum(["menu", "price_list", "visiting_card", "bill_receipt", "general_text"]),
  targetFields: z.array(z.string()).optional(),
});
export type ExtractFromImageJobPayload = z.input<typeof ExtractFromImageJobPayloadSchema>;

export const ExtractedItemSchema = z.object({
  name: z.string(),
  priceMinor: z.number().int().nonnegative().optional(), // In paise / integer minor units
  category: z.string().optional(),
  description: z.string().optional(),
  rawText: z.string().optional(),
});

export const ExtractFromImageJobResultSchema = z.object({
  extractionType: z.string(),
  items: z.array(ExtractedItemSchema).default([]),
  keyValues: z.record(z.string(), z.string()).default({}),
  rawTranscript: z.string(),
  confidence: z.number().min(0).max(1).default(0.9),
});
export type ExtractFromImageJobResult = z.infer<typeof ExtractFromImageJobResultSchema>;

// 7. Translate Job
export const TranslateJobPayloadSchema = z.object({
  text: z.string().min(1),
  sourceLanguage: z.string().optional().default("auto"),
  targetLanguage: z.string().min(2), // e.g. "hi", "en", "mr", "gu", "ta", "te", "bn", "kn", "pa"
  formality: z.enum(["formal", "informal"]).optional().default("formal"),
});
export type TranslateJobPayload = z.input<typeof TranslateJobPayloadSchema>;

export const TranslateJobResultSchema = z.object({
  translatedText: z.string(),
  detectedSourceLanguage: z.string(),
  targetLanguage: z.string(),
});
export type TranslateJobResult = z.infer<typeof TranslateJobResultSchema>;

/**
 * Union types for payloads and results
 */
export type AiJobPayloadMap = {
  chat: ChatJobPayload;
  site_plan: SitePlanJobPayload;
  copy: CopyJobPayload;
  classify: ClassifyJobPayload;
  summarize: SummarizeJobPayload;
  extract_from_image: ExtractFromImageJobPayload;
  translate: TranslateJobPayload;
};

export type AiJobResultMap = {
  chat: ChatJobResult;
  site_plan: SitePlanJobResult;
  copy: CopyJobResult;
  classify: ClassifyJobResult;
  summarize: SummarizeJobResult;
  extract_from_image: ExtractFromImageJobResult;
  translate: TranslateJobResult;
};

/**
 * Tenant and authorization context for the gateway call
 */
export interface AiTenantContext {
  workspaceId: string;
  businessId?: string;
  userId: string;
  role?: string;
  planId?: string;
}

/**
 * Gateway request options
 */
export interface AiGatewayOptions {
  timeoutMs?: number;
  maxRetries?: number;
  forceProvider?: AiProviderId;
  forceModel?: string;
  bypassCache?: boolean;
  redactPii?: boolean;
  promptVersion?: string;
  personaVersion?: string;
  promptContext?: PromptContextVariablesInput;
  signal?: AbortSignal;
}

/**
 * Unified gateway request contract
 */
export interface AiGatewayRequest<TJob extends AiJobType = AiJobType> {
  jobType: TJob;
  payload: AiJobPayloadMap[TJob];
  tenant: AiTenantContext;
  options?: AiGatewayOptions;
  requestId?: string;
  traceId?: string;
  assembledPrompt?: AssembledPrompt;
}

/**
 * Normalized token and cost usage
 */
export interface AiUsageMetadata {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  costMicroRupees: number; // Integer micro-rupees (1 INR = 1,000,000 micro-rupees)
}

/**
 * Unified gateway response contract
 */
export interface AiGatewayResponse<TJob extends AiJobType = AiJobType> {
  success: true;
  jobType: TJob;
  data: AiJobResultMap[TJob];
  provider: AiProviderId;
  model: string;
  usage: AiUsageMetadata;
  latencyMs: number;
  fallbackTriggered: boolean;
  attempts: number;
  requestId: string;
  traceId: string;
  piiRedacted: boolean;
  promptVersion?: string;
  personaVersion?: string;
  promptFingerprint?: string;
}

export type AiFinishReason = "stop" | "length" | "tool_calls" | "cancelled" | "unknown";

/**
 * Normalized Gateway Streaming Events (Web Standards / SSE / Cloudflare Workers compatible)
 */
export type AiStreamEvent =
  | {
      type: "meta";
      requestId: string;
      traceId: string;
      provider: AiProviderId;
      model: string;
      promptVersion?: string;
      personaVersion?: string;
      promptFingerprint?: string;
      fallbackTriggered: boolean;
      piiRedacted: boolean;
      timestamp: string;
    }
  | {
      type: "text-delta";
      delta: string;
      index: number;
    }
  | {
      type: "done";
      reply: string;
      finishReason: AiFinishReason;
      usage: AiUsageMetadata;
      latencyMs: number;
      provider: AiProviderId;
      model: string;
      fallbackTriggered: boolean;
      attempts: number;
      requestId: string;
      traceId: string;
      promptVersion?: string;
      personaVersion?: string;
      promptFingerprint?: string;
    }
  | {
      type: "error";
      code: string;
      category: string;
      message: string;
      retryable: boolean;
      requestId: string;
      traceId: string;
      partialReply?: string;
    };
