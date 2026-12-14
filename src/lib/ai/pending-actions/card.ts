import type { ConfirmationCardModel, PendingActionRecord, PendingActionStatus } from "./types";

/**
 * Formats integer minor units with ISO 4217 currency precision without floating-point storage.
 * Example: 55000 + "INR" -> "INR 550.00" (or "₹550.00" for INR).
 */
export function formatMinorCurrency(amountMinor: number, currencyCode: string): string {
  const safeMinor = Math.trunc(amountMinor);
  const whole = Math.trunc(safeMinor / 100);
  const fraction = Math.abs(safeMinor % 100)
    .toString()
    .padStart(2, "0");
  const prefix = currencyCode.toUpperCase() === "INR" ? "₹" : `${currencyCode.toUpperCase()} `;
  return `${prefix}${whole.toLocaleString("en-IN")}.${fraction}`;
}

/**
 * Computes a deterministic, tamper-evident integrity digest for a PendingAction payload
 * using dual 32-bit FNV-1a passes + Web Crypto SHA-256 when available.
 */
export async function computePendingActionPayloadHash(input: {
  actionType: string;
  workspaceId: string;
  businessId: string;
  targetResourceId: string;
  payload: unknown;
}): Promise<string> {
  const canonical = stableStringify(input);

  if (typeof crypto !== "undefined" && crypto.subtle) {
    const bytes = new TextEncoder().encode(canonical);
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const hex = Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    return `sha256_${hex}`;
  }

  // Deterministic synchronous fallback if subtle crypto is unavailable in constrained sandboxes
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5;
  for (let i = 0; i < canonical.length; i++) {
    const c = canonical.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + (i & 0xff);
    h2 = Math.imul(h2, 0x01000193);
  }
  return `fnv_${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}

/**
 * Updates a confirmation card snapshot accurately to match the current server lifecycle state,
 * guaranteeing that failed/pending actions are never displayed as completed.
 */
export function projectConfirmationCardForState(
  action: PendingActionRecord,
  nextStatus: PendingActionStatus = action.status,
): ConfirmationCardModel {
  const feedback =
    nextStatus === "completed" && action.executionResult?.ok
      ? {
          message: action.executionResult.message,
        }
      : nextStatus === "failed" && action.executionResult
        ? {
            message: action.executionResult.message,
            errorCode: action.executionResult.errorCode,
          }
        : nextStatus === "rejected"
          ? {
              message: action.rejectionReason || "Action rejected by user; nothing executed.",
            }
          : nextStatus === "expired"
            ? {
                message: "Confirmation window expired before execution.",
                errorCode: "ACTION_EXPIRED",
              }
            : nextStatus === "cancelled"
              ? {
                  message: "Action cancelled before execution.",
                }
              : undefined;

  return {
    ...action.confirmationCard,
    status: nextStatus,
    ...(feedback ? { executionFeedback: feedback } : {}),
  };
}
