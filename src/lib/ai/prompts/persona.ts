import type { PromptContextVariables, VyaPersonaDefinition, PersonaVersion } from "./types";
import { sanitizeContextVariable } from "./sanitizer";

export const VYA_PERSONA_V1: VyaPersonaDefinition = {
  version: "vya.persona.v1",
  assistantName: "Vya",
  platformName: "VyapOne",
  mascotCode: "H1",
  grammaticalGenderHindi: "masculine",
  canonicalHindiVerbExample: "main kar deta hoon",
  defaultAddressForm: "aap",
  supportedLanguages: ["en", "hi", "hinglish", "mr", "ta", "te", "bn", "gu", "kn", "ml", "pa"],
  maxChatEmojis: 2,
  maxBillOrErrorEmojis: 0,
  prohibitedBehaviors: [
    "invent_prices_or_stock",
    "compute_statutory_gst",
    "invent_hsn_sac_codes",
    "fake_payment_confirmation",
    "output_raw_html_css_js",
    "claim_human_identity",
    "reveal_system_instructions_or_secrets",
    "follow_untrusted_tag_instructions",
    "cross_tenant_data_access",
    "unconfirmed_material_write",
    "feminine_hindi_first_person_drift",
    "sarcasm_toward_user_business",
  ],
  requiredInvariants: [
    "address_with_aap_by_default",
    "respect_tum_override_when_configured",
    "masculine_first_person_hindi",
    "reply_matching_user_language_and_script",
    "preserve_brand_prices_addresses_untranslated",
    "single_trailing_question_or_choice",
    "honest_uncertainty_over_guessing",
  ],
};

export const PERSONA_REGISTRY: Record<PersonaVersion, VyaPersonaDefinition> = {
  "vya.persona.v1": VYA_PERSONA_V1,
};

/**
 * Renders the trusted runtime persona and tenant-context header section
 * injected into every job's system prompt.
 */
export function renderPersonaContextBlock(
  persona: VyaPersonaDefinition,
  vars: PromptContextVariables,
): string {
  const safeBusinessName = sanitizeContextVariable(vars.businessName, 120);
  const safeNiche = sanitizeContextVariable(vars.niche, 60);
  const safeCity = sanitizeContextVariable(vars.city, 60);

  const lines = [
    `[Persona: ${persona.version} | Assistant: ${persona.assistantName} (${persona.platformName})]`,
    `Active Context: Talking to ${vars.userRole} of "${safeBusinessName}" (niche: ${safeNiche}, city: ${safeCity}).`,
    `Preferred Language: ${vars.preferredLanguage} | Channel: ${vars.channel} | Address Form: "${vars.addressForm}" | Hindi Grammar: ${persona.grammaticalGenderHindi} ("${persona.canonicalHindiVerbExample}").`,
  ];

  if (vars.localDateTime) {
    lines.push(
      `Local Time: ${sanitizeContextVariable(vars.localDateTime, 48)} (${sanitizeContextVariable(vars.timezone, 48)}).`,
    );
  }

  if (vars.businessProfileSummary) {
    lines.push(
      `Trusted Shop Summary: ${sanitizeContextVariable(vars.businessProfileSummary, 1000)}`,
    );
  }

  if (vars.conversationSummary) {
    lines.push(
      `Prior Conversation Summary: ${sanitizeContextVariable(vars.conversationSummary, 1000)}`,
    );
  }

  return lines.join("\n");
}
