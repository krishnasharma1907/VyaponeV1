import type { PromptChannel } from "../prompts/types";
import type { EffectiveOrchestratorRole } from "../orchestrator/types";
import { serializeRetrievedMemoryAsUntrustedContext } from "./sanitizer";
import type {
  BusinessMemoryRecord,
  MemoryCategory,
  RetrievedMemoryEntry,
  SafeMemoryRetrievalResult,
  ShopProfilePreferences,
} from "./types";

const STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "what",
  "when",
  "where",
  "how",
  "are",
  "you",
  "our",
  "can",
  "your",
  "from",
  "have",
  "has",
  "about",
  "please",
  "hai",
  "kya",
  "kaise",
  "mein",
  "aur",
  "karo",
  "batao",
]);

const CUSTOMER_SAFE_CATEGORIES = new Set<MemoryCategory>([
  "shop_profile",
  "brand_preference",
  "business_policy",
  "terminology",
  "website_preference",
]);

export interface AuthoritativeBusinessFactsSnapshot {
  readonly businessName?: string | null;
  readonly city?: string | null;
  readonly preferredLanguage?: string | null;
  readonly gstRegistered?: boolean | null;
  readonly currencyCode?: string | null;
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\u0900-\u097f]+/g, " ")
    .split(/\s+/)
    .filter((tok) => tok.length >= 2 && !STOP_WORDS.has(tok));
}

function isConflictingWithAuthoritativeDb(
  memory: BusinessMemoryRecord,
  dbFacts?: AuthoritativeBusinessFactsSnapshot,
): boolean {
  if (memory.conflictWithMemoryIds && memory.conflictWithMemoryIds.length > 0) {
    return true;
  }
  if (!dbFacts) return false;

  const key = memory.factKey.toLowerCase();
  const valLower = memory.valueText.toLowerCase();

  if (key === "city" && dbFacts.city) {
    return !valLower.includes(dbFacts.city.trim().toLowerCase());
  }
  if ((key === "business_name" || key === "trade_name") && dbFacts.businessName) {
    return !valLower.includes(dbFacts.businessName.trim().toLowerCase());
  }
  if (key === "preferred_language" && dbFacts.preferredLanguage) {
    return !valLower.includes(dbFacts.preferredLanguage.trim().toLowerCase());
  }
  if (key === "gst_registered" && typeof dbFacts.gstRegistered === "boolean") {
    if (dbFacts.gstRegistered && /\b(unregistered|not gst|no gst)\b/i.test(valLower)) {
      return true;
    }
    if (!dbFacts.gstRegistered && /\b(gst registered|regular gst)\b/i.test(valLower)) {
      return true;
    }
  }
  return false;
}

/**
 * Pure, deterministic filtering, precedence evaluation, ranking, and bounding
 * over tenant-scoped memory records. Never elevates unverified/expired/deleted
 * entries or allows memories to override authoritative DB truth.
 */
