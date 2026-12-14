import { getBusiness, getBusinessLocations } from "@/lib/businesses/service";
import { getBusinessModules } from "@/lib/niches/service";
import { maskEmailAddress, maskPhoneNumber, sanitizeSearchQuery } from "./sanitizer";
import type {
  FindCustomerInput,
  FindCustomerOutput,
  GetBusinessProfileInput,
  GetBusinessProfileOutput,
  GetBusinessTimingsInput,
  GetBusinessTimingsOutput,
  GetSalesSummaryInput,
  GetSalesSummaryOutput,
  LookupCustomerSafeInfoInput,
  LookupCustomerSafeInfoOutput,
  ReadOnlyToolHandler,
  ReadOnlyToolName,
  SearchCatalogueInput,
  SearchCatalogueOutput,
  ToolExecutionContext,
} from "./types";

const SALES_SUMMARY_MAX_DAYS = 92;
const SALES_SUMMARY_MAX_ROWS = 1000;

export class ToolExecutionError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, statusCode: number, message: string) {
    super(message);
    this.name = "ToolExecutionError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

interface NormalizedLocationRow {
  id: string;
  name: string;
  city: string;
  state: string;
  postalCode: string;
  isPrimary: boolean;
}

interface NormalizedBusinessSummary {
  id: string;
  tradeName: string;
  category: string | null;
  description: string | null;
  currencyCode: string;
  preferredLanguage: string;
  timezone: string;
  status: string;
  timings: Record<string, unknown>;
  whatsappConfigured: boolean;
  phoneMasked: string | null;
  locations: NormalizedLocationRow[];
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function isCustomerContext(ctx: ToolExecutionContext): boolean {
  return ctx.effectiveRole === "customer" || ctx.channel === "whatsapp_customer";
}

function isManagerOrAboveContext(ctx: ToolExecutionContext): boolean {
  return (
    ctx.effectiveRole === "owner" ||
    ctx.effectiveRole === "reseller" ||
    ctx.effectiveRole === "manager"
  );
}

function resolveScopedLocationId(
  ctx: ToolExecutionContext,
  requestedLocationId?: string,
): string | undefined {
  if (ctx.locationId && requestedLocationId && ctx.locationId !== requestedLocationId) {
    throw new ToolExecutionError(
      "FORBIDDEN",
      403,
      "Requested location is outside your assigned location scope",
    );
  }
  return ctx.locationId ?? requestedLocationId;
}

async function fetchAuthorizedBusinessSummary(
  ctx: ToolExecutionContext,
  includeLocations: boolean,
  locationFilterId?: string,
): Promise<NormalizedBusinessSummary> {
  const customerMode = isCustomerContext(ctx);

  if (!customerMode && !ctx.skipSupabaseSessionAssertion) {
    try {
      const result = await getBusiness(ctx.supabase, ctx.businessId, ctx.userId);
      const business = result.business;
      const rawLocations = includeLocations
        ? result.locations.length > 0
          ? result.locations
          : await getBusinessLocations(ctx.supabase, ctx.businessId, ctx.userId)
        : [];

      const mappedLocations = rawLocations
        .map((loc) => ({
          id: loc.id,
          name: loc.name,
          city: loc.city,
          state: loc.state,
          postalCode: loc.postal_code,
          isPrimary: loc.is_primary,
        }))
        .filter((loc) => (locationFilterId ? loc.id === locationFilterId : true));

      const contact = asRecord(business.contact_configuration);
      const rawPhone =
        typeof contact.primary_phone === "string"
          ? contact.primary_phone
          : typeof contact.phone === "string"
            ? contact.phone
            : typeof contact.whatsapp_number === "string"
              ? contact.whatsapp_number
              : typeof contact.whatsapp === "string"
                ? contact.whatsapp
                : null;

      return {
        id: business.id,
        tradeName: business.trade_name?.trim() || business.legal_name.trim(),
        category: business.category,
        description: business.description,
        currencyCode: business.currency_code || "INR",
        preferredLanguage: business.preferred_language || "en",
        timezone: business.timezone || "Asia/Kolkata",
        status: business.status,
        timings: asRecord(business.timings_configuration),
        whatsappConfigured: Boolean(
          contact.whatsapp_number || contact.whatsapp || contact.whatsappNumber,
        ),
        phoneMasked: rawPhone ? maskPhoneNumber(rawPhone) : null,
        locations: mappedLocations,
      };
    } catch (err) {
      if (err instanceof ToolExecutionError) {
        throw err;
      }
      const message = err instanceof Error ? err.message : "Unable to load business profile";
      const code =
        typeof (err as { code?: unknown })?.code === "string"
          ? ((err as { code: string }).code ?? "BUSINESS_FETCH_FAILED")
          : "BUSINESS_FETCH_FAILED";
      const status =
        typeof (err as { statusCode?: unknown })?.statusCode === "number"
          ? (err as { statusCode: number }).statusCode
          : typeof (err as { status?: unknown })?.status === "number"
            ? (err as { status: number }).status
            : code === "NOT_FOUND"
              ? 404
              : code === "FORBIDDEN"
                ? 403
                : 500;
      throw new ToolExecutionError(code, status, message);
    }
  }

  const { data: businessRow, error: businessError } = await ctx.supabase
    .from("businesses")
    .select(
      "id, workspace_id, legal_name, trade_name, category, description, status, currency_code, preferred_language, timezone, contact_configuration, timings_configuration",
    )
    .eq("id", ctx.businessId)
    .maybeSingle();

  if (businessError) {
    throw new ToolExecutionError("DATABASE_ERROR", 500, "Failed to query business profile");
  }

  if (!businessRow) {
    throw new ToolExecutionError("NOT_FOUND", 404, "Business profile not found");
  }

  if (ctx.workspaceId && businessRow.workspace_id && businessRow.workspace_id !== ctx.workspaceId) {
    throw new ToolExecutionError("TENANT_MISMATCH", 403, "Workspace tenant mismatch");
  }

  if (customerMode && businessRow.status !== "active") {
    throw new ToolExecutionError(
      "FORBIDDEN",
      403,
      "Business information is unavailable for customer queries",
    );
  }

  let locations: NormalizedLocationRow[] = [];
  if (includeLocations) {
    let locQuery = ctx.supabase
      .from("locations")
      .select("id, business_id, name, city, state, postal_code, is_primary")
      .eq("business_id", ctx.businessId);

    if (locationFilterId) {
      locQuery = locQuery.eq("id", locationFilterId);
    }

    const { data: locRows, error: locError } = await locQuery;
    if (locError) {
      throw new ToolExecutionError("DATABASE_ERROR", 500, "Failed to query business locations");
    }

    locations = (locRows ?? []).map((loc) => ({
      id: loc.id,
      name: loc.name,
      city: loc.city,
      state: loc.state,
      postalCode: loc.postal_code,
      isPrimary: loc.is_primary,
    }));
  }

  const contact = asRecord(businessRow.contact_configuration);
  const rawPhone =
    typeof contact.phone === "string"
      ? contact.phone
      : typeof contact.whatsapp === "string"
        ? contact.whatsapp
        : null;

  return {
    id: businessRow.id,
    tradeName: businessRow.trade_name?.trim() || businessRow.legal_name.trim(),
    category: businessRow.category,
    description: businessRow.description,
    currencyCode: businessRow.currency_code || "INR",
    preferredLanguage: businessRow.preferred_language || "en",
    timezone: businessRow.timezone || "Asia/Kolkata",
    status: businessRow.status,
    timings: asRecord(businessRow.timings_configuration),
    whatsappConfigured: Boolean(
      contact.whatsapp || contact.whatsapp_number || contact.whatsappNumber,
    ),
    phoneMasked: rawPhone ? maskPhoneNumber(rawPhone) : null,
    locations,
  };
}

async function fetchEnabledServiceLabels(
  ctx: ToolExecutionContext,
  businessId: string,
): Promise<string[]> {
  try {
    const modules = await getBusinessModules(ctx.supabase, businessId);
    return modules.map((mod) => mod.moduleName?.trim() || mod.moduleKey);
  } catch {
    return [];
  }
}

export async function handleGetBusinessProfile(
  ctx: ToolExecutionContext,
  input: GetBusinessProfileInput,
): Promise<GetBusinessProfileOutput> {
  const includeLocations = input.includeLocations ?? true;
  const includeEnabledServices = input.includeEnabledServices ?? true;

  const summary = await fetchAuthorizedBusinessSummary(
    ctx,
    includeLocations,
    ctx.locationId ?? undefined,
  );
  const enabledModules = includeEnabledServices
    ? await fetchEnabledServiceLabels(ctx, summary.id)
    : undefined;

  return {
    businessId: summary.id,
    tradeName: summary.tradeName,
    category: summary.category,
    description: summary.description,
    currencyCode: summary.currencyCode,
    preferredLanguage: summary.preferredLanguage,
    timezone: summary.timezone,
    status: summary.status,
    timings: summary.timings,
    publicContact: {
      whatsappConfigured: summary.whatsappConfigured,
      phoneMasked: summary.phoneMasked,
    },
    ...(includeLocations ? { locations: summary.locations } : {}),
    ...(enabledModules !== undefined ? { enabledModules } : {}),
  };
}

export async function handleGetBusinessTimings(
  ctx: ToolExecutionContext,
  input: GetBusinessTimingsInput,
): Promise<GetBusinessTimingsOutput> {
  const effectiveLocationId = resolveScopedLocationId(ctx, input.locationId);
  const summary = await fetchAuthorizedBusinessSummary(ctx, true, effectiveLocationId);

  if (effectiveLocationId && summary.locations.length === 0) {
    throw new ToolExecutionError(
      "LOCATION_NOT_FOUND",
      404,
      "Requested location was not found for this business",
    );
  }

  return {
    businessId: summary.id,
    tradeName: summary.tradeName,
    timezone: summary.timezone,
    timings: summary.timings,
    locations: summary.locations.map((loc) => ({
      id: loc.id,
      name: loc.name,
      city: loc.city,
      isPrimary: loc.isPrimary,
    })),
  };
}

export async function handleSearchCatalogue(
  ctx: ToolExecutionContext,
  input: SearchCatalogueInput,
): Promise<SearchCatalogueOutput> {
  const customerMode = isCustomerContext(ctx);
  if (customerMode) {
    // Ensures inactive businesses cannot expose catalogue items via customer channels
    await fetchAuthorizedBusinessSummary(ctx, false);
  }

  const effectiveLocationId = resolveScopedLocationId(ctx, input.locationId);
  const availableOnly = customerMode ? true : (input.availableOnly ?? true);
  const limit = input.limit ?? 20;
  const offset = input.offset ?? 0;

  let query = ctx.supabase
    .from("catalogue_items")
    .select("id, title, description, price_minor, currency_code, sku, is_available")
    .eq("business_id", ctx.businessId);

  if (effectiveLocationId) {
    query = query.eq("location_id", effectiveLocationId);
  }

  if (availableOnly) {
    query = query.eq("is_available", true);
  }

  if (input.query) {
    const safeQuery = sanitizeSearchQuery(input.query, 80);
    if (safeQuery.length > 0) {
      query = query.ilike("title", `%${safeQuery}%`);
    }
  }

  const { data, error } = await query
    .order("title", { ascending: true })
    .range(offset, offset + limit);

  if (error) {
    throw new ToolExecutionError("DATABASE_ERROR", 500, "Failed to search business catalogue");
  }

  const rows = data ?? [];
  const hasMore = rows.length > limit;
  const sliced = rows.slice(0, limit);

  return {
    items: sliced.map((row) => ({
      id: row.id,
      title: row.title,
      description: row.description ?? null,
      priceMinor: Math.max(0, Math.trunc(Number(row.price_minor ?? 0))),
      currencyCode: row.currency_code || "INR",
      isAvailable: Boolean(row.is_available),
      ...(customerMode ? {} : { sku: row.sku ?? null }),
    })),
    pagination: {
      returnedCount: sliced.length,
      limit,
      offset,
      hasMore,
    },
  };
}

export async function handleGetSalesSummary(
  ctx: ToolExecutionContext,
  input: GetSalesSummaryInput,
): Promise<GetSalesSummaryOutput> {
  if (isCustomerContext(ctx) || !isManagerOrAboveContext(ctx)) {
    throw new ToolExecutionError(
      "PERMISSION_DENIED",
      403,
      "Sales summaries require manager, owner, or reseller access",
    );
  }

  const fromUtc = Date.parse(`${input.fromDate}T00:00:00.000Z`);
  const toUtc = Date.parse(`${input.toDate}T00:00:00.000Z`);
  if (!Number.isFinite(fromUtc) || !Number.isFinite(toUtc)) {
    throw new ToolExecutionError("INVALID_ARGUMENT", 400, "Invalid sales summary date format");
  }
  const daySpan = Math.floor((toUtc - fromUtc) / 86_400_000) + 1;
  if (daySpan < 1 || daySpan > SALES_SUMMARY_MAX_DAYS) {
    throw new ToolExecutionError(
      "INVALID_ARGUMENT",
      400,
      `Sales summary date range must be between 1 and ${SALES_SUMMARY_MAX_DAYS} days`,
    );
  }

  const effectiveLocationId = resolveScopedLocationId(ctx, input.locationId);
  const startIso = `${input.fromDate}T00:00:00.000Z`;
  const endIso = `${input.toDate}T23:59:59.999Z`;

  let orderQuery = ctx.supabase
    .from("orders")
    .select("id, status, payment_status, total_minor, currency_code, created_at")
    .eq("business_id", ctx.businessId)
    .gte("created_at", startIso)
    .lte("created_at", endIso);

  if (effectiveLocationId) {
    orderQuery = orderQuery.eq("location_id", effectiveLocationId);
  }

  const { data: orderRows, error: ordersError } = await orderQuery
    .order("created_at", { ascending: false })
    .range(0, SALES_SUMMARY_MAX_ROWS);

  if (ordersError) {
    throw new ToolExecutionError("DATABASE_ERROR", 500, "Failed to query sales summary orders");
  }

  const allOrders = orderRows ?? [];
  const isTruncatedAtCap = allOrders.length > SALES_SUMMARY_MAX_ROWS;
  const boundedOrders = allOrders.slice(0, SALES_SUMMARY_MAX_ROWS);

  let billsQuery = ctx.supabase
    .from("bills")
    .select("id, status")
    .eq("business_id", ctx.businessId)
    .in("status", ["issued", "paid"])
    .gte("created_at", startIso)
    .lte("created_at", endIso);

  if (effectiveLocationId) {
    billsQuery = billsQuery.eq("location_id", effectiveLocationId);
  }

  const { data: billRows, error: billsError } = await billsQuery.range(0, SALES_SUMMARY_MAX_ROWS);
  if (billsError) {
    throw new ToolExecutionError("DATABASE_ERROR", 500, "Failed to query issued GST bills");
  }

  let grossOrdersMinor = 0;
  let verifiedPaidMinor = 0;
  let pendingOrClaimedMinor = 0;
  let currencyCode = "INR";
  const breakdown: Record<string, number> = {};

  for (const order of boundedOrders) {
    if (order.currency_code) {
      currencyCode = order.currency_code;
    }

    const totalMinor = Math.max(0, Math.trunc(Number(order.total_minor ?? 0)));
    if (order.status !== "cancelled") {
      grossOrdersMinor += totalMinor;
      // Verified 'paid' is kept strictly distinct from 'claimed'/'received'/'pending'
      if (order.payment_status === "paid") {
        verifiedPaidMinor += totalMinor;
      } else if (
        order.payment_status === "pending" ||
        order.payment_status === "claimed" ||
        order.payment_status === "received"
      ) {
        pendingOrClaimedMinor += totalMinor;
      }
    }

    if (input.groupBy === "status") {
      const key = order.status || "unknown";
      breakdown[key] = (breakdown[key] ?? 0) + 1;
    } else if (input.groupBy === "payment_status") {
      const key = order.payment_status || "unknown";
      breakdown[key] = (breakdown[key] ?? 0) + 1;
    }
  }

  const issuedBillsCount = Math.min((billRows ?? []).length, SALES_SUMMARY_MAX_ROWS);

  return {
    fromDate: input.fromDate,
    toDate: input.toDate,
    currencyCode,
    orderCount: boundedOrders.length,
    grossOrdersMinor,
    verifiedPaidMinor,
    pendingOrClaimedMinor,
    issuedBillsCount,
    isTruncatedAtCap,
    ...(input.groupBy && input.groupBy !== "none" ? { breakdown } : {}),
  };
}

export async function handleFindCustomer(
  ctx: ToolExecutionContext,
  input: FindCustomerInput,
): Promise<FindCustomerOutput> {
  if (isCustomerContext(ctx) || !isManagerOrAboveContext(ctx)) {
    throw new ToolExecutionError(
      "PERMISSION_DENIED",
      403,
      "Customer directory lookups require manager, owner, or reseller access",
    );
  }

  const safeQuery = sanitizeSearchQuery(input.query, 60);
  if (safeQuery.length === 0) {
    throw new ToolExecutionError(
      "INVALID_ARGUMENT",
      400,
      "Customer search query contains no searchable characters",
    );
  }

  const limit = input.limit ?? 10;
  const offset = input.offset ?? 0;
  const digitsOnlyQuery = /^\d+$/.test(safeQuery);

  let dbQuery = ctx.supabase
    .from("customers")
    .select("id, full_name, phone_number, email, total_spend_minor, visits_count")
    .eq("business_id", ctx.businessId);

  if (digitsOnlyQuery) {
    dbQuery = dbQuery.ilike("phone_number", `%${safeQuery}%`);
  } else {
    dbQuery = dbQuery.ilike("full_name", `%${safeQuery}%`);
  }

  const { data, error } = await dbQuery
    .order("full_name", { ascending: true })
    .range(offset, offset + limit);

  if (error) {
    throw new ToolExecutionError("DATABASE_ERROR", 500, "Failed to look up customers");
  }

  const rows = data ?? [];
  const hasMore = rows.length > limit;
  const sliced = rows.slice(0, limit);

  return {
    customers: sliced.map((row) => ({
      id: row.id,
      displayName: row.full_name,
      maskedPhone: maskPhoneNumber(row.phone_number),
      maskedEmail: maskEmailAddress(row.email),
      visitsCount: Math.max(0, Math.trunc(Number(row.visits_count ?? 0))),
      totalSpendMinor: Math.max(0, Math.trunc(Number(row.total_spend_minor ?? 0))),
    })),
    pagination: {
      returnedCount: sliced.length,
      limit,
      offset,
      hasMore,
    },
  };
}

export async function handleLookupCustomerSafeInfo(
  ctx: ToolExecutionContext,
  input: LookupCustomerSafeInfoInput,
): Promise<LookupCustomerSafeInfoOutput> {
  const summary = await fetchAuthorizedBusinessSummary(ctx, true, ctx.locationId ?? undefined);
  const limit = input.limit ?? 10;

  if (input.topic === "timings") {
    return {
      topic: "timings",
      businessName: summary.tradeName,
      summaryText: `${summary.tradeName} operates in timezone ${summary.timezone}.`,
      timings: summary.timings,
    };
  }

  if (input.topic === "locations") {
    return {
      topic: "locations",
      businessName: summary.tradeName,
      summaryText: `${summary.tradeName} has ${summary.locations.length} listed location(s).`,
      locations: summary.locations.slice(0, limit).map((loc) => ({
        name: loc.name,
        city: loc.city,
        state: loc.state,
      })),
    };
  }

  if (input.topic === "enabled_services") {
    const enabledServices = await fetchEnabledServiceLabels(ctx, summary.id);
    return {
      topic: "enabled_services",
      businessName: summary.tradeName,
      summaryText: `${summary.tradeName} currently has ${enabledServices.length} enabled service module(s).`,
      enabledServices: enabledServices.slice(0, limit),
    };
  }

  if (input.topic === "item_availability") {
    let query = ctx.supabase
      .from("catalogue_items")
      .select("title, price_minor, currency_code, is_available")
      .eq("business_id", summary.id)
      .eq("is_available", true);

    if (ctx.locationId) {
      query = query.eq("location_id", ctx.locationId);
    }

    if (input.query) {
      const safeQuery = sanitizeSearchQuery(input.query, 80);
      if (safeQuery.length > 0) {
        query = query.ilike("title", `%${safeQuery}%`);
      }
    }

    const { data, error } = await query.order("title", { ascending: true }).range(0, limit - 1);

    if (error) {
      throw new ToolExecutionError("DATABASE_ERROR", 500, "Failed to query item availability");
    }

    const matchedItems = (data ?? []).map((item) => ({
      title: item.title,
      priceMinor: Math.max(0, Math.trunc(Number(item.price_minor ?? 0))),
      currencyCode: item.currency_code || summary.currencyCode,
      isAvailable: Boolean(item.is_available),
    }));

    return {
      topic: "item_availability",
      businessName: summary.tradeName,
      summaryText: `Found ${matchedItems.length} available item(s) matching your request.`,
      matchedItems,
    };
  }

  const enabledServices = await fetchEnabledServiceLabels(ctx, summary.id);
  return {
    topic: "overview",
    businessName: summary.tradeName,
    summaryText:
      summary.description ||
      `${summary.tradeName} (${summary.category ?? "local business"}) in ${summary.locations[0]?.city ?? "India"}.`,
    enabledServices: enabledServices.slice(0, limit),
    timings: summary.timings,
    locations: summary.locations.slice(0, limit).map((loc) => ({
      name: loc.name,
      city: loc.city,
      state: loc.state,
    })),
  };
}

export const READ_ONLY_TOOL_HANDLERS: Record<ReadOnlyToolName, ReadOnlyToolHandler> = {
  get_business_profile: (ctx, input) =>
    handleGetBusinessProfile(ctx, input as GetBusinessProfileInput),
  get_business_timings: (ctx, input) =>
    handleGetBusinessTimings(ctx, input as GetBusinessTimingsInput),
  search_catalogue: (ctx, input) => handleSearchCatalogue(ctx, input as SearchCatalogueInput),
  get_sales_summary: (ctx, input) => handleGetSalesSummary(ctx, input as GetSalesSummaryInput),
  find_customer: (ctx, input) => handleFindCustomer(ctx, input as FindCustomerInput),
  lookup_customer_safe_info: (ctx, input) =>
    handleLookupCustomerSafeInfo(ctx, input as LookupCustomerSafeInfoInput),
};
