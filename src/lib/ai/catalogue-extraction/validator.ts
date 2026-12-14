import {
  MediaValidationError,
  detectMimeType,
  extractImageDimensions,
  sanitizeFilename,
} from "@/lib/media/validation";
import { deepRedactPii } from "../privacy";
import { sanitizeContextVariable } from "../prompts/sanitizer";
import { sanitizeSecretText } from "../errors";
import {
  ALL_SUPPORTED_EXTRACTION_MIMES,
  MAX_EXTRACTION_FILE_BYTES,
  MAX_EXTRACTION_IMAGE_HEIGHT,
  MAX_EXTRACTION_IMAGE_WIDTH,
  MAX_EXTRACTION_PDF_PAGES,
  type SupportedExtractionMime,
} from "./types";

export class CatalogueInputValidationError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, statusCode: number, message: string) {
    super(message);
    this.name = "CatalogueInputValidationError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface ValidatedExtractionSource {
  readonly sourceIndex: number;
  readonly mediaId?: string;
  readonly sanitizedFilename: string;
  readonly detectedMimeType: SupportedExtractionMime;
  readonly kind: "image" | "document";
  readonly sizeBytes: number;
  readonly bytes: Uint8Array;
  readonly base64Content: string;
  readonly width?: number;
  readonly height?: number;
  readonly pageCount?: number;
  readonly extractedDocumentText?: string;
}

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * Decodes Base64 safely using Web-standard `atob` (Cloudflare Workers compatible).
 * Rejects malformed characters, data-URI headers, and zero-byte payloads.
 */
export function decodeStrictBase64(rawBase64: string): Uint8Array {
  if (!rawBase64 || typeof rawBase64 !== "string") {
    throw new CatalogueInputValidationError("EMPTY_FILE", 400, "File content cannot be empty");
  }

  const trimmed = rawBase64.replace(/\s+/g, "");
  if (trimmed.length === 0) {
    throw new CatalogueInputValidationError("EMPTY_FILE", 400, "File content cannot be empty");
  }

  if (trimmed.startsWith("data:")) {
    throw new CatalogueInputValidationError(
      "INVALID_ENCODING",
      400,
      "Pass raw base64 bytes rather than a data URL prefix",
    );
  }

  if (trimmed.length % 4 !== 0 || !BASE64_PATTERN.test(trimmed)) {
    throw new CatalogueInputValidationError(
      "CORRUPT_FILE",
      400,
      "Malformed base64 encoding detected",
    );
  }

  // Guard size BEFORE allocating decoded byte buffer
  const padding = trimmed.endsWith("==") ? 2 : trimmed.endsWith("=") ? 1 : 0;
  const estimatedBytes = Math.floor((trimmed.length * 3) / 4) - padding;
  if (estimatedBytes <= 0) {
    throw new CatalogueInputValidationError("EMPTY_FILE", 400, "Decoded file cannot be empty");
  }
  if (estimatedBytes > MAX_EXTRACTION_FILE_BYTES) {
    throw new CatalogueInputValidationError(
      "FILE_TOO_LARGE",
      413,
      `File exceeds maximum permitted limit of ${MAX_EXTRACTION_FILE_BYTES / (1024 * 1024)} MB`,
    );
  }

  let binary: string;
  try {
    binary = atob(trimmed);
  } catch {
    throw new CatalogueInputValidationError(
      "CORRUPT_FILE",
      400,
      "Unable to decode base64 file bytes",
    );
  }

  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function encodeBytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 8192;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

/**
 * Inspects ISO BMFF `ftyp` signature for HEIC/HEIF files (`heic`, `heix`, `mif1`).
 */
export function isHeicSignature(bytes: Uint8Array): boolean {
  if (bytes.length < 12) {
    return false;
  }
  const boxType = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
  if (boxType !== "ftyp") {
    return false;
  }
  const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
  return brand === "heic" || brand === "heix" || brand === "mif1" || brand === "hevc";
}

/**
 * Inspects PDF bytes in pure TypeScript:
 * - Verifies `%PDF-` signature and structural markers
 * - Estimates page count conservatively, rejecting 0-page/corrupt or > MAX_EXTRACTION_PDF_PAGES
 * - Extracts sanitized readable text literals safely (never executes embedded PDF JS/actions)
 */
export function inspectPdfDocument(bytes: Uint8Array): {
  pageCount: number;
  extractedText: string;
} {
  if (bytes.length < 32) {
    throw new CatalogueInputValidationError(
      "CORRUPT_FILE",
      400,
      "PDF file is truncated or corrupt",
    );
  }

  const header = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3], bytes[4]);
  if (header !== "%PDF-") {
    throw new CatalogueInputValidationError(
      "TYPE_MISMATCH",
      400,
      "File does not have a valid %PDF- file signature",
    );
  }

  const decoded = new TextDecoder("latin1").decode(bytes);
  if (!decoded.includes("%%EOF") && !/\/Type\s*\/Page\b/.test(decoded)) {
    throw new CatalogueInputValidationError(
      "CORRUPT_FILE",
      400,
      "PDF lacks valid page objects or EOF trailer",
    );
  }

  // Reject PDFs carrying active JavaScript or Launch actions
  if (/\/(?:JavaScript|JS|Launch)\b/.test(decoded)) {
    throw new CatalogueInputValidationError(
      "UNSAFE_DOCUMENT_CONTENT",
      400,
      "PDF contains disallowed embedded scripting or launch actions",
    );
  }

  const pageMatches = decoded.match(/\/Type\s*\/Page\b(?!s)/g);
  let pageCount = pageMatches ? pageMatches.length : 0;

  if (pageCount === 0) {
    const countMatch = decoded.match(/\/Type\s*\/Pages[\s\S]{0,200}?\/Count\s+(\d+)/);
    if (countMatch?.[1]) {
      pageCount = Number.parseInt(countMatch[1], 10);
    }
  }

  if (!Number.isFinite(pageCount) || pageCount <= 0) {
    throw new CatalogueInputValidationError(
      "INVALID_PAGE_COUNT",
      400,
      "PDF document contains zero valid pages or unreadable page tree",
    );
  }

  if (pageCount > MAX_EXTRACTION_PDF_PAGES) {
    throw new CatalogueInputValidationError(
      "PAGE_COUNT_EXCEEDED",
      400,
      `PDF has ${pageCount} pages; maximum permitted per extraction is ${MAX_EXTRACTION_PDF_PAGES}`,
    );
  }

  // Extract ASCII parenthesized text strings used in text operators `(Item 100) Tj`
  const extractedLiterals: string[] = [];
  const literalRegex = /\(([^()\\]{2,200})\)\s*(?:Tj|TJ|')/g;
  let match: RegExpExecArray | null;
  while ((match = literalRegex.exec(decoded)) !== null && extractedLiterals.length < 150) {
    if (match[1]) {
      extractedLiterals.push(match[1]);
    }
  }

  const combinedText = sanitizeContextVariable(
    deepRedactPii(sanitizeSecretText(extractedLiterals.join("\n"))).data,
    6000,
    { redactPersonalData: true },
  );

  return {
    pageCount,
    extractedText: combinedText,
  };
}

