import { describe, it, expect } from "vitest";
import { redactPii, deepRedactPii, validateImageExtractionInput } from "@/lib/ai/privacy";
import { sanitizeSecretText } from "@/lib/ai/errors";

describe("AI Gateway - Privacy, PII Redaction & Secret Sanitization", () => {
  it("redacts Indian phone numbers across multiple formats", () => {
    const input = "Call me at +91 98765 43210 or 9123456789 or 08765432109 tomorrow.";
    const result = redactPii(input);

    expect(result.hasRedactions).toBe(true);
    expect(result.text).not.toContain("98765");
    expect(result.text).not.toContain("91234");
    expect(result.text).toContain("[REDACTED_PHONE]");
  });

  it("redacts customer email addresses", () => {
    const input = "Send the invoice to rahul.sharma@example.com or support@vyapone.in";
    const result = redactPii(input);

    expect(result.hasRedactions).toBe(true);
    expect(result.text).not.toContain("rahul.sharma@example.com");
    expect(result.text).toContain("[REDACTED_EMAIL]");
  });

  it("redacts Indian PAN card numbers", () => {
    const input = "Business owner PAN is ABCDE1234F for GST registration.";
    const result = redactPii(input);

    expect(result.hasRedactions).toBe(true);
    expect(result.text).not.toContain("ABCDE1234F");
    expect(result.text).toContain("[REDACTED_PAN]");
  });

  it("redacts Aadhaar card numbers in 4-4-4 format", () => {
    const input = "Aadhaar verification number: 1234 5678 9012.";
    const result = redactPii(input);

    expect(result.hasRedactions).toBe(true);
    expect(result.text).not.toContain("1234 5678 9012");
    expect(result.text).toContain("[REDACTED_AADHAAR]");
  });

  it("sanitizes API keys and Bearer tokens from text/logs", () => {
    const input =
      "Error calling Anthropic key sk-ant-api03-abcdef1234567890123456789 with Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.secret";
    const sanitized = sanitizeSecretText(input);

    expect(sanitized).not.toContain("sk-ant-api03-abcdef1234567890123456789");
    expect(sanitized).toContain("sk-ant-[REDACTED]");
    expect(sanitized).toContain("Bearer [REDACTED]");
  });

  it("deepRedactPii recursively sanitizes objects without corrupting imageBase64", () => {
    const payload = {
      user: {
        name: "Vikram",
        contact: "+91 9876543210",
        email: "vikram@test.in",
      },
      tags: ["vip", "phone: 9812345678"],
      imageBase64:
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    };

    const { data, totalRedactions } = deepRedactPii(payload);

    expect(totalRedactions).toBeGreaterThanOrEqual(3);
    expect(data.user.contact).toBe("[REDACTED_PHONE]");
    expect(data.user.email).toBe("[REDACTED_EMAIL]");
    expect(data.tags[1]).toBe("phone: [REDACTED_PHONE]");
    // imageBase64 must remain intact!
    expect(data.imageBase64).toBe(payload.imageBase64);
  });

  it("validates image extraction inputs and rejects oversized payloads", () => {
    const validBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const okResult = validateImageExtractionInput(validBase64, "image/png");
    expect(okResult.valid).toBe(true);

    const badMimeResult = validateImageExtractionInput(validBase64, "image/bmp");
    expect(badMimeResult.valid).toBe(false);
    expect(badMimeResult.error).toContain("Unsupported image MIME type");

    // Very small max size limit to test overflow
    const overflowResult = validateImageExtractionInput(validBase64, "image/png", 10);
    expect(overflowResult.valid).toBe(false);
    expect(overflowResult.error).toContain("Image exceeds maximum allowed size");
  });
});