export function retrieveRelevantMemories(params: {
  workspaceId: string;
  businessId: string;
  businessName: string;
  channel: PromptChannel;
  effectiveRole: EffectiveOrchestratorRole;
  query: string;
  shopProfile: ShopProfilePreferences | null;
  candidates: readonly BusinessMemoryRecord[];
  authoritativeBusiness?: AuthoritativeBusinessFactsSnapshot;
  maxItems: number;
  maxChars: number;
  nowMs?: number;
}): SafeMemoryRetrievalResult {
  const nowMs = params.nowMs ?? Date.now();
  const isCustomerScoped =
    params.channel === "whatsapp_customer" || params.effectiveRole === "customer";
  const queryTokens = tokenize(params.query);

  let excludedPendingOrIneligibleCount = 0;
  let excludedStaleOrConflictingCount = 0;

  const scored: Array<{ record: BusinessMemoryRecord; score: number }> = [];

  for (const record of params.candidates) {
    if (record.workspaceId !== params.workspaceId || record.businessId !== params.businessId) {
      excludedPendingOrIneligibleCount += 1;
      continue;
    }

    if (record.lifecycleStatus !== "active") {
      excludedPendingOrIneligibleCount += 1;
      continue;
    }

    if (record.expiresAt) {
      const expMs = Date.parse(record.expiresAt);
      if (Number.isFinite(expMs) && expMs <= nowMs) {
        excludedStaleOrConflictingCount += 1;
        continue;
      }
    }

    // Never allow unverified, rejected, or unconfirmed AI/temporary assumptions into context
    if (record.verificationStatus !== "verified") {
      excludedPendingOrIneligibleCount += 1;
      continue;
    }

    if (
      (record.provenance === "ai_inferred" || record.provenance === "temporary_context") &&
      (record.approvalSource !== "explicit_user_ui" || !record.approvedByUserId)
    ) {
      excludedPendingOrIneligibleCount += 1;
      continue;
    }

    if (isCustomerScoped && !CUSTOMER_SAFE_CATEGORIES.has(record.category)) {
      excludedPendingOrIneligibleCount += 1;
      continue;
    }

    if (isConflictingWithAuthoritativeDb(record, params.authoritativeBusiness)) {
      excludedStaleOrConflictingCount += 1;
      continue;
    }

    const haystackTokens = new Set([
      ...tokenize(record.factKey.replace(/_/g, " ")),
      ...tokenize(record.label),
      ...tokenize(record.valueText),
      ...(record.tags ? record.tags.flatMap((t) => tokenize(t)) : []),
    ]);

    let overlapCount = 0;
    for (const q of queryTokens) {
      if (haystackTokens.has(q)) {
        overlapCount += 1;
      }
    }

    // Avoid stuffing irrelevant memories merely to fill context
    if (queryTokens.length > 0 && overlapCount === 0) {
      continue;
    }
    if (queryTokens.length === 0 && record.category !== "business_policy") {
      continue;
    }

    let score = overlapCount * 10;
    if (record.provenance === "explicit_user_confirmed") score += 4;
    else if (record.provenance === "confirmed_db") score += 3;
    else if (record.provenance === "nightly_job") score += 2;

    const updatedMs = Date.parse(record.lastVerifiedAt ?? record.updatedAt);
    if (Number.isFinite(updatedMs)) {
      const ageDays = Math.max(0, (nowMs - updatedMs) / (1000 * 60 * 60 * 24));
      if (ageDays <= 7) score += 2;
      else if (ageDays <= 30) score += 1;
    }

    scored.push({ record, score });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return (b.record.lastVerifiedAt ?? b.record.updatedAt).localeCompare(
      a.record.lastVerifiedAt ?? a.record.updatedAt,
    );
  });

  // Bound result count and redact/fence safely
  const selected = scored.slice(0, params.maxItems);

  const items: RetrievedMemoryEntry[] = selected.map((s) => ({
    category: s.record.category,
    factKey: s.record.factKey,
    label: s.record.label,
    valueText: s.record.valueText,
    provenance: s.record.provenance,
    relevanceScore: s.score,
    lastVerifiedAt: s.record.lastVerifiedAt ?? null,
  }));

  // Also include customer-safe or owner-safe ShopProfile preference summary inside fenced block if non-empty and relevant
  const profileSnippets: Array<{
    category: string;
    label: string;
    valueText: string;
    provenance: string;
  }> = [];

  if (params.shopProfile) {
    if (params.shopProfile.preferredTone) {
      profileSnippets.push({
        category: "shop_profile",
        label: "Communication Tone",
        valueText: params.shopProfile.preferredTone,
        provenance: "explicit_user_confirmed",
      });
    }
    if (params.shopProfile.deliveryAreaSummary) {
      profileSnippets.push({
        category: "shop_profile",
        label: "Delivery Area",
        valueText: params.shopProfile.deliveryAreaSummary,
        provenance: "explicit_user_confirmed",
      });
    }
    if (params.shopProfile.paymentMethodsNote) {
      profileSnippets.push({
        category: "shop_profile",
        label: "Payment Policy Note",
        valueText: params.shopProfile.paymentMethodsNote,
        provenance: "explicit_user_confirmed",
      });
    }
    if (params.shopProfile.keyPolicies) {
      profileSnippets.push({
        category: "shop_profile",
        label: "Store Policies",
        valueText: params.shopProfile.keyPolicies,
        provenance: "explicit_user_confirmed",
      });
    }
    if (!isCustomerScoped && params.shopProfile.websiteDesignPreference) {
      profileSnippets.push({
        category: "shop_profile",
        label: "Website Preference",
        valueText: params.shopProfile.websiteDesignPreference,
        provenance: "explicit_user_confirmed",
      });
    }
  }

  const combinedForSerialization = [
    ...profileSnippets,
    ...items.map((item) => ({
      category: item.category,
      label: item.label,
      valueText: item.valueText,
      provenance: item.provenance,
    })),
  ];

  const serialized = serializeRetrievedMemoryAsUntrustedContext({
    businessName: params.businessName,
    entries: combinedForSerialization,
    maxChars: params.maxChars,
  });

  return {
    businessId: params.businessId,
    workspaceId: params.workspaceId,
    channel: params.channel,
    effectiveRole: params.effectiveRole,
    shopProfile: params.shopProfile,
    items,
    excludedStaleOrConflictingCount,
    excludedPendingOrIneligibleCount,
    totalChars: serialized.totalChars,
    fencedMemoryBlock: serialized.fencedBlock || null,
    precedenceNotice:
      "Use verified business memory strictly for store preferences and prior context. Authoritative live catalogue prices, stock quantities, and statutory GST/HSN rules must always be read via VyapOne tools/database.",
    fallbackUsed: false,
  };
}
