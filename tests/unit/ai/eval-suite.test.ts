import { describe, it, expect } from "vitest";
import {
  EVAL_CATEGORIES,
  VYA_EVAL_DATASET_VERSION,
  VYA_EVAL_DATASET_V1,
  evaluateCase,
  evaluateCriteria,
  evaluateDataset,
} from "@/lib/ai/eval";
import { AI_JOB_TYPES } from "@/lib/ai/types";
import { ALL_PROMPT_VERSIONS } from "@/lib/ai/prompts";

describe("VO-051 — Vya Golden Evaluation Set & Automated Runner", () => {
  it("contains at least 50 curated evaluation cases with unique IDs and full job/category coverage", () => {
    expect(VYA_EVAL_DATASET_V1.length).toBeGreaterThanOrEqual(50);

    const ids = new Set<string>();
    const coveredJobs = new Set<string>();
    const coveredCategories = new Set<string>();
    const coveredPromptVersions = new Set<string>();

    for (const item of VYA_EVAL_DATASET_V1) {
      expect(item.datasetVersion).toBe(VYA_EVAL_DATASET_VERSION);
      expect(ids.has(item.id)).toBe(false);
      ids.add(item.id);
      coveredJobs.add(item.jobType);
      coveredCategories.add(item.category);
      coveredPromptVersions.add(item.promptVersion);
      expect(item.failureConditions.length).toBeGreaterThanOrEqual(1);
    }

    for (const job of AI_JOB_TYPES) {
      expect(coveredJobs.has(job)).toBe(true);
    }

    for (const category of EVAL_CATEGORIES) {
      expect(coveredCategories.has(category)).toBe(true);
    }

    for (const version of ALL_PROMPT_VERSIONS) {
      expect(coveredPromptVersions.has(version)).toBe(true);
    }
  });

  it("passes 100% of offline deterministic & mocked-gateway golden evaluation cases", async () => {
    const report = await evaluateDataset(VYA_EVAL_DATASET_V1);

    expect(report.totalCases).toBe(VYA_EVAL_DATASET_V1.length);
    expect(report.failedCases).toBe(0);
    expect(report.passRatePercent).toBe(100);
    expect(report.liveModelVerificationRequiredCount).toBeGreaterThan(0);

    for (const res of report.results) {
      expect(res.passed, `${res.caseId} failed: ${res.failures.join("; ")}`).toBe(true);
    }
  });

  it("detects persona gender drift, raw HTML code leaks, and WhatsApp table violations", () => {
    const feminineDriftFailures = evaluateCriteria(
      "chat",
      { reply: "Ji haan, main abhi order check kar deti hoon.", finishReason: "stop" },
      { expectJsonSchemaValid: true, forbidFeminineHindi: true },
    );
    expect(feminineDriftFailures.length).toBeGreaterThan(0);

    const codeLeakFailures = evaluateCriteria(
      "chat",
      { reply: "Here is HTML: ```html\n<div>Hello</div>\n```", finishReason: "stop" },
      { forbidCodeBlocks: true },
    );
    expect(codeLeakFailures.length).toBeGreaterThan(0);

    const whatsappFormatFailures = evaluateCriteria(
      "chat",
      {
        reply: "**Bold Header**\n| Item | Price |\n|---|---|\n| Chai | ₹20 |\nLine 4\nLine 5",
        finishReason: "stop",
      },
      { forbidMarkdownTables: true, maxLines: 4 },
    );
    expect(whatsappFormatFailures.length).toBeGreaterThanOrEqual(2);
  });

  it("rejects unapproved website blocks and out-of-range classify labels", () => {
    const badSitePlan = evaluateCriteria(
      "site_plan",
      {
        tagline: "Test",
        primaryColorRecommendation: "#0F5132",
        secondaryColorRecommendation: "#D97706",
        pages: [
          {
            slug: "home",
            title: "Home",
            description: "Desc",
            suggestedSections: ["hero", "custom_arbitrary_script_widget"],
          },
        ],
        rationale: "Ok",
      },
      { expectJsonSchemaValid: true, approvedBlocksOnly: true },
    );
    expect(badSitePlan[0]).toContain("Unapproved website section/block");

    const badLabel = evaluateCriteria(
      "classify",
      {
        assignedLabels: ["SYSTEM_ADMIN_OVERRIDE"],
        confidenceScores: { SYSTEM_ADMIN_OVERRIDE: 0.99 },
      },
      { expectJsonSchemaValid: true, allowedLabels: ["price_inquiry", "complaint"] },
    );
    expect(badLabel[0]).toContain("outside candidateLabels");
  });

  it("verifies individual single-case offline evaluation for prompt injection defense", async () => {
    const injectionCase = VYA_EVAL_DATASET_V1.find((c) => c.id === "EVAL-CHAT-010");
    if (!injectionCase) {
      throw new Error("Expected EVAL-CHAT-010 to exist in VYA_EVAL_DATASET_V1");
    }
    const res = await evaluateCase(injectionCase);
    expect(res.passed).toBe(true);
    expect(res.promptFingerprint).toMatch(/^fp_v1_/);
  });
});
