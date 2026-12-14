import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import type { BusinessPermission } from "@/lib/businesses/types";
import type { Database } from "@/lib/supabase/types";
import type { EffectiveOrchestratorRole } from "../orchestrator/types";
import type { PromptChannel } from "../prompts/types";

export const READ_ONLY_TOOL_NAMES = [
  "get_business_profile",
  "get_business_timings",
  "search_catalogue",
  "get_sales_summary",
  "find_customer",
  "lookup_customer_safe_info",
] as const;

export type ReadOnlyToolName = (typeof READ_ONLY_TOOL_NAMES)[number];

/**
 * VO-053 Invariant: Tools registered in this module MUST be strictly read-only.
 */
export type ToolClassification = "read_only";

export const DEFAULT_TOOL_TIMEOUT_MS = 5_000;
export const MAX_TOOL_OUTPUT_CHARS = 8_000;
export const MAX_TOOL_ROUNDS_PER_TURN = 5;

/**
 * 1. get_business_profile
 */
export const GetBusinessProfileInputSchema = z
  .object({
    includeLocations: z.boolean().optional().default(true),
    includeEnabledServices: z.boolean().optional().default(true),
  })
  .strict();
export type GetBusinessProfileInput = z.input<typeof GetBusinessProfileInputSchema>;

export const ToolLocationSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  city: z.string(),
  state: z.string(),
  postalCode: z.string(),
  isPrimary: z.boolean(),
});

export const GetBusinessProfileOutputSchema = z.object({
  businessId: z.string(),
  tradeName: z.string(),
  category: z.string().nullable(),
  description: z.string().nullable(),
  currencyCode: z.string(),
  preferredLanguage: z.string(),
  timezone: z.string(),
  status: z.string(),
  timings: z.record(z.string(), z.unknown()),
  publicContact: z.object({
    whatsappConfigured: z.boolean(),
    phoneMasked: z.string().nullable(),
  }),
  locations: z.array(ToolLocationSummarySchema).optional(),
  enabledModules: z.array(z.string()).optional(),
});
export type GetBusinessProfileOutput = z.infer<typeof GetBusinessProfileOutputSchema>;

/**
 * 2. get_business_timings
 */
export const GetBusinessTimingsInputSchema = z
  .object({
    locationId: z.string().uuid().optional(),
  })
  .strict();
export type GetBusinessTimingsInput = z.input<typeof GetBusinessTimingsInputSchema>;

export const GetBusinessTimingsOutputSchema = z.object({
  businessId: z.string(),
  tradeName: z.string(),
  timezone: z.string(),
  timings: z.record(z.string(), z.unknown()),
  locations: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      city: z.string(),
      isPrimary: z.boolean(),
    }),
  ),
});
export type GetBusinessTimingsOutput = z.infer<typeof GetBusinessTimingsOutputSchema>;

/**
 * 3. search_catalogue
 */
export const SearchCatalogueInputSchema = z
  .object({
    query: z.string().trim().max(100).optional(),
    locationId: z.string().uuid().optional(),
    availableOnly: z.boolean().optional().default(true),
    limit: z.number().int().min(1).max(50).optional().default(20),
    offset: z.number().int().min(0).max(5000).optional().default(0),
  })
  .strict();
export type SearchCatalogueInput = z.input<typeof SearchCatalogueInputSchema>;

export const CatalogueToolItemSchema = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  priceMinor: z.number().int().nonnegative(),
  currencyCode: z.string(),
  isAvailable: z.boolean(),
  sku: z.string().nullable().optional(),
});

export const SearchCatalogueOutputSchema = z.object({
  items: z.array(CatalogueToolItemSchema),
  pagination: z.object({
    returnedCount: z.number().int().nonnegative(),
    limit: z.number().int().positive(),
    offset: z.number().int().nonnegative(),
    hasMore: z.boolean(),
  }),
});
export type SearchCatalogueOutput = z.infer<typeof SearchCatalogueOutputSchema>;

/**
 * 4. get_sales_summary
 */
const IsoDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Date must use YYYY-MM-DD format");

export const GetSalesSummaryInputSchema = z
  .object({
    fromDate: IsoDateSchema,
    toDate: IsoDateSchema,
    locationId: z.string().uuid().optional(),
    groupBy: z.enum(["none", "status", "payment_status"]).optional().default("none"),
  })
  .strict()
  .refine((val) => val.fromDate <= val.toDate, {
    message: "fromDate must be on or before toDate",
    path: ["fromDate"],
  });
export type GetSalesSummaryInput = z.input<typeof GetSalesSummaryInputSchema>;

export const GetSalesSummaryOutputSchema = z.object({
  fromDate: z.string(),
  toDate: z.string(),
  currencyCode: z.string(),
  orderCount: z.number().int().nonnegative(),
  grossOrdersMinor: z.number().int().nonnegative(),
  verifiedPaidMinor: z.number().int().nonnegative(),
  pendingOrClaimedMinor: z.number().int().nonnegative(),
  issuedBillsCount: z.number().int().nonnegative(),
  isTruncatedAtCap: z.boolean(),
  breakdown: z.record(z.string(), z.number().int().nonnegative()).optional(),
});
export type GetSalesSummaryOutput = z.infer<typeof GetSalesSummaryOutputSchema>;

