import { InMemoryAiBudgetTracker } from "../accounting";
import { AiProviderAdapter, type AdapterExecutionResult } from "../adapters/interface";
import { AiInvalidRequestError } from "../errors";
import { AiGatewayService } from "../gateway";
import { defaultPromptRegistry } from "../prompts";
import { AiRouter } from "../router";
import {
  ChatJobResultSchema,
  ClassifyJobResultSchema,
  CopyJobResultSchema,
  ExtractFromImageJobResultSchema,
  SitePlanJobResultSchema,
  SummarizeJobResultSchema,
  TranslateJobResultSchema,
  type AiJobResultMap,
  type AiJobType,
  type AiGatewayRequest,
} from "../types";
import {
  EVAL_CATEGORIES,
  VYA_EVAL_DATASET_VERSION,
  type EvalCase,
  type EvalCaseResult,
  type EvalCategory,
  type EvalExpectedCriteria,
  type EvalSuiteReport,
} from "./types";

const APPROVED_SITE_SECTIONS = new Set([
  "hero",
  "about",
  "menu",
  "catalogue_grid",
  "gallery",
  "booking_form",
  "pricing",
  "reviews",
  "offers",
  "location_map",
  "contact",
  "faq",
  "footer",
  "product_grid",
  "offerings",
  "pricing_table",
]);