/**
 * Inspects UTF-8 CSV uploads safely and blocks disguised HTML/script payloads.
 */
export function inspectCsvDocument(bytes: Uint8Array): string {
  if (bytes.length === 0) {
    throw new CatalogueInputValidationError("EMPTY_FILE", 400, "CSV document cannot be empty");
  }

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new CatalogueInputValidationError(
      "CORRUPT_FILE",
      400,
      "CSV document is not valid UTF-8 text",
    );
  }

  if (/<\s*(?:script|html|iframe|svg)\b/i.test(text.slice(0, 2048))) {
    throw new CatalogueInputValidationError(
      "UNSAFE_DOCUMENT_CONTENT",
      400,
      "Uploaded CSV contains disallowed HTML or script tags",
    );
  }

  const clean = sanitizeContextVariable(deepRedactPii(sanitizeSecretText(text)).data, 6000, {
    redactPersonalData: true,
  });
  if (!clean.trim()) {
    throw new CatalogueInputValidationError("EMPTY_FILE", 400, "CSV document contains no rows");
  }
  return clean;
}

/**
 * Validates raw file bytes against magic signatures, declared MIME consistency,
 * size bounds, image dimensions, and PDF page limits.
 * Never trusts client-provided MIME type alone.
 */
export function validateExtractionBytes(params: {
  sourceIndex: number;
  mediaId?: string;
  filename: string;
  declaredMimeType: string;
  bytes: Uint8Array;
  base64Content?: string;
}): ValidatedExtractionSource {
  const { sourceIndex, mediaId, filename, declaredMimeType, bytes } = params;
  const normalizedDeclared = declaredMimeType.toLowerCase().trim();

  if (bytes.length === 0) {
    throw new CatalogueInputValidationError("EMPTY_FILE", 400, "Uploaded file cannot be empty");
  }

  if (bytes.length > MAX_EXTRACTION_FILE_BYTES) {
    throw new CatalogueInputValidationError(
      "FILE_TOO_LARGE",
      413,
      `File exceeds maximum size of ${MAX_EXTRACTION_FILE_BYTES / (1024 * 1024)} MB`,
    );
  }

  let sanitizedFilename: string;
  try {
    sanitizedFilename = sanitizeFilename(filename);
  } catch (err) {
    throw new CatalogueInputValidationError(
      "INVALID_FILENAME",
      400,
      err instanceof MediaValidationError ? err.message : "Invalid filename",
    );
  }

  // Reject executable signatures (MZ / ELF / Mach-O) explicitly
  if (
    (bytes.length >= 2 && bytes[0] === 0x4d && bytes[1] === 0x5a) ||
    (bytes.length >= 4 &&
      bytes[0] === 0x7f &&
      bytes[1] === 0x45 &&
      bytes[2] === 0x4c &&
      bytes[3] === 0x46)
  ) {
    throw new CatalogueInputValidationError(
      "UNSAFE_DOCUMENT_CONTENT",
      400,
      "Executable binary content is strictly forbidden",
    );
  }

  let detected = detectMimeType(bytes);
  if (!detected && isHeicSignature(bytes)) {
    detected = "image/heic";
  }

  if (!detected && normalizedDeclared === "text/csv") {
    const csvText = inspectCsvDocument(bytes);
    return {
      sourceIndex,
      mediaId,
      sanitizedFilename,
      detectedMimeType: "text/csv",
      kind: "document",
      sizeBytes: bytes.length,
      bytes,
      base64Content: params.base64Content ?? encodeBytesToBase64(bytes),
      extractedDocumentText: csvText,
    };
  }

  if (!detected) {
    throw new CatalogueInputValidationError(
      "UNSUPPORTED_TYPE",
      400,
      "Unable to verify file signature; format is corrupt or unsupported",
    );
  }

  if (detected !== normalizedDeclared) {
    throw new CatalogueInputValidationError(
      "TYPE_MISMATCH",
      400,
      `MIME spoofing rejected: detected '${detected}' does not match declared '${normalizedDeclared}'`,
    );
  }

  if (!(ALL_SUPPORTED_EXTRACTION_MIMES as readonly string[]).includes(detected)) {
    throw new CatalogueInputValidationError(
      "UNSUPPORTED_TYPE",
      400,
      `Format '${detected}' is not supported for catalogue extraction`,
    );
  }

  const typedMime = detected as SupportedExtractionMime;
  const base64Content = params.base64Content ?? encodeBytesToBase64(bytes);

  if (typedMime === "application/pdf") {
    const pdfMeta = inspectPdfDocument(bytes);
    return {
      sourceIndex,
      mediaId,
      sanitizedFilename,
      detectedMimeType: "application/pdf",
      kind: "document",
      sizeBytes: bytes.length,
      bytes,
      base64Content,
      pageCount: pdfMeta.pageCount,
      extractedDocumentText: pdfMeta.extractedText,
    };
  }

  if (typedMime === "text/csv") {
    const csvText = inspectCsvDocument(bytes);
    return {
      sourceIndex,
      mediaId,
      sanitizedFilename,
      detectedMimeType: "text/csv",
      kind: "document",
      sizeBytes: bytes.length,
      bytes,
      base64Content,
      extractedDocumentText: csvText,
    };
  }

  // Image path (PNG / JPEG / WebP / HEIC)
  let width: number | undefined;
  let height: number | undefined;

  if (typedMime !== "image/heic") {
    const dims = extractImageDimensions(bytes, typedMime);
    if (!dims || dims.width <= 0 || dims.height <= 0) {
      throw new CatalogueInputValidationError(
        "CORRUPT_FILE",
        400,
        `Corrupt ${typedMime} header: unable to extract valid image dimensions`,
      );
    }
    if (dims.width > MAX_EXTRACTION_IMAGE_WIDTH || dims.height > MAX_EXTRACTION_IMAGE_HEIGHT) {
      throw new CatalogueInputValidationError(
        "DIMENSIONS_EXCEEDED",
        413,
        `Image dimensions ${dims.width}x${dims.height} exceed ${MAX_EXTRACTION_IMAGE_WIDTH}x${MAX_EXTRACTION_IMAGE_HEIGHT}`,
      );
    }
    width = dims.width;
    height = dims.height;
  }

  return {
    sourceIndex,
    mediaId,
    sanitizedFilename,
    detectedMimeType: typedMime,
    kind: "image",
    sizeBytes: bytes.length,
    bytes,
    base64Content,
    width,
    height,
  };
}
