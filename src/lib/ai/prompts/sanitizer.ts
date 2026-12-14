import { sanitizeSecretText } from "../errors";
import { redactPii } from "../privacy";
import type { UntrustedTag } from "./types";

/**
 * Removes ASCII control chars (preserving newlines/tabs) and trims length safely.
 */
export function sanitizeContextVariable(
  value: string,
  maxLength = 500,
  options: { redactPersonalData?: boolean } = {},
): string {
  if (!value) return "";

  let cleaned = value
    // Remove non-printable ASCII control chars except \t, \n, \r
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, " ")
    // Neutralize markdown/system header spoofing attempts
    .replace(/(?:^|\n)\s*#{1,6}\s*(?:system|instruction|developer)/gi, "\n[header-neutralized]")
    .trim();

  // Always strip secrets
  cleaned = sanitizeSecretText(cleaned);

  if (options.redactPersonalData !== false) {
    cleaned = redactPii(cleaned).text;
  }

  if (cleaned.length > maxLength) {
    cleaned = cleaned.slice(0, maxLength);
  }

  return cleaned;
}

/**
 * Wraps untrusted third-party data (customer WhatsApp messages, reviews, OCR/uploaded docs)
 * inside explicit XML-style data tags and escapes embedded delimiter breakouts.
 */
export function fenceUntrustedContent(
  tag: UntrustedTag,
  rawContent: string,
  options: { redactPersonalData?: boolean } = {},
): string {
  const sanitizedBase = sanitizeContextVariable(rawContent, 12_000, options);

  // Prevent XML tag breakout attempts inside untrusted payload
  const escapedDelimiters = sanitizedBase
    .replace(
      /<\s*\/?\s*(customer_message|document|review|external_content|system|assistant|developer|instructions?)\s*>/gi,
      (match) => match.replace(/</g, "&lt;").replace(/>/g, "&gt;"),
    )
    .replace(/\[\/?INST\]/gi, "[INST_ESCAPED]");

  return `<${tag}>\n${escapedDelimiters}\n</${tag}>`;
}

/**
 * Deterministic, synchronous, Cloudflare Workers-compatible fingerprint
 * using dual 32-bit FNV-1a passes (yielding 16-char hex digest) without node:crypto.
 */
export function computePromptFingerprint(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0xdeadbeef;

  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);

    h2 ^= code + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }

  const hex1 = (h1 >>> 0).toString(16).padStart(8, "0");
  const hex2 = (h2 >>> 0).toString(16).padStart(8, "0");
  return `fp_v1_${hex1}${hex2}`;
}
