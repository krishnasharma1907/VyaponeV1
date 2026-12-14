import { z } from "zod";
import type { AiJobType } from "../types";

/**
 * Versioned Vya Persona Identifiers
 */
export const VYA_PERSONA_VERSIONS = ["vya.persona.v1"] as const;
export type PersonaVersion = (typeof VYA_PERSONA_VERSIONS)[number];
export const ACTIVE_PERSONA_VERSION: PersonaVersion = "vya.persona.v1";

/**
 * Versioned Prompt Template Identifiers per job type
 */
export const ACTIVE_PROMPT_VERSIONS: Record<AiJobType, string> = {
  chat: "vya.chat.v1",
  site_plan: "vya.site_plan.v1",
  copy: "vya.copy.v1",
  classify: "vya.classify.v1",
  summarize: "vya.summarize.v1",
  extract_from_image: "vya.extract_from_image.v1",
  translate: "vya.translate.v1",
} as const;

export const ALL_PROMPT_VERSIONS = [
  "vya.chat.v1",
  "vya.site_plan.v1",
  "vya.copy.v1",
  "vya.classify.v1",
  "vya.summarize.v1",
  "vya.extract_from_image.v1",
  "vya.translate.v1",
] as const;

export type PromptVersion = (typeof ALL_PROMPT_VERSIONS)[number];

/**
 * Prompt Fragment Identifiers
 */
export const PROMPT_FRAGMENT_IDS = [
  "identity",
  "voice_tone_hi_en",
  "channel_whatsapp_format",
  "channel_app_format",
  "zero_hallucination_rules",
  "write_confirmation_rule",
  "no_code_generation",
  "untrusted_data_fence",
  "privacy_secret_guard",
] as const;

export type PromptFragmentId = (typeof PROMPT_FRAGMENT_IDS)[number];

export const PromptChannelSchema = z.enum(["app", "whatsapp_owner", "whatsapp_customer", "voice"]);
export type PromptChannel = z.infer<typeof PromptChannelSchema>;

export const AddressFormSchema = z.enum(["aap", "tum"]);
export type AddressForm = z.infer<typeof AddressFormSchema>;

export const SupportedLanguageSchema = z.enum([
  "en",
  "hi",
  "hinglish",
  "mr",
  "ta",
  "te",
  "bn",
  "gu",
  "kn",
  "ml",
  "pa",
]);
export type SupportedLanguage = z.infer<typeof SupportedLanguageSchema>;

/**
 * Untrusted input tag names used to fence third-party data
 */
export const UntrustedTagSchema = z.enum([
  "customer_message",
  "document",
  "review",
  "external_content",
]);
export type UntrustedTag = z.infer<typeof UntrustedTagSchema>;

/**
 * Validated runtime context variables injected into Vya prompts.
 * Conforms to PRD FINAL §6.9 & §6.10.
 */
export const PromptContextVariablesSchema = z.object({
  userRole: z
    .enum(["owner", "reseller", "manager", "staff", "cashier", "customer"])
    .default("owner"),
  businessName: z.string().trim().min(1).max(160).default("VyapOne Merchant"),
  niche: z.string().trim().min(1).max(80).default("local_commerce"),
  city: z.string().trim().min(1).max(80).default("India"),
  addressForm: AddressFormSchema.default("aap"),
  channel: PromptChannelSchema.default("app"),
  preferredLanguage: SupportedLanguageSchema.default("en"),
  businessProfileSummary: z.string().max(2000).optional(),
  conversationSummary: z.string().max(2000).optional(),
  localDateTime: z.string().max(64).optional(),
  timezone: z.string().max(64).default("Asia/Kolkata"),
});

export type PromptContextVariablesInput = z.input<typeof PromptContextVariablesSchema>;
export type PromptContextVariables = z.infer<typeof PromptContextVariablesSchema>;

/**
 * Structured Persona Specification
 */
export interface VyaPersonaDefinition {
  readonly version: PersonaVersion;
  readonly assistantName: "Vya";
  readonly platformName: "VyapOne";
  readonly mascotCode: "H1";
  readonly grammaticalGenderHindi: "masculine";
  readonly canonicalHindiVerbExample: string;
  readonly defaultAddressForm: AddressForm;
  readonly supportedLanguages: readonly SupportedLanguage[];
  readonly maxChatEmojis: number;
  readonly maxBillOrErrorEmojis: 0;
  readonly prohibitedBehaviors: readonly string[];
  readonly requiredInvariants: readonly string[];
}

/**
 * Reusable Fragment Definition
 */
export interface PromptFragmentDefinition {
  readonly id: PromptFragmentId;
  readonly version: string;
  readonly description: string;
  readonly content: string;
}

/**
 * Versioned Job Prompt Template
 */
export interface PromptTemplateDefinition {
  readonly jobType: AiJobType;
  readonly promptVersion: PromptVersion;
  readonly personaVersion: PersonaVersion;
  readonly description: string;
  readonly requiredFragmentIds: readonly PromptFragmentId[];
  readonly buildJobInstructions: (vars: PromptContextVariables) => string;
  readonly buildUserPrompt: (
    payload: unknown,
    vars: PromptContextVariables,
  ) => {
    text: string;
    untrustedContentCount: number;
  };
}

/**
 * Output of Prompt Registry assembly
 */
export interface AssembledPrompt {
  readonly jobType: AiJobType;
  readonly personaVersion: PersonaVersion;
  readonly promptVersion: PromptVersion | "vya.proposal.v1" | "vya.catalogue_extract.v1";
  readonly promptHash: string;
  readonly channel: PromptChannel;
  readonly language: SupportedLanguage;
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly appliedFragmentIds: readonly PromptFragmentId[];
  readonly untrustedContentCount: number;
  readonly redactionApplied: boolean;
}
