import { sanitizeSecretText } from "../errors";
import { redactPii } from "../privacy";
import { fenceUntrustedContent, sanitizeContextVariable } from "../prompts/sanitizer";
import { MAX_TOOL_OUTPUT_CHARS } from "./types";

/**
 * Masks an Indian/international phone number preserving at most the last 4 digits.
 * Example: "+919876543210" -> "+91 ******3210"
 */
export function maskPhoneNumber(rawPhone: string | null | undefined): string {
  if (!rawPhone || typeof rawPhone !== "string") {
    return "[REDACTED]";
  }
  const digits = rawPhone.replace(/\D/g, "");
  if (digits.length < 4) {
    return "[REDACTED]";
  }
  const last4 = digits.slice(-4);
  if (rawPhone.trim().startsWith("+91") || (digits.length === 12 && digits.startsWith("91"))) {
    return `+91 ******${last4}`;
  }
  return `******${last4}`;
}

/**
 * Masks an email address preserving first character and domain cleanly.
 * Example: "rahul.sharma@example.com" -> "r*****@example.com"
 */
export function maskEmailAddress(rawEmail: string | null | undefined): string | null {
  if (!rawEmail || typeof rawEmail !== "string") {
    return null;
  }
  const trimmed = rawEmail.trim();
  const atIndex = trimmed.indexOf("@");
  if (atIndex <= 0) {
    return "[REDACTED_EMAIL]";
  }
  const firstChar = trimmed.slice(0, 1);
  const domain = trimmed.slice(atIndex + 1);
  return `${firstChar}*****@${domain}`;
}

/**
 * Escapes PostgreSQL LIKE / ILIKE wildcards (`%`, `_`, `\`) and PostgREST filter delimiters
 * so untrusted search terms cannot broaden pattern scans or corrupt `.or()` filter syntax.
 */
export function sanitizeSearchQuery(rawQuery: string, maxLength = 80): string {
  return rawQuery
    .replace(/\\/g, "\\\\")
    .replace(/%/g, "\\%")
    .replace(/_/g, "\\_")
    .replace(/[,()]/g, " ")
    .trim()
    .slice(0, maxLength);
}

/**
 * Deeply sanitizes all string fields in a retrieved DB/service tool result:
 * - Scrubs leaked secrets (`sk-ant-`, `AIzaSy`, Bearer tokens)
 * - Redacts unintended PII inside free-text descriptions/notes
 * - Escapes XML delimiter breakouts (`</document>`, `<system>`)
 */
export function sanitizeToolOutputObject<T>(value: T): T {
  function walk(node: unknown): unknown {
    if (typeof node === "string") {
      const noSecrets = sanitizeSecretText(node);
      const noPii = redactPii(noSecrets).text;
      return sanitizeContextVariable(noPii, 1000, { redactPersonalData: false });
    }
    if (Array.isArray(node)) {
      return node.map((item) => walk(item));
    }
    if (node !== null && typeof node === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node)) {
        // Keep intentionally masked phone/email outputs untouched when already masked
        if (k === "maskedPhone" || k === "phoneMasked" || k === "maskedEmail") {
          out[k] = typeof v === "string" ? sanitizeSecretText(v) : v;
        } else {
          out[k] = walk(v);
        }
      }
      return out;
    }
    return node;
  }

  return walk(value) as T;
}

/**
 * Serializes a validated, sanitized tool output inside an explicit <document> untrusted-data
 * fence with a hard character ceiling so prompt-injection text in shop data cannot override Vya.
 */
export function serializeFencedToolResult(toolName: string, data: unknown): string {
  const json = JSON.stringify(data);
  const bounded =
    json.length > MAX_TOOL_OUTPUT_CHARS
      ? `${json.slice(0, MAX_TOOL_OUTPUT_CHARS)}...[truncated]`
      : json;
  return fenceUntrustedContent("document", `[ToolResult:${toolName}] ${bounded}`, {
    redactPersonalData: false,
  });
}
