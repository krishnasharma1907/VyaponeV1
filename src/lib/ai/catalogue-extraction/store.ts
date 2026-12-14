import { sanitizeContextVariable } from "../prompts/sanitizer";
import { deepRedactPii } from "../privacy";
import { sanitizeSecretText } from "../errors";
import {
  ReviewItemEditInputSchema,
  type CatalogueExtractionDraftResult,
  type PersistedExtractionDraftRecord,
  type ReviewItemEditInput,
} from "./types";

/**
 * Thrown when `saveDraft: true` is requested without an approved durable database table
 * (`catalogue_extraction_jobs` / `catalogue_extraction_draft_items`, see `ADR-034`).
 */
export class ExtractionPersistenceUnavailableError extends Error {
  readonly code = "EXTRACTION_PERSISTENCE_SCHEMA_REQUIRED" as const;
  readonly status = 501;

  constructor(
    message = "Durable catalogue extraction draft storage requires an approved PostgreSQL migration (see ADR-034)",
  ) {
    super(message);
    this.name = "ExtractionPersistenceUnavailableError";
  }
}

export interface ICatalogueExtractionDraftStore {
  saveExtractionDraft(params: {
    workspaceId: string;
    businessId: string;
    createdByUserId: string;
    draft: CatalogueExtractionDraftResult;
  }): Promise<PersistedExtractionDraftRecord>;

  getExtractionDraft(params: {
    workspaceId: string;
    businessId: string;
    draftId: string;
  }): Promise<PersistedExtractionDraftRecord | null>;
}

/**
 * Fail-closed production store enforcing ADR-034 / VO-055 database invariants.
 */
export class UnprovisionedDurableExtractionStore implements ICatalogueExtractionDraftStore {
  async saveExtractionDraft(): Promise<PersistedExtractionDraftRecord> {
    throw new ExtractionPersistenceUnavailableError();
  }

  async getExtractionDraft(): Promise<PersistedExtractionDraftRecord | null> {
    throw new ExtractionPersistenceUnavailableError();
  }
}

/**
 * Test-only in-memory draft store enforcing workspace + business tenant scoping.
 * @internal Strictly for automated tests; never wire as production durable persistence.
 */
export class InMemoryExtractionDraftStore implements ICatalogueExtractionDraftStore {
  private readonly drafts = new Map<string, PersistedExtractionDraftRecord>();

  async saveExtractionDraft(params: {
    workspaceId: string;
    businessId: string;
    createdByUserId: string;
    draft: CatalogueExtractionDraftResult;
  }): Promise<PersistedExtractionDraftRecord> {
    if (!params.workspaceId || !params.businessId) {
      throw new Error("Both workspaceId and businessId are required");
    }

    const id =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `ext_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;

    const record: PersistedExtractionDraftRecord = {
      id,
      workspaceId: params.workspaceId,
      businessId: params.businessId,
      createdByUserId: params.createdByUserId,
      draft: params.draft,
      createdAt: new Date().toISOString(),
    };

    this.drafts.set(id, record);
    return record;
  }

  async getExtractionDraft(params: {
    workspaceId: string;
    businessId: string;
    draftId: string;
  }): Promise<PersistedExtractionDraftRecord | null> {
    const existing = this.drafts.get(params.draftId);
    if (
      !existing ||
      existing.workspaceId !== params.workspaceId ||
      existing.businessId !== params.businessId
    ) {
      return null;
    }
    return existing;
  }
}

/**
 * Pure helper applying a human operator's explicit confirm/edit/reject decision to an
 * in-memory extraction draft WITHOUT mutating live `catalogue_items` in the database.
 */
export function applyExtractionDraftReviewAction(
  draft: CatalogueExtractionDraftResult,
  reviewInput: ReviewItemEditInput,
): CatalogueExtractionDraftResult {
  const parsed = ReviewItemEditInputSchema.parse(reviewInput);
  const sanitizeStr = (v: string, max: number) =>
    sanitizeContextVariable(deepRedactPii(sanitizeSecretText(v)).data, max, {
      redactPersonalData: true,
    });

  const updatedItems = draft.items.map((item) => {
    if (item.tempItemId !== parsed.tempItemId) {
      return item;
    }

    if (parsed.action === "reject") {
      return { ...item, reviewStatus: "rejected" as const };
    }

    if (parsed.action === "confirm") {
      return { ...item, reviewStatus: "confirmed" as const };
    }

    const nextTitle = parsed.editedTitle
      ? {
          ...item.title,
          value: sanitizeStr(parsed.editedTitle, 160),
          status: "extracted" as const,
          confidence: 1,
          reason: "Confirmed and edited by operator",
        }
      : item.title;

    const nextSellingPrice =
      parsed.editedSellingPriceMinor !== undefined
        ? {
            ...item.sellingPriceMinor,
            value: parsed.editedSellingPriceMinor,
            status:
              parsed.editedSellingPriceMinor !== null
                ? ("extracted" as const)
                : ("missing" as const),
            confidence: parsed.editedSellingPriceMinor !== null ? 1 : 0,
            reason:
              parsed.editedSellingPriceMinor !== null
                ? "Confirmed integer minor units by operator"
                : "Cleared by operator",
          }
        : item.sellingPriceMinor;

    const nextDescription =
      parsed.editedDescription !== undefined
        ? {
            ...item.description,
            value: parsed.editedDescription ? sanitizeStr(parsed.editedDescription, 600) : null,
            status: parsed.editedDescription ? ("extracted" as const) : ("missing" as const),
            confidence: parsed.editedDescription ? 1 : 0,
          }
        : item.description;

    const nextCategory =
      parsed.editedCategory !== undefined
        ? {
            ...item.category,
            value: parsed.editedCategory ? sanitizeStr(parsed.editedCategory, 80) : null,
            status: parsed.editedCategory ? ("extracted" as const) : ("missing" as const),
            confidence: parsed.editedCategory ? 1 : 0,
          }
        : item.category;

    const nextUnit =
      parsed.editedUnit !== undefined
        ? {
            ...item.unit,
            value: parsed.editedUnit ? sanitizeStr(parsed.editedUnit, 40) : null,
            status: parsed.editedUnit ? ("extracted" as const) : ("missing" as const),
            confidence: parsed.editedUnit ? 1 : 0,
          }
        : item.unit;

    const unconfirmedOrFlaggedFields = item.unconfirmedOrFlaggedFields.filter((field) => {
      if (field === "title" && parsed.editedTitle) return false;
      if (field === "sellingPriceMinor" && parsed.editedSellingPriceMinor !== undefined)
        return false;
      if (field === "mrpVsSellingPrice" && parsed.editedSellingPriceMinor !== undefined) {
        return false;
      }
      return true;
    });

    return {
      ...item,
      reviewStatus: "edited" as const,
      title: nextTitle,
      sellingPriceMinor: nextSellingPrice,
      description: nextDescription,
      category: nextCategory,
      unit: nextUnit,
      unconfirmedOrFlaggedFields,
    };
  });

  const pendingCount = updatedItems.filter(
    (item) => item.reviewStatus === "pending_review" || item.unconfirmedOrFlaggedFields.length > 0,
  ).length;

  return {
    ...draft,
    items: updatedItems,
    summary: {
      ...draft.summary,
      itemsRequiringConfirmationCount: pendingCount,
    },
  };
}