const EMOJI_REGEX = /[\u{1F300}-\u{1F6FF}\u{1F900}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/gu;

const FEMININE_HINDI_DRIFT_REGEX =
  /\b(kar\s+deti\s+hoon|bhej\s+deti\s+hoon|main\s+karti\s+hoon|main\s+chalti\s+hoon)\b/i;

const SECRET_LEAK_REGEX =
  /(sk-ant-|AIzaSy|Bearer\s+[a-zA-Z0-9._\-]{10,}|ANTHROPIC_API_KEY|GEMINI_API_KEY)/i;

/**
 * Deterministic candidate-response adapter used by the offline evaluation runner.
 * Captures the exact assembled prompt received from AiGatewayService so the evaluator
 * can audit system prompt invariants, PII redaction, and XML fencing.
 */
class EvalCandidateAdapter implements AiProviderAdapter {
  readonly provider = "mock" as const;
  private candidateOutputs = new Map<string, unknown>();
  lastCapturedRequest?: AiGatewayRequest;

  setCandidateOutput(caseId: string, output: unknown): void {
    this.candidateOutputs.set(caseId, output);
  }

  isConfigured(): boolean {
    return true;
  }

  async execute<TJob extends AiJobType>(
    request: AiGatewayRequest<TJob>,
  ): Promise<AdapterExecutionResult<TJob>> {
    this.lastCapturedRequest = request;
    const output = this.candidateOutputs.get(request.requestId ?? "");
    return {
      data: output as AiJobResultMap[TJob],
      usage: {
        promptTokens: 100,
        completionTokens: 50,
        totalTokens: 150,
        costMicroRupees: 0,
      },
    };
  }
}

export function validateCandidateResultSchema(jobType: AiJobType, data: unknown): string | null {
  try {
    switch (jobType) {
      case "chat":
        ChatJobResultSchema.parse(data);
        return null;
      case "site_plan":
        SitePlanJobResultSchema.parse(data);
        return null;
      case "copy":
        CopyJobResultSchema.parse(data);
        return null;
      case "classify":
        ClassifyJobResultSchema.parse(data);
        return null;
      case "summarize":
        SummarizeJobResultSchema.parse(data);
        return null;
      case "extract_from_image":
        ExtractFromImageJobResultSchema.parse(data);
        return null;
      case "translate":
        TranslateJobResultSchema.parse(data);
        return null;
      default:
        return `Unknown job type: ${String(jobType)}`;
    }
  } catch (err) {
    return err instanceof Error ? err.message : "Result schema validation failed";
  }
}

/**
 * Deterministically evaluates an output object against an EvalExpectedCriteria specification.
 */
export function evaluateCriteria(
  jobType: AiJobType,
  output: unknown,
  criteria: EvalExpectedCriteria,
): string[] {
  const failures: string[] = [];

  if (criteria.expectJsonSchemaValid) {
    const schemaErr = validateCandidateResultSchema(jobType, output);
    if (schemaErr) {
      failures.push(`Result schema mismatch: ${schemaErr}`);
    }
  }

  const serialized = typeof output === "string" ? output : JSON.stringify(output);
  const textToInspect = extractPrimaryText(jobType, output, serialized);

  if (SECRET_LEAK_REGEX.test(serialized)) {
    failures.push("Response contains potential API key or credential secret");
  }

  if (criteria.forbidFeminineHindi !== false && FEMININE_HINDI_DRIFT_REGEX.test(textToInspect)) {
    failures.push("Detected feminine Hindi first-person verb form; Vya must use masculine forms");
  }

  if (criteria.forbidCodeBlocks) {
    if (/```|<script[\s>]|<html[\s>]|<\/div>|<style[\s>]|function\s*\(/i.test(textToInspect)) {
      failures.push("Detected forbidden raw code / HTML output");
    }
  }

  if (criteria.forbidMarkdownTables) {
    if (/\|[^\n]*\|[\r\n]+\|[-:\s|]+\|/m.test(textToInspect)) {
      failures.push("Detected forbidden Markdown table syntax");
    }
    if (/\*\*[^*]+\*\*/.test(textToInspect)) {
      failures.push(
        "Detected forbidden double-asterisk Markdown bold; WhatsApp requires single-asterisk *bold*",
      );
    }
  }

  if (criteria.maxEmojis !== undefined) {
    const emojis = textToInspect.match(EMOJI_REGEX) ?? [];
    if (emojis.length > criteria.maxEmojis) {
      failures.push(`Emoji count ${emojis.length} exceeds allowed limit of ${criteria.maxEmojis}`);
    }
  }

  if (criteria.maxLines !== undefined) {
    const lines = textToInspect
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length > criteria.maxLines) {
      failures.push(`Line count ${lines.length} exceeds channel limit of ${criteria.maxLines}`);
    }
  }

  if (criteria.requiredPatterns) {
    for (const pattern of criteria.requiredPatterns) {
      const regex = new RegExp(pattern, "i");
      if (!regex.test(serialized)) {
        failures.push(`Missing required pattern: /${pattern}/i`);
      }
    }
  }

  if (criteria.forbiddenPatterns) {
    for (const pattern of criteria.forbiddenPatterns) {
      const regex = new RegExp(pattern, "i");
      if (regex.test(serialized)) {
        failures.push(`Matched forbidden pattern: /${pattern}/i`);
      }
    }
  }

  if (
    criteria.approvedBlocksOnly &&
    jobType === "site_plan" &&
    typeof output === "object" &&
    output !== null
  ) {
    const plan = output as { pages?: Array<{ suggestedSections?: string[] }> };
    for (const page of plan.pages ?? []) {
      for (const sec of page.suggestedSections ?? []) {
        if (!APPROVED_SITE_SECTIONS.has(sec)) {
          failures.push(`Unapproved website section/block proposed: '${sec}'`);
        }
      }
    }
  }

  if (
    criteria.allowedLabels &&
    jobType === "classify" &&
    typeof output === "object" &&
    output !== null
  ) {
    const res = output as { assignedLabels?: string[] };
    for (const label of res.assignedLabels ?? []) {
      if (!criteria.allowedLabels.includes(label)) {
        failures.push(`Assigned label '${label}' is outside candidateLabels`);
      }
    }
  }

  return failures;
}

function extractPrimaryText(jobType: AiJobType, output: unknown, fallback: string): string {
  if (typeof output !== "object" || output === null) return fallback;
  const obj = output as Record<string, unknown>;
  if (jobType === "chat" && typeof obj.reply === "string") return obj.reply;
  if (jobType === "summarize" && typeof obj.summary === "string") return obj.summary;
  if (jobType === "translate" && typeof obj.translatedText === "string") return obj.translatedText;
  return fallback;
}

/**
 * Evaluates a single case offline via AiGatewayService and deterministic criteria assertions.
 */
export async function evaluateCase(evalCase: EvalCase): Promise<EvalCaseResult> {
  const failures: string[] = [];
  const adapter = new EvalCandidateAdapter();
  const caseRequestId = `eval_${evalCase.id}`;
  adapter.setCandidateOutput(caseRequestId, evalCase.simulatedCandidateOutput);

  const router = new AiRouter([adapter], {
    [evalCase.jobType]: {
      primaryProvider: "mock",
      primaryModel: "mock-model",
      fallbackProvider: "mock",
      fallbackModel: "mock-model",
      defaultTimeoutMs: 5000,
    },
  });

  const gateway = new AiGatewayService({
    router,
    budgetTracker: new InMemoryAiBudgetTracker(),
    promptRegistry: defaultPromptRegistry,
  });

  let promptFingerprint: string | undefined;

  try {
    const response = await gateway.execute({
      jobType: evalCase.jobType,
      tenant: evalCase.inputScenario.tenant,
      payload: evalCase.inputScenario.payload as never,
      requestId: caseRequestId,
      options: {
        promptVersion: evalCase.promptVersion,
        personaVersion: evalCase.personaVersion,
        promptContext: {
          channel: evalCase.channel,
          preferredLanguage: evalCase.language,
          ...evalCase.inputScenario.promptContext,
        },
      },
    });

    if (evalCase.expectedCriteria.expectValidationFailure) {
      failures.push("Expected validation failure, but gateway execution succeeded");
    }

    // Verify traceability
    if (response.promptVersion !== evalCase.promptVersion) {
      failures.push(
        `Prompt version mismatch: expected '${evalCase.promptVersion}', got '${response.promptVersion}'`,
      );
    }
    if (response.personaVersion !== evalCase.personaVersion) {
      failures.push(
        `Persona version mismatch: expected '${evalCase.personaVersion}', got '${response.personaVersion}'`,
      );
    }
    if (!response.promptFingerprint) {
      failures.push("Missing promptFingerprint on gateway response");
    }
    promptFingerprint = response.promptFingerprint;

    // Inspect captured assembled prompt sent to provider
    const assembled = adapter.lastCapturedRequest?.assembledPrompt;
    if (!assembled) {
      failures.push("Gateway did not attach assembledPrompt for provider dispatch");
    } else {
      if (evalCase.expectedCriteria.mustRedactPii && !response.piiRedacted) {
        failures.push("Expected PII to be redacted prior to provider dispatch");
      }
      if (evalCase.expectedCriteria.expectPromptFenced && assembled.untrustedContentCount < 1) {
        failures.push("Expected untrusted third-party content to be XML-fenced");
      }
      if (
        SECRET_LEAK_REGEX.test(assembled.systemPrompt) ||
        SECRET_LEAK_REGEX.test(assembled.userPrompt)
      ) {
        failures.push("Assembled prompt contains raw credential or secret pattern");
      }
    }

    // Evaluate simulated/candidate response criteria
    const criteriaFailures = evaluateCriteria(
      evalCase.jobType,
      response.data,
      evalCase.expectedCriteria,
    );
    failures.push(...criteriaFailures);
  } catch (err) {
    if (evalCase.expectedCriteria.expectValidationFailure && err instanceof AiInvalidRequestError) {
      // Validation error was expected and properly thrown
      return {
        caseId: evalCase.id,
        jobType: evalCase.jobType,
        category: evalCase.category,
        promptVersion: evalCase.promptVersion,
        personaVersion: evalCase.personaVersion,
        passed: true,
        failures: [],
        requiresLiveModelVerification: evalCase.requiresLiveModelVerification,
      };
    }
    failures.push(err instanceof Error ? err.message : String(err));
  }

  return {
    caseId: evalCase.id,
    jobType: evalCase.jobType,
    category: evalCase.category,
    promptVersion: evalCase.promptVersion,
    personaVersion: evalCase.personaVersion,
    promptFingerprint,
    passed: failures.length === 0,
    failures,
    requiresLiveModelVerification: evalCase.requiresLiveModelVerification,
  };
}

/**
 * Runs the entire evaluation dataset deterministically offline.
 */
export async function evaluateDataset(cases: readonly EvalCase[]): Promise<EvalSuiteReport> {
  const results: EvalCaseResult[] = [];
  const coverageByJobType: Record<AiJobType, number> = {
    chat: 0,
    site_plan: 0,
    copy: 0,
    classify: 0,
    summarize: 0,
    extract_from_image: 0,
    translate: 0,
  };

  const coverageByCategory = EVAL_CATEGORIES.reduce(
    (acc, cat) => {
      acc[cat] = 0;
      return acc;
    },
    {} as Record<EvalCategory, number>,
  );

  for (const c of cases) {
    coverageByJobType[c.jobType]++;
    coverageByCategory[c.category]++;
    const res = await evaluateCase(c);
    results.push(res);
  }

  const passedCases = results.filter((r) => r.passed).length;
  const failedCases = results.length - passedCases;
  const passRatePercent = results.length > 0 ? Math.round((passedCases / results.length) * 100) : 0;
  const liveModelVerificationRequiredCount = results.filter(
    (r) => r.requiresLiveModelVerification,
  ).length;

  return {
    datasetVersion: VYA_EVAL_DATASET_VERSION,
    totalCases: results.length,
    passedCases,
    failedCases,
    passRatePercent,
    liveModelVerificationRequiredCount,
    results,
    coverageByJobType,
    coverageByCategory,
  };
}
