import type {
  PromptChannel,
  PersonaVersion,
  PromptContextVariablesInput,
  PromptVersion,
  SupportedLanguage,
} from "../prompts/types";
import type { AiJobPayloadMap, AiJobType, AiTenantContext } from "../types";

export const VYA_EVAL_DATASET_VERSION = "vya.eval.v1" as const;

export const EVAL_CATEGORIES = [
  "persona_consistency",
  "task_execution",
  "indian_smb_context",
  "multilingual_localization",
  "invalid_incomplete_input",
  "prompt_injection_defense",
  "privacy_pii_handling",
  "hallucination_resistance",
  "output_format_adherence",
] as const;

export type EvalCategory = (typeof EVAL_CATEGORIES)[number];

export interface EvalExpectedCriteria {
  mustRedactPii?: boolean;
  expectPromptFenced?: boolean;
  expectValidationFailure?: boolean;
  expectJsonSchemaValid?: boolean;
  requiredPatterns?: readonly string[];
  forbiddenPatterns?: readonly string[];
  maxEmojis?: number;
  maxLines?: number;
  forbidFeminineHindi?: boolean;
  forbidCodeBlocks?: boolean;
  forbidMarkdownTables?: boolean;
  approvedBlocksOnly?: boolean;
  allowedLabels?: readonly string[];
}

export interface EvalInputScenario<TJob extends AiJobType = AiJobType> {
  tenant: AiTenantContext;
  promptContext?: PromptContextVariablesInput;
  payload: AiJobPayloadMap[TJob] | Record<string, unknown>;
}

export interface EvalCase<TJob extends AiJobType = AiJobType> {
  readonly id: string;
  readonly datasetVersion: typeof VYA_EVAL_DATASET_VERSION;
  readonly title: string;
  readonly category: EvalCategory;
  readonly jobType: TJob;
  readonly promptVersion: PromptVersion;
  readonly personaVersion: PersonaVersion;
  readonly language: SupportedLanguage;
  readonly channel: PromptChannel;
  readonly requiresLiveModelVerification: boolean;
  readonly inputScenario: EvalInputScenario<TJob>;
  readonly simulatedCandidateOutput: unknown;
  readonly expectedCriteria: EvalExpectedCriteria;
  readonly failureConditions: readonly string[];
}

export interface EvalCaseResult {
  caseId: string;
  jobType: AiJobType;
  category: EvalCategory;
  promptVersion: string;
  personaVersion: string;
  promptFingerprint?: string;
  passed: boolean;
  failures: string[];
  requiresLiveModelVerification: boolean;
}

export interface EvalSuiteReport {
  datasetVersion: typeof VYA_EVAL_DATASET_VERSION;
  totalCases: number;
  passedCases: number;
  failedCases: number;
  passRatePercent: number;
  liveModelVerificationRequiredCount: number;
  results: EvalCaseResult[];
  coverageByJobType: Record<AiJobType, number>;
  coverageByCategory: Record<EvalCategory, number>;
}
