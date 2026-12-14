import {
  FindCustomerInputSchema,
  FindCustomerOutputSchema,
  GetBusinessProfileInputSchema,
  GetBusinessProfileOutputSchema,
  GetBusinessTimingsInputSchema,
  GetBusinessTimingsOutputSchema,
  GetSalesSummaryInputSchema,
  GetSalesSummaryOutputSchema,
  LookupCustomerSafeInfoInputSchema,
  LookupCustomerSafeInfoOutputSchema,
  SearchCatalogueInputSchema,
  SearchCatalogueOutputSchema,
  type ReadOnlyToolDefinition,
  type ReadOnlyToolName,
} from "./types";

/**
 * Authoritative Vya Read-Only Tool Definitions (`VO-053`).
 * Strictly decoupled from database execution handlers.
 * Notice: No mutation, billing, write, or WhatsApp-send tools exist in this module.
 */
export const READ_ONLY_TOOL_DEFINITIONS: Record<ReadOnlyToolName, ReadOnlyToolDefinition> = {
  get_business_profile: {
    name: "get_business_profile",
    description:
      "Retrieve the authorized business profile, trade name, category, currency, timings, locations, and enabled modules.",
    classification: "read_only",
    allowedRoles: ["owner", "reseller", "manager", "cashier", "staff", "customer"],
    allowedChannels: ["app", "whatsapp_owner", "whatsapp_customer", "voice"],
    requiredPermission: "business:view",
    timeoutMs: 5_000,
    inputSchema: GetBusinessProfileInputSchema,
    outputSchema: GetBusinessProfileOutputSchema,
    inputSchemaJson: {
      type: "object",
      properties: {
        includeLocations: { type: "boolean", default: true },
        includeEnabledServices: { type: "boolean", default: true },
      },
      additionalProperties: false,
    },
  },

  get_business_timings: {
    name: "get_business_timings",
    description: "Retrieve opening timings, timezone, and branch locations for this business.",
    classification: "read_only",
    allowedRoles: ["owner", "reseller", "manager", "cashier", "staff", "customer"],
    allowedChannels: ["app", "whatsapp_owner", "whatsapp_customer", "voice"],
    requiredPermission: "business:view",
    timeoutMs: 4_000,
    inputSchema: GetBusinessTimingsInputSchema,
    outputSchema: GetBusinessTimingsOutputSchema,
    inputSchemaJson: {
      type: "object",
      properties: {
        locationId: { type: "string", format: "uuid" },
      },
      additionalProperties: false,
    },
  },

  search_catalogue: {
    name: "search_catalogue",
    description:
      "Search products and services in this business's catalogue with pagination and server-side prices.",
    classification: "read_only",
    allowedRoles: ["owner", "reseller", "manager", "cashier", "staff", "customer"],
    allowedChannels: ["app", "whatsapp_owner", "whatsapp_customer", "voice"],
    requiredPermission: "business:view",
    timeoutMs: 5_000,
    inputSchema: SearchCatalogueInputSchema,
    outputSchema: SearchCatalogueOutputSchema,
    inputSchemaJson: {
      type: "object",
      properties: {
        query: { type: "string", maxLength: 100 },
        locationId: { type: "string", format: "uuid" },
        availableOnly: { type: "boolean", default: true },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 20 },
        offset: { type: "integer", minimum: 0, default: 0 },
      },
      additionalProperties: false,
    },
  },

  get_sales_summary: {
    name: "get_sales_summary",
    description:
      "Get server-verified sales totals, order count, verified paid vs pending amounts, and issued GST bills count for a date range.",
    classification: "read_only",
    allowedRoles: ["owner", "reseller", "manager"],
    allowedChannels: ["app", "whatsapp_owner", "voice"],
    requiredPermission: "business:view_reports",
    timeoutMs: 6_000,
    inputSchema: GetSalesSummaryInputSchema,
    outputSchema: GetSalesSummaryOutputSchema,
    inputSchemaJson: {
      type: "object",
      properties: {
        fromDate: { type: "string", format: "date" },
        toDate: { type: "string", format: "date" },
        locationId: { type: "string", format: "uuid" },
        groupBy: { type: "string", enum: ["none", "status", "payment_status"] },
      },
      required: ["fromDate", "toDate"],
      additionalProperties: false,
    },
  },

  find_customer: {
    name: "find_customer",
    description:
      "Look up customers belonging strictly to this business with masked phone/email privacy safeguards and pagination.",
    classification: "read_only",
    allowedRoles: ["owner", "reseller", "manager"],
    allowedChannels: ["app", "whatsapp_owner", "voice"],
    requiredPermission: "business:view_reports",
    timeoutMs: 5_000,
    inputSchema: FindCustomerInputSchema,
    outputSchema: FindCustomerOutputSchema,
    inputSchemaJson: {
      type: "object",
      properties: {
        query: { type: "string", minLength: 1, maxLength: 80 },
        limit: { type: "integer", minimum: 1, maximum: 25, default: 10 },
        offset: { type: "integer", minimum: 0, default: 0 },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },

  lookup_customer_safe_info: {
    name: "lookup_customer_safe_info",
    description:
      "Retrieve customer-safe store facts (overview, timings, locations, enabled services, or item availability) with zero PII or internal financials.",
    classification: "read_only",
    allowedRoles: ["owner", "reseller", "manager", "cashier", "staff", "customer"],
    allowedChannels: ["app", "whatsapp_owner", "whatsapp_customer", "voice"],
    requiredPermission: "business:view",
    timeoutMs: 5_000,
    inputSchema: LookupCustomerSafeInfoInputSchema,
    outputSchema: LookupCustomerSafeInfoOutputSchema,
    inputSchemaJson: {
      type: "object",
      properties: {
        topic: {
          type: "string",
          enum: ["overview", "timings", "locations", "enabled_services", "item_availability"],
        },
        query: { type: "string", maxLength: 100 },
        limit: { type: "integer", minimum: 1, maximum: 20, default: 10 },
      },
      required: ["topic"],
      additionalProperties: false,
    },
  },
};
