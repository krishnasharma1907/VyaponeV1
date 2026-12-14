import { AiInvalidRequestError, sanitizeSecretText } from "../errors";
import { deepRedactPii } from "../privacy";
import { sanitizeContextVariable } from "../prompts/sanitizer";
import {
  ExtractedCatalogueDraftItemSchema,
  type ExtractedCatalogueDraftItem,
  type ExtractedPriceType,
  type FieldVerificationStatus,
} from "./types";

const PLACEHOLDER_VALUE_RE = /^(?:n\/a|na|none|null|unknown|tbd|auto|sku-auto|0000+)$/i;

const PROHIBITED_HALLUCINATED_KEYS = [
  "gstRate",
  "gst_rate",
  "gst",
  "hsn",
  "hsnCode",
  "hsn_code",
  "sacCode",
  "stock",
  "stockQuantity",
  "stock_quantity",
  "certification",
  "certifications",
];

function cleanTextField(raw: unknown, maxLength: number): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed || PLACEHOLDER_VALUE_RE.test(trimmed)) {
    return null;
  }
  const secretFree = sanitizeSecretText(trimmed);
  const piiFree = deepRedactPii(secretFree).data;
  const clean = sanitizeContextVariable(piiFree, maxLength, { redactPersonalData: true });
  return clean.length > 0 ? clean : null;
}

function makeTextField(params: {
  raw: unknown;
  maxLength: number;
  baseConfidence: number;
  sourceEvidence?: string;
  fieldName: string;
  flaggedFields: string[];
}): {
  value: string | null;
  status: FieldVerificationStatus;
  confidence: number;
  sourceEvidence?: string;
  reason?: string;
} {
  const cleaned = cleanTextField(params.raw, params.maxLength);
  if (!cleaned) {
    return {
      value: null,
      status: "missing",
      confidence: 0,
      ...(params.sourceEvidence ? { sourceEvidence: params.sourceEvidence } : {}),
      reason: `${params.fieldName} not clearly readable in uploaded source`,
    };
  }

  const hasAmbiguityMarker = /\?|\bill?egible\b|\bunclear\b/i.test(cleaned);
  if (hasAmbiguityMarker || params.baseConfidence < 0.65) {
    params.flaggedFields.push(params.fieldName);
    return {
      value: cleaned,
      status: params.baseConfidence < 0.45 ? "ambiguous" : "partial",
      confidence: Math.min(0.64, Math.max(0.1, params.baseConfidence)),
      ...(params.sourceEvidence ? { sourceEvidence: params.sourceEvidence } : {}),
      reason: "Low readability or uncertainty marker; confirm before saving",
    };
  }

  return {
    value: cleaned,
    status: "extracted",
    confidence: Math.min(1, Math.max(0.65, params.baseConfidence)),
    ...(params.sourceEvidence ? { sourceEvidence: params.sourceEvidence } : {}),
  };
}

function validateStrictMinorPrice(rawPrice: unknown): {
  validMinor: number | null;
  rejectedReason?: string;
} {
  if (rawPrice === undefined || rawPrice === null) {
    return { validMinor: null };
  }
  if (typeof rawPrice !== "number" || !Number.isFinite(rawPrice)) {
    return {
      validMinor: null,
      rejectedReason: "Non-numeric price value cannot be trusted",
    };
  }
  if (!Number.isInteger(rawPrice)) {
    return {
      validMinor: null,
      rejectedReason:
        "Floating-point monetary value rejected; prices must be verified in integer minor units",
    };
  }
  if (rawPrice < 0) {
    return {
      validMinor: null,
      rejectedReason: "Negative price rejected; verify positive amount",
    };
  }
  return { validMinor: rawPrice };
}

export interface RawExtractedItemCandidate extends Record<string, unknown> {
  name?: unknown;
  title?: unknown;
  description?: unknown;
  category?: unknown;
  brand?: unknown;
  sku?: unknown;
  barcode?: unknown;
  unit?: unknown;
  variant?: unknown;
  packSize?: unknown;
  priceMinor?: unknown;
  sellingPriceMinor?: unknown;
  mrpMinor?: unknown;
  priceType?: unknown;
  currencyCode?: unknown;
  rawText?: unknown;
  confidence?: unknown;
}

