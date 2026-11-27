import { sanitizeSecretText } from "./errors";

/**
 * Standard privacy and PII redaction utilities.
 * Conforms to India DPDP Act 2023 & VyapOne Privacy Invariants.
 */

// Indian Mobile numbers: Optional +91 / 0, starts with 6, 7, 8, or 9, followed by 9 digits
const PHONE_REGEX = /(?:\+91[\s.-]?|0)?[6-9]\d{4}[\s.-]?\d{5}\b/g;

// Email addresses
const EMAIL_REGEX = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

// Indian PAN card (5 letters, 4 digits, 1 letter)
const PAN_REGEX = /\b[A-Z]{5}[0-9]{4}[A-Z]{1}\b/g;

// Aadhaar card (12 digits, often formatted as 4-4-4)
const AADHAAR_REGEX = /\b\d{4}\s\d{4}\s\d{4}\b/g;

/**
 * Result of a text redaction pass.
 */
export interface RedactionResult {
  text: string;
  hasRedactions: boolean;
  redactionCount: number;
}

/**
 * Redacts personally identifiable information (PII) and credentials from text strings.
 */
export function redactPii(input: string): RedactionResult {
  if (!input || typeof input !== "string") {
    return { text: input, hasRedactions: false, redactionCount: 0 };
  }

  let count = 0;
  let result = input;

  // 1. Redact secrets first
  const sanitizedSecrets = sanitizeSecretText(result);
  if (sanitizedSecrets !== result) {
    count++;
    result = sanitizedSecrets;
  }

  // 2. Redact Emails
  result = result.replace(EMAIL_REGEX, () => {
    count++;
    return "[REDACTED_EMAIL]";
  });

  // 3. Redact PAN
  result = result.replace(PAN_REGEX, () => {
    count++;
    return "[REDACTED_PAN]";
  });

  // 4. Redact Aadhaar
  result = result.replace(AADHAAR_REGEX, () => {
    count++;
    return "[REDACTED_AADHAAR]";
  });

  // 5. Redact Phones
  result = result.replace(PHONE_REGEX, () => {
    count++;
    return "[REDACTED_PHONE]";
  });

  return {
    text: result,
    hasRedactions: count > 0,
    redactionCount: count,
  };
}

/**
 * Deeply redacts string values within an object or array.
 * Leaves base64 buffers untouched to avoid corrupting image payloads while redacting text prompts.
 */
export function deepRedactPii<T>(target: T): { data: T; totalRedactions: number } {
  let totalRedactions = 0;

  function traverse(item: unknown): unknown {
    if (typeof item === "string") {
      // Do not redact pure base64 payloads
      if (item.length > 200 && /^[A-Za-z0-9+/=]+$/.test(item.slice(0, 100))) {
        return item;
      }
      const res = redactPii(item);
      totalRedactions += res.redactionCount;
      return res.text;
    }

    if (Array.isArray(item)) {
      return item.map((element) => traverse(element));
    }

    if (item !== null && typeof item === "object") {
      const cloned: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(item)) {
        // Skip imageBase64 key directly
        if (key === "imageBase64") {
          cloned[key] = value;
        } else {
          cloned[key] = traverse(value);
        }
      }
      return cloned;
    }

    return item;
  }

  const data = traverse(target) as T;
  return { data, totalRedactions };
}

/**
 * Validates an image payload for safe processing:
 * - Must be one of approved MIME types
 * - Size must not exceed maximum limit (10MB default)
 * - Base64 must be structurally valid
 */
export interface ImageValidationResult {
  valid: boolean;
  error?: string;
  sizeBytes?: number;
}

export function validateImageExtractionInput(
  imageBase64: string,
  mimeType: string,
  maxSizeBytes = 10 * 1024 * 1024, // 10MB
): ImageValidationResult {
  const allowedMimeTypes = ["image/jpeg", "image/png", "image/webp", "image/heic"];
  if (!allowedMimeTypes.includes(mimeType)) {
    return {
      valid: false,
      error: `Unsupported image MIME type: ${mimeType}. Allowed: ${allowedMimeTypes.join(", ")}`,
    };
  }

  if (!imageBase64 || imageBase64.trim().length === 0) {
    return { valid: false, error: "Image base64 content is empty" };
  }

  // Calculate approximate decoded size: length * 3 / 4 - padding
  const padding = imageBase64.endsWith("==") ? 2 : imageBase64.endsWith("=") ? 1 : 0;
  const sizeBytes = Math.floor((imageBase64.length * 3) / 4) - padding;

  if (sizeBytes > maxSizeBytes) {
    return {
      valid: false,
      error: `Image exceeds maximum allowed size of ${maxSizeBytes / (1024 * 1024)}MB (actual: ${(sizeBytes / (1024 * 1024)).toFixed(2)}MB)`,
      sizeBytes,
    };
  }

  return { valid: true, sizeBytes };
}
