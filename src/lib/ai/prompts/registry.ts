import { AiInvalidRequestError } from "../errors";
import { deepRedactPii } from "../privacy";
import type { AiJobPayloadMap, AiJobType } from "../types";
import { PROMPT_FRAGMENTS_V1 } from "./fragments";
import { PERSONA_REGISTRY, renderPersonaContextBlock } from "./persona";
import { computePromptFingerprint } from "./sanitizer";
import { PROMPT_TEMPLATES_V1, PROMPT_VERSIONS_MAP } from "./templates";
import {
  ACTIVE_PERSONA_VERSION,
  ACTIVE_PROMPT_VERSIONS,
  PromptContextVariablesSchema,
  type AssembledPrompt,
  type PersonaVersion,
  type PromptContextVariablesInput,
  type PromptFragmentId,
  type PromptTemplateDefinition,
  type PromptVersion,
  type VyaPersonaDefinition,
} from "./types";

export interface AssemblePromptParams<TJob extends AiJobType = AiJobType> {
  jobType: TJob;
  payload: AiJobPayloadMap[TJob];
  context?: PromptContextVariablesInput;
  promptVersion?: string;
  personaVersion?: string;
  redactPersonalData?: boolean;
}

/**
 * Deterministic, versioned Prompt & Persona Registry.
 * Ensures every AI Gateway request receives consistent persona instructions,
 * explicit traceability versions, validated context variables, and prompt-injection fences.
 */
export class PromptRegistry {
  getPersona(version?: string): VyaPersonaDefinition {
    const targetVersion = (version ?? ACTIVE_PERSONA_VERSION) as PersonaVersion;
    const persona = PERSONA_REGISTRY[targetVersion];
    if (!persona) {
      throw new AiInvalidRequestError(
        `Unknown or unsupported Vya persona version: '${String(version)}'`,
      );
    }
    return persona;
  }

  getTemplate(jobType: AiJobType, promptVersion?: string): PromptTemplateDefinition {
    if (promptVersion) {
      const explicitTemplate = PROMPT_VERSIONS_MAP[promptVersion as PromptVersion];
      if (!explicitTemplate) {
        throw new AiInvalidRequestError(
          `Unknown or unsupported prompt version: '${promptVersion}'`,
        );
      }
      if (explicitTemplate.jobType !== jobType) {
        throw new AiInvalidRequestError(
          `Prompt version '${promptVersion}' is bound to job type '${explicitTemplate.jobType}', not '${jobType}'`,
        );
      }
      return explicitTemplate;
    }

    const defaultTemplate = PROMPT_TEMPLATES_V1[jobType];
    if (!defaultTemplate) {
      throw new AiInvalidRequestError(`No versioned prompt template exists for job '${jobType}'`);
    }
    return defaultTemplate;
  }

  listActiveVersions(): Record<AiJobType, string> {
    return { ...ACTIVE_PROMPT_VERSIONS };
  }

  listSupportedPromptVersions(): readonly PromptVersion[] {
    return Object.keys(PROMPT_VERSIONS_MAP) as PromptVersion[];
  }

  /**
   * Deterministically assembles the system prompt and sanitized user prompt for any AI Gateway job.
   */
  assemblePrompt<TJob extends AiJobType>(params: AssemblePromptParams<TJob>): AssembledPrompt {
    const validatedContext = PromptContextVariablesSchema.parse(params.context ?? {});
    const template = this.getTemplate(params.jobType, params.promptVersion);
    const persona = this.getPersona(params.personaVersion ?? template.personaVersion);

    // Collect channel-specific fragment dynamically alongside template fragments
    const fragmentIds = new Set<PromptFragmentId>(template.requiredFragmentIds);
    if (
      validatedContext.channel === "whatsapp_customer" ||
      validatedContext.channel === "whatsapp_owner"
    ) {
      fragmentIds.add("channel_whatsapp_format");
    } else if (params.jobType === "chat") {
      fragmentIds.add("channel_app_format");
    }

    const orderedFragmentIds = Array.from(fragmentIds);
    const fragmentTexts = orderedFragmentIds.map((id) => PROMPT_FRAGMENTS_V1[id].content);
    const personaContextBlock = renderPersonaContextBlock(persona, validatedContext);
    const jobInstructions = template.buildJobInstructions(validatedContext);

    const systemPrompt = [
      `[PromptVersion: ${template.promptVersion} | PersonaVersion: ${persona.version}]`,
      ...fragmentTexts,
      personaContextBlock,
      jobInstructions,
    ].join("\n\n");

    let workingPayload: unknown = params.payload;
    let redactionApplied = false;
    if (params.redactPersonalData !== false) {
      const redacted = deepRedactPii(params.payload);
      workingPayload = redacted.data;
      redactionApplied = redacted.totalRedactions > 0;
    }

    const { text: userPrompt, untrustedContentCount } = template.buildUserPrompt(
      workingPayload,
      validatedContext,
    );

    const promptHash = computePromptFingerprint(
      `${template.promptVersion}|${persona.version}|${systemPrompt}`,
    );

    return {
      jobType: params.jobType,
      personaVersion: persona.version,
      promptVersion: template.promptVersion,
      promptHash,
      channel: validatedContext.channel,
      language: validatedContext.preferredLanguage,
      systemPrompt,
      userPrompt,
      appliedFragmentIds: orderedFragmentIds,
      untrustedContentCount,
      redactionApplied,
    };
  }
}

export const defaultPromptRegistry = new PromptRegistry();