export function normalizeExtractedPayloadFromGateway(rawData: unknown): {
  items: RawExtractedItemCandidate[];
  rawTranscript: string;
  overallConfidence: number;
} {
  if (rawData === null || rawData === undefined) {
    throw new AiInvalidRequestError("Extraction model returned empty response", "mock");
  }

  let working = rawData;

  // Support `chat` job result envelopes (`{ reply: JSON_STRING }`) for PDF/CSV documents
  if (
    typeof working === "object" &&
    working !== null &&
    "reply" in working &&
    typeof (working as { reply?: unknown }).reply === "string"
  ) {
    const rawReply = (working as { reply: string }).reply
      .replace(/^```json\s*/i, "")
      .replace(/^```\s*/i, "")
      .replace(/\s*```$/i, "")
      .trim();

    try {
      working = JSON.parse(rawReply);
    } catch {
      throw new AiInvalidRequestError(
        "Document extraction response was not valid structured JSON",
        "mock",
      );
    }
  }

  if (typeof working !== "object" || working === null) {
    throw new AiInvalidRequestError("Extraction output must be a structured JSON object", "mock");
  }

  const record = working as Record<string, unknown>;
  const rawItems = Array.isArray(record.items) ? record.items : [];
  const rawTranscript = cleanTextField(record.rawTranscript, 4000) ?? "";
  const overallConfidence =
    typeof record.confidence === "number" && Number.isFinite(record.confidence)
      ? Math.min(1, Math.max(0, record.confidence))
      : 0.7;

  return {
    items: rawItems.filter(
      (entry): entry is RawExtractedItemCandidate =>
        entry !== null && typeof entry === "object" && !Array.isArray(entry),
    ),
    rawTranscript,
    overallConfidence,
  };
}

/**
 * Reconciles raw extracted candidates into strict, review-gated `ExtractedCatalogueDraftItem[]`,
 * checking integer minor-unit monetary integrity, MRP vs selling-price disambiguation,
 * field-level confidence, and stripping any hallucinated GST/HSN/stock claims.
 */
export function reconcileExtractedCatalogueItems(params: {
  candidates: readonly RawExtractedItemCandidate[];
  overallConfidence: number;
  expectedCurrencyCode: string;
  sourceFileIndex: number;
  itemIdOffset?: number;
}): ExtractedCatalogueDraftItem[] {
  const expectedCurrency = params.expectedCurrencyCode.trim().toUpperCase();
  const normalizedItems: ExtractedCatalogueDraftItem[] = [];

  for (let i = 0; i < params.candidates.length; i++) {
    const cand = params.candidates[i];
    if (!cand) continue;

    const flaggedFields: string[] = [];
    const itemConfidence =
      typeof cand.confidence === "number" && Number.isFinite(cand.confidence)
        ? Math.min(1, Math.max(0, cand.confidence))
        : params.overallConfidence;

    const sourceEvidence = cleanTextField(cand.rawText, 240) ?? undefined;

    // Detect stripped hallucinated tax/inventory/certification attributes
    let prohibitedClaimsStripped = false;
    for (const badKey of PROHIBITED_HALLUCINATED_KEYS) {
      if (cand[badKey] !== undefined && cand[badKey] !== null) {
        prohibitedClaimsStripped = true;
      }
    }

    const titleField = makeTextField({
      raw: cand.title ?? cand.name,
      maxLength: 160,
      baseConfidence: itemConfidence,
      sourceEvidence,
      fieldName: "title",
      flaggedFields,
    });

    // Skip completely unreadable rows with no name AND no price evidence
    const rawSellingCandidate =
      cand.sellingPriceMinor !== undefined ? cand.sellingPriceMinor : cand.priceMinor;
    if (!titleField.value && rawSellingCandidate === undefined && cand.mrpMinor === undefined) {
      continue;
    }

    const finalTitle = titleField.value
      ? titleField
      : {
          value: "Untitled Item (Requires Name)",
          status: "requires_confirmation" as const,
          confidence: 0.1,
          ...(sourceEvidence ? { sourceEvidence } : {}),
          reason: "Product title could not be read reliably",
        };
    if (!titleField.value) {
      flaggedFields.push("title");
    }

    const descriptionField = makeTextField({
      raw: cand.description,
      maxLength: 600,
      baseConfidence: itemConfidence,
      sourceEvidence,
      fieldName: "description",
      flaggedFields: [],
    });

    const categoryField = makeTextField({
      raw: cand.category,
      maxLength: 80,
      baseConfidence: itemConfidence,
      sourceEvidence,
      fieldName: "category",
      flaggedFields: [],
    });

    const brandField = makeTextField({
      raw: cand.brand,
      maxLength: 80,
      baseConfidence: itemConfidence,
      sourceEvidence,
      fieldName: "brand",
      flaggedFields: [],
    });

    const skuField = makeTextField({
      raw: cand.sku,
      maxLength: 64,
      baseConfidence: itemConfidence,
      sourceEvidence,
      fieldName: "sku",
      flaggedFields: [],
    });

    const barcodeField = makeTextField({
      raw: cand.barcode,
      maxLength: 64,
      baseConfidence: itemConfidence,
      sourceEvidence,
      fieldName: "barcode",
      flaggedFields: [],
    });

    const unitField = makeTextField({
      raw: cand.unit,
      maxLength: 40,
      baseConfidence: itemConfidence,
      sourceEvidence,
      fieldName: "unit",
      flaggedFields: [],
    });

    const variantField = makeTextField({
      raw: cand.variant,
      maxLength: 80,
      baseConfidence: itemConfidence,
      sourceEvidence,
      fieldName: "variant",
      flaggedFields: [],
    });

    const packSizeField = makeTextField({
      raw: cand.packSize,
      maxLength: 60,
      baseConfidence: itemConfidence,
      sourceEvidence,
      fieldName: "packSize",
      flaggedFields: [],
    });

    // Monetary & MRP vs Selling-Price disambiguation
    const rawEvidenceText = `${String(cand.rawText ?? "")} ${String(cand.description ?? "")}`;
    const explicitPriceType =
      typeof cand.priceType === "string" &&
      ["selling_price", "mrp", "wholesale_price", "purchase_cost", "unspecified"].includes(
        cand.priceType,
      )
        ? (cand.priceType as ExtractedPriceType)
        : /\bwholesale\b/i.test(rawEvidenceText)
          ? "wholesale_price"
          : /\bpurchase\s*cost\b|\bcost\s*price\b/i.test(rawEvidenceText)
            ? "purchase_cost"
            : /\bmrp\b/i.test(rawEvidenceText)
              ? "mrp"
              : "selling_price";

    const sellingCheck = validateStrictMinorPrice(rawSellingCandidate);
    const mrpCheck = validateStrictMinorPrice(cand.mrpMinor);

    let resolvedSellingMinor = sellingCheck.validMinor;
    let resolvedMrpMinor = mrpCheck.validMinor;
    let sellingReason = sellingCheck.rejectedReason;
    let sellingStatus: FieldVerificationStatus = "extracted";
    let sellingConfidence = itemConfidence;

    const mentionsDualPrices =
      /\bmrp\b/i.test(rawEvidenceText) &&
      /\b(?:offer|sale|selling|our price|sp)\b/i.test(rawEvidenceText);

    if (sellingCheck.rejectedReason) {
      sellingStatus = "ambiguous";
      sellingConfidence = 0;
      flaggedFields.push("sellingPriceMinor");
    } else if (
      explicitPriceType === "mrp" &&
      cand.sellingPriceMinor === undefined &&
      resolvedMrpMinor === null &&
      resolvedSellingMinor !== null
    ) {
      // Price labeled strictly as MRP -> move to mrpMinor & flag selling price for confirmation!
      resolvedMrpMinor = resolvedSellingMinor;
      resolvedSellingMinor = null;
      sellingStatus = "requires_confirmation";
      sellingConfidence = 0;
      sellingReason = "Extracted price is printed MRP; confirm final selling price before saving";
      flaggedFields.push("sellingPriceMinor", "mrpVsSellingPrice");
    } else if (
      (explicitPriceType === "wholesale_price" || explicitPriceType === "purchase_cost") &&
      resolvedSellingMinor !== null
    ) {
      sellingStatus = "ambiguous";
      sellingConfidence = Math.min(0.5, itemConfidence);
      sellingReason = `Extracted price appears to be ${explicitPriceType.replace("_", " ")}, not retail selling price`;
      flaggedFields.push("sellingPriceMinor", "priceType");
    } else if (mentionsDualPrices && resolvedMrpMinor === null) {
      sellingStatus = "ambiguous";
      sellingConfidence = Math.min(0.5, itemConfidence);
      sellingReason = "Both MRP and selling/offer price detected; confirm exact selling price";
      flaggedFields.push("sellingPriceMinor", "mrpVsSellingPrice");
    } else if (resolvedSellingMinor === null) {
      sellingStatus = "missing";
      sellingConfidence = 0;
      sellingReason = "Price not found or illegible; requires manual entry";
      flaggedFields.push("sellingPriceMinor");
    } else if (itemConfidence < 0.7) {
      sellingStatus = "requires_confirmation";
      sellingReason = "Low extraction confidence; verify amount carefully";
      flaggedFields.push("sellingPriceMinor");
    }

    const mrpField = mrpCheck.rejectedReason
      ? {
          value: null,
          status: "ambiguous" as const,
          confidence: 0,
          ...(sourceEvidence ? { sourceEvidence } : {}),
          reason: mrpCheck.rejectedReason,
        }
      : resolvedMrpMinor !== null
        ? {
            value: resolvedMrpMinor,
            status: "extracted" as const,
            confidence: itemConfidence,
            ...(sourceEvidence ? { sourceEvidence } : {}),
          }
        : {
            value: null,
            status: "missing" as const,
            confidence: 0,
            ...(sourceEvidence ? { sourceEvidence } : {}),
          };

    // Currency check: flag non-INR or mismatched currency if detected
    const rawCurrency =
      typeof cand.currencyCode === "string"
        ? cand.currencyCode.trim().toUpperCase()
        : expectedCurrency;
    const itemCurrency = /^[A-Z]{3}$/.test(rawCurrency) ? rawCurrency : expectedCurrency;
    if (itemCurrency !== expectedCurrency) {
      flaggedFields.push("currencyCode");
    }

    const tempItemId = `draft_item_${(params.itemIdOffset ?? 0) + i + 1}`;
    const candidateItem: ExtractedCatalogueDraftItem = {
      tempItemId,
      reviewStatus: "pending_review",
      title: finalTitle,
      description: descriptionField,
      category: categoryField,
      brand: brandField,
      sku: skuField,
      barcode: barcodeField,
      unit: unitField,
      variant: variantField,
      packSize: packSizeField,
      sellingPriceMinor: {
        value: resolvedSellingMinor,
        status: sellingStatus,
        confidence: sellingConfidence,
        ...(sourceEvidence ? { sourceEvidence } : {}),
        ...(sellingReason ? { reason: sellingReason } : {}),
      },
      mrpMinor: mrpField,
      priceType: explicitPriceType,
      currencyCode: itemCurrency,
      isAvailable: {
        value: null,
        status: "requires_confirmation",
        confidence: 0,
        reason: "Confirm live catalogue availability during review",
      },
      attributes: {},
      unconfirmedOrFlaggedFields: Array.from(new Set(flaggedFields)),
      prohibitedClaimsStripped,
      sourceFileIndex: params.sourceFileIndex,
    };

    const validated = ExtractedCatalogueDraftItemSchema.parse(candidateItem);
    normalizedItems.push(validated);
  }

  return normalizedItems;
}