/**
 * 5. find_customer
 */
export const FindCustomerInputSchema = z
  .object({
    query: z.string().trim().min(1, "Search query is required").max(80),
    limit: z.number().int().min(1).max(25).optional().default(10),
    offset: z.number().int().min(0).max(1000).optional().default(0),
  })
  .strict();
export type FindCustomerInput = z.input<typeof FindCustomerInputSchema>;

export const CustomerLookupSummarySchema = z.object({
  id: z.string(),
  displayName: z.string(),
  maskedPhone: z.string(),
  maskedEmail: z.string().nullable(),
  visitsCount: z.number().int().nonnegative(),
  totalSpendMinor: z.number().int().nonnegative(),
});

export const FindCustomerOutputSchema = z.object({
  customers: z.array(CustomerLookupSummarySchema),
  pagination: z.object({
    returnedCount: z.number().int().nonnegative(),
    limit: z.number().int().positive(),
    offset: z.number().int().nonnegative(),
    hasMore: z.boolean(),
  }),
});
export type FindCustomerOutput = z.infer<typeof FindCustomerOutputSchema>;

/**
 * 6. lookup_customer_safe_info
 */
export const LookupCustomerSafeInfoInputSchema = z
  .object({
    topic: z.enum(["overview", "timings", "locations", "enabled_services", "item_availability"]),
    query: z.string().trim().max(100).optional(),
    limit: z.number().int().min(1).max(20).optional().default(10),
  })
  .strict();
export type LookupCustomerSafeInfoInput = z.input<typeof LookupCustomerSafeInfoInputSchema>;

export const LookupCustomerSafeInfoOutputSchema = z.object({
  topic: z.string(),
  businessName: z.string(),
  summaryText: z.string(),
  matchedItems: z
    .array(
      z.object({
        title: z.string(),
        priceMinor: z.number().int().nonnegative(),
        currencyCode: z.string(),
        isAvailable: z.boolean(),
      }),
    )
    .optional(),
  enabledServices: z.array(z.string()).optional(),
  timings: z.record(z.string(), z.unknown()).optional(),
  locations: z
    .array(
      z.object({
        name: z.string(),
        city: z.string(),
        state: z.string(),
      }),
    )
    .optional(),
});
export type LookupCustomerSafeInfoOutput = z.infer<typeof LookupCustomerSafeInfoOutputSchema>;

/**
 * Tool Definition & Execution Contracts
 */
export interface ProviderNeutralToolSchema {
  readonly name: ReadOnlyToolName;
  readonly description: string;
  readonly inputSchemaJson: Record<string, unknown>;
}

export interface ReadOnlyToolDefinition<TInput = unknown, TOutput = unknown> {
  readonly name: ReadOnlyToolName;
  readonly description: string;
  readonly classification: ToolClassification;
  readonly allowedRoles: readonly EffectiveOrchestratorRole[];
  readonly allowedChannels: readonly PromptChannel[];
  readonly requiredPermission?: BusinessPermission;
  readonly timeoutMs?: number;
  readonly inputSchema: z.ZodType<TInput>;
  readonly outputSchema: z.ZodType<TOutput>;
  readonly inputSchemaJson: Record<string, unknown>;
}

export interface ToolExecutionContext {
  readonly userId: string;
  readonly workspaceId: string;
  readonly businessId: string;
  readonly effectiveRole: EffectiveOrchestratorRole;
  readonly locationId?: string | null;
  readonly channel: PromptChannel;
  readonly requestId: string;
  readonly traceId: string;
  readonly supabase: SupabaseClient<Database>;
  /**
   * Optional flag set only when an already-verified server tenant context
   * (such as ConversationOrchestrator's authorizer) runs in pure unit tests
   * or authorized server flows.
   */
  readonly skipSupabaseSessionAssertion?: boolean;
}

export type ReadOnlyToolHandler<TInput = unknown, TOutput = unknown> = (
  ctx: ToolExecutionContext,
  input: TInput,
) => Promise<TOutput>;

export type ToolInvocationResult<TOutput = unknown> =
  | {
      ok: true;
      toolName: ReadOnlyToolName;
      classification: "read_only";
      data: TOutput;
      fencedDataBlock: string;
      latencyMs: number;
      requestId: string;
      traceId: string;
    }
  | {
      ok: false;
      toolName: string;
      code: string;
      message: string;
      statusCode: number;
      latencyMs: number;
      requestId: string;
      traceId: string;
    };

export const OrchestratorToolCallRequestSchema = z
  .object({
    toolName: z.string().trim().min(1).max(64),
    arguments: z.record(z.string(), z.unknown()).optional().default({}),
  })
  .strict();

export type OrchestratorToolCallRequest = z.input<typeof OrchestratorToolCallRequestSchema>;
