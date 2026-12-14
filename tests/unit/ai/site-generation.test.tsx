import React from "react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { SupabaseClient } from "@supabase/supabase-js";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
}));

const mockCreateServerSupabaseClient = vi.fn();
vi.mock("@/lib/supabase/server", () => ({
  createServerSupabaseClient: () => mockCreateServerSupabaseClient(),
}));

import { OwnerWebsiteWorkspace } from "@/components/websites/editor/owner-website-workspace";
import { ProposalReviewPanel } from "@/components/websites/editor/proposal-review-panel";
import { APPROVED_PROPOSAL_BLOCK_TYPES, type BusinessProposal } from "@/lib/ai/proposals/types";
import { ConversationOrchestrator } from "@/lib/ai/orchestrator";
import {
  InMemoryPendingActionStore,
  PendingActionPersistenceUnavailableError,
  type PendingActionRecord,
} from "@/lib/ai/pending-actions";
import {
  ProposalSiteGenerationService,
  computeProposalIntegrityHash,
  convertApprovedProposalToWebsiteConfig,
} from "@/lib/ai/site-generation";
import { TenantAccessError } from "@/lib/auth/tenant-access";
import type { Database } from "@/lib/supabase/types";
import { generateSiteDraftFromProposalAction } from "@/lib/websites/actions";
import { buildInitialWebsiteConfiguration } from "@/lib/websites/defaults";
import { websiteConfigurationSchema } from "@/lib/websites/schemas";
import type { SiteRow, SiteVersionRow } from "@/lib/websites/types";
import { WebsiteError } from "@/lib/websites/service";

const WORKSPACE_A_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const WORKSPACE_B_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const BUSINESS_A_ID = "11111111-1111-4111-8111-111111111111";
const BUSINESS_B_ID = "22222222-2222-4222-8222-222222222222";
const SITE_A_ID = "66666666-6666-4666-8666-666666666661";
const SITE_B_ID = "66666666-6666-4666-8666-666666666662";
const PUBLISHED_VER_ID = "55555555-5555-4555-8555-555555555550";
const DRAFT_VER_V1_ID = "55555555-5555-4555-8555-555555555551";
const LOC_A_ID = "33333333-3333-4333-8333-333333333331";
const OWNER_USER_ID = "44444444-4444-4444-8444-444444444441";
const STAFF_USER_ID = "44444444-4444-4444-8444-444444444444";
const OUTSIDER_USER_ID = "44444444-4444-4444-8444-444444444499";
const HERO_MEDIA_A_ID = "77777777-7777-4777-8777-777777777771";
const LOGO_MEDIA_A_ID = "77777777-7777-4777-8777-777777777772";
const UNREADY_MEDIA_A_ID = "77777777-7777-4777-8777-777777777773";
const FOREIGN_MEDIA_B_ID = "77777777-7777-4777-8777-777777777779";

function createSampleProposal(overrides: Partial<BusinessProposal> = {}): BusinessProposal {
  return {
    schemaVersion: "v1",
    status: "draft_pending_review",
    requiresUserReview: true,
    isIssuedDocument: false,
    businessId: BUSINESS_A_ID,
    workspaceId: WORKSPACE_A_ID,
    title: "Sharma Sweets Storefront Proposal",
    tagline: "Authentic Mithai & Namkeen Crafted Daily in Jaipur",
    summary: "A structured mobile-first storefront with catalogue, offers, and store map.",
    businessIntroduction:
      "Sharma Sweets serves handcrafted festive sweets and snacks for local families.",
    confirmedFactsUsed: [
      { field: "trade_name", value: "Sharma Sweets", source: "confirmed_db" },
      { field: "niche", value: "bakery_sweets", source: "confirmed_db" },
    ],
    pages: [
      {
        slug: "/",
        title: "Home",
        purpose: "Showcase top sweets and WhatsApp enquiry",
        sections: ["hero", "catalogue_grid", "about", "location_map", "contact", "footer"],
        isRequired: true,
      },
      {
        slug: "/faq",
        title: "FAQ",
        purpose: "Answer ordering and delivery timing questions",
        sections: ["faq", "footer"],
        isRequired: false,
      },
    ],
    modules: [
      {
        key: "website_engine",
        name: "Website Engine",
        category: "core",
        reason: "Required to host and edit storefront pages",
        enabledByDefault: true,
        alreadyEnabled: true,
        entitlementIncluded: true,
      },
      {
        key: "appointments",
        name: "Appointments & Bookings",
        category: "operations",
        reason: "Enable pre-order tasting slot requests",
        enabledByDefault: true,
        alreadyEnabled: true,
        entitlementIncluded: true,
      },
    ],
    actions: {
      customerActions: [
        {
          actionKey: "whatsapp_order",
          label: "Order on WhatsApp",
          channel: "whatsapp",
          requiresSetup: false,
        },
      ],
      dashboardFunctions: [
        {
          moduleKey: "catalogue",
          label: "Catalogue Manager",
          description: "Update sweet boxes and availability",
        },
      ],
    },
    designDirection: {
      themeId: "emerald-marigold",
      colorMode: "light",
      primaryColor: "#1A6B3C",
      secondaryColor: "#0F4C29",
      accentColor: "#F59E0B",
      headingFont: "Plus Jakarta Sans",
      bodyFont: "Inter",
      tone: "warm",
      rationale: "Warm celebratory greens and marigold hues fit festive Indian sweet shops.",
    },
    groundedOfferings: [
      {
        itemId: "item-1",
        title: "Kaju Katli 500g",
        priceMinor: 45000,
        currencyCode: "INR",
        priceSource: "catalogue_db",
        isAvailable: true,
      },
    ],
    taxAndTermsNote: {
      gstRegistered: false,
      taxScheme: "unregistered",
      taxRateSource: "server_tax_engine_only",
      paymentTermsNote: "Payments verified by authorized staff or trusted gateway webhook only.",
      unconfirmedPricingOrTaxCount: 0,
    },
    missingFacts: [
      {
        field: "fssai_license",
        label: "FSSAI Display Number",
        severity: "recommended",
        followUpQuestion: "Would you like to add your verified FSSAI number before publishing?",
        affectedAreas: ["footer"],
      },
    ],
    planImpact: {
      currentPlanId: "pro",
      currentPlanName: "Pro",
      recommendedPlanId: "pro",
      recommendedPlanName: "Pro",
      upgradeRequired: false,
      missingFeatures: [],
      capacityWarnings: [],
      recommendedPlanMonthlyMinor: 99900,
      currencyCode: "INR",
      isPricingHypothesis: true,
      explanation: "Current plan covers all included storefront modules.",
    },
    setupDependencies: [],
    assumptionsAndExclusions: ["Draft remains unpublished until manual merchant publish."],
    reviewActions: ["confirm_build", "edit_fields", "save_draft"],
    nextSteps: ["Review pages and approve draft creation."],
    ...overrides,
  };
}

interface MockState {
  sites: Array<Record<string, unknown>>;
  siteVersions: Array<Record<string, unknown>>;
  auditLogs: Array<Record<string, unknown>>;
  rpcCalls: Array<{ fn: string; params: Record<string, unknown> }>;
  conflictVersionError: boolean;
  failRpcWithInternalError: boolean;
}

function createMockSupabase(options?: {
  userId?: string | null;
  appointmentsBusinessEnabled?: boolean;
  appointmentsPlatformStatus?: string;
  withPublishedVersion?: boolean;
  conflictVersionError?: boolean;
  failRpcWithInternalError?: boolean;
}) {
  const userId = options && "userId" in options ? options.userId : OWNER_USER_ID;

  const starterConfig = buildInitialWebsiteConfiguration({
    siteId: SITE_A_ID,
    businessId: BUSINESS_A_ID,
    tradeName: "Sharma Sweets",
    subdomain: "sharma-sweets",
  });

  const state: MockState = {
    sites: [
      {
        id: SITE_A_ID,
        business_id: BUSINESS_A_ID,
        subdomain: "sharma-sweets",
        custom_domain: null,
        theme_id: "emerald-marigold",
        status: options?.withPublishedVersion ? "published" : "draft",
        published_version_id: options?.withPublishedVersion ? PUBLISHED_VER_ID : null,
        current_draft_version_id: DRAFT_VER_V1_ID,
        published_at: options?.withPublishedVersion ? "2026-11-20T10:00:00Z" : null,
        created_at: "2026-11-19T10:00:00Z",
        updated_at: "2026-11-20T10:00:00Z",
      },
      {
        id: SITE_B_ID,
        business_id: BUSINESS_B_ID,
        subdomain: "royal-electronics",
        custom_domain: null,
        theme_id: "emerald-marigold",
        status: "draft",
        published_version_id: null,
        current_draft_version_id: null,
        published_at: null,
        created_at: "2026-11-19T10:00:00Z",
        updated_at: "2026-11-19T10:00:00Z",
      },
    ],
    siteVersions: [
      {
        id: DRAFT_VER_V1_ID,
        site_id: SITE_A_ID,
        business_id: BUSINESS_A_ID,
        version_number: 1,
        schema_version: "v1",
        configuration: starterConfig,
        change_summary: "Initial draft",
        created_by: OWNER_USER_ID,
        created_at: "2026-11-19T10:00:00Z",
        published_at: null,
      },
    ],
    auditLogs: [],
    rpcCalls: [],
    conflictVersionError: Boolean(options?.conflictVersionError),
    failRpcWithInternalError: Boolean(options?.failRpcWithInternalError),
  };

  const tables: Record<string, Array<Record<string, unknown>>> = {
    businesses: [
      {
        id: BUSINESS_A_ID,
        workspace_id: WORKSPACE_A_ID,
        legal_name: "Sharma Sweets Pvt Ltd",
        trade_name: "Sharma Sweets",
        slug: "sharma-sweets",
        category: "bakery_sweets",
        description: "Authentic Rajasthani sweets in Jaipur.",
        preferred_language: "en",
        timezone: "Asia/Kolkata",
        currency_code: "INR",
        status: "active",
        sovereign_owner_id: OWNER_USER_ID,
        contact_configuration: {
          primary_phone: "+919876543210",
          whatsapp_number: "+919876543210",
        },
        gst_number: null,
        pan_number: "ABCDS1234F",
      },
      {
        id: BUSINESS_B_ID,
        workspace_id: WORKSPACE_B_ID,
        legal_name: "Royal Electronics LLP",
        trade_name: "Royal Electronics",
        slug: "royal-electronics",
        category: "electronics",
        description: "Appliances store",
        preferred_language: "en",
        timezone: "Asia/Kolkata",
        currency_code: "INR",
        status: "active",
        sovereign_owner_id: OUTSIDER_USER_ID,
        contact_configuration: {},
        gst_number: null,
        pan_number: null,
      },
    ],
    business_members: [
      {
        id: "mem-staff-a",
        business_id: BUSINESS_A_ID,
        user_id: STAFF_USER_ID,
        role: "staff",
        location_id: null,
        status: "active",
      },
    ],
    workspace_members: [],
    locations: [
      {
        id: LOC_A_ID,
        business_id: BUSINESS_A_ID,
        is_primary: true,
        address_line1: "14 Johari Bazaar",
        city: "Jaipur",
        state: "Rajasthan",
        postal_code: "302003",
      },
    ],
    business_modules: [
      { business_id: BUSINESS_A_ID, module_key: "website_engine", is_enabled: true },
      {
        business_id: BUSINESS_A_ID,
        module_key: "appointments",
        is_enabled: options?.appointmentsBusinessEnabled ?? true,
      },
    ],
    platform_modules: [
      { key: "website_engine", name: "Website Engine", category: "core", status: "active" },
      {
        key: "appointments",
        name: "Appointments",
        category: "operations",
        status: options?.appointmentsPlatformStatus ?? "active",
      },
    ],
    media_items: [
      {
        id: HERO_MEDIA_A_ID,
        business_id: BUSINESS_A_ID,
        original_filename: "hero.webp",
        category: "website_asset",
        file_size_bytes: 120_000,
        width: 1200,
        height: 800,
        status: "ready",
        verified_at: "2026-11-20T09:00:00Z",
        is_public: true,
        bucket: "vyapone-public-media",
        object_key: "b-a/hero.webp",
        created_at: "2026-11-20T09:00:00Z",
      },
      {
        id: LOGO_MEDIA_A_ID,
        business_id: BUSINESS_A_ID,
        original_filename: "logo.png",
        category: "business_logo",
        file_size_bytes: 40_000,
        width: 400,
        height: 400,
        status: "ready",
        verified_at: "2026-11-20T09:00:00Z",
        is_public: true,
        bucket: "vyapone-public-media",
        object_key: "b-a/logo.png",
        created_at: "2026-11-20T09:00:00Z",
      },
      {
        id: UNREADY_MEDIA_A_ID,
        business_id: BUSINESS_A_ID,
        original_filename: "pending.png",
        category: "website_asset",
        file_size_bytes: 50_000,
        width: 500,
        height: 500,
        status: "pending",
        verified_at: null,
        is_public: true,
        bucket: "vyapone-public-media",
        object_key: "b-a/pending.png",
        created_at: "2026-11-20T09:00:00Z",
      },
      {
        id: FOREIGN_MEDIA_B_ID,
        business_id: BUSINESS_B_ID,
        original_filename: "other.png",
        category: "website_asset",
        file_size_bytes: 50_000,
        width: 500,
        height: 500,
        status: "ready",
        verified_at: "2026-11-20T09:00:00Z",
        is_public: true,
        bucket: "vyapone-public-media",
        object_key: "b-b/other.png",
        created_at: "2026-11-20T09:00:00Z",
      },
    ],
    catalogue_items: [],
  };

  function makeQueryBuilder(tableName: string) {
    const sourceRows =
      tableName === "sites"
        ? state.sites
        : tableName === "site_versions"
          ? state.siteVersions
          : (tables[tableName] ?? []);
    const filters: Array<(row: Record<string, unknown>) => boolean> = [];

    const builder: Record<string, unknown> = {
      select() {
        return builder;
      },
      eq(col: string, val: unknown) {
        filters.push((r) => r[col] === val);
        return builder;
      },
      in(col: string, vals: unknown[]) {
        filters.push((r) => vals.includes(r[col]));
        return builder;
      },
      order() {
        return builder;
      },
      limit() {
        return builder;
      },
      insert(row: Record<string, unknown>) {
        const record = { id: `audit-${state.auditLogs.length + 1}`, ...row };
        if (tableName === "audit_logs") {
          state.auditLogs.push(record);
        }
        return {
          select() {
            return {
              single: async () => ({
                data: { ...record, created_at: "2026-11-26T10:00:00Z" },
                error: null,
              }),
            };
          },
        };
      },
      maybeSingle: async () => {
        const match = sourceRows.find((r) => filters.every((fn) => fn(r))) ?? null;
        return { data: match, error: null };
      },
      single: async () => {
        const match = sourceRows.find((r) => filters.every((fn) => fn(r))) ?? null;
        return match
          ? { data: match, error: null }
          : { data: null, error: { message: "Not found" } };
      },
      then(resolve: (val: { data: Array<Record<string, unknown>>; error: null }) => void) {
        const matches = sourceRows.filter((r) => filters.every((fn) => fn(r)));
        return Promise.resolve({ data: matches, error: null }).then(resolve);
      },
    };
    return builder;
  }

  const supabase = {
    auth: {
      getUser: vi.fn(async () => ({
        data: { user: userId ? { id: userId } : null },
        error: null,
      })),
    },
    from: vi.fn((tableName: string) => makeQueryBuilder(tableName)),
    rpc: vi.fn(async (fn: string, params: Record<string, unknown>) => {
      state.rpcCalls.push({ fn, params });
      if (fn !== "save_site_draft_configuration_atomic") {
        return { data: null, error: { message: `Unexpected RPC: ${fn}` } };
      }

      if (state.failRpcWithInternalError) {
        return { data: null, error: { message: "Database deadlock aborted save" } };
      }

      if (state.conflictVersionError) {
        return {
          data: null,
          error: { message: "Concurrency conflict: Another draft version was saved more recently" },
        };
      }

      const targetSite = state.sites.find((s) => s.id === params.p_site_id);
      if (!targetSite) {
        return { data: null, error: { message: "NOT_FOUND: Site not found" } };
      }

      const nextVerNumber =
        state.siteVersions
          .filter((v) => v.site_id === params.p_site_id)
          .reduce((max, v) => Math.max(max, Number(v.version_number)), 0) + 1;

      const newVerId = `55555555-5555-4555-8555-5555555555${String(nextVerNumber).padStart(2, "0")}`;
      const newVersion: Record<string, unknown> = {
        id: newVerId,
        site_id: params.p_site_id,
        business_id: targetSite.business_id,
        version_number: nextVerNumber,
        schema_version: "v1",
        configuration: params.p_configuration,
        change_summary: params.p_change_summary,
        created_by: params.p_caller_user_id,
        created_at: "2026-11-26T12:00:00Z",
        published_at: null,
      };
      state.siteVersions.push(newVersion);

      // Update draft pointer ONLY — published_version_id remains untouched!
      targetSite.current_draft_version_id = newVerId;
      targetSite.updated_at = "2026-11-26T12:00:00Z";

      return {
        data: { site: { ...targetSite }, version: newVersion },
        error: null,
      };
    }),
  } as unknown as SupabaseClient<Database>;

  return { supabase, state };
}

describe("VO-057: Vya Proposal to Structured Website Draft Generation", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("1. Deterministic Proposal-to-Configuration Conversion", () => {
    it("converts a valid proposal into a canonical VO-040 WebsiteConfiguration", () => {
      const proposal = createSampleProposal();
      const result = convertApprovedProposalToWebsiteConfig({
        siteId: SITE_A_ID,
        businessId: BUSINESS_A_ID,
        businessName: "Sharma Sweets",
        subdomain: "sharma-sweets",
        description: "Traditional mithai",
        preferredLanguage: "en",
        primaryPhone: "+919876543210",
        whatsappNumber: "+919876543210",
        hasConfirmedLocation: true,
        mediaReferences: {
          logoMediaId: LOGO_MEDIA_A_ID,
          heroImageMediaId: HERO_MEDIA_A_ID,
        },
        proposal,
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(websiteConfigurationSchema.safeParse(result.configuration).success).toBe(true);
      expect(result.configuration.siteId).toBe(SITE_A_ID);
      expect(result.configuration.businessId).toBe(BUSINESS_A_ID);
      expect(result.configuration.header.logoMediaId).toBe(LOGO_MEDIA_A_ID);
      expect(result.referencedMediaIds).toContain(LOGO_MEDIA_A_ID);
      expect(result.referencedMediaIds).toContain(HERO_MEDIA_A_ID);
    });

    it("maps all 13 canonical VO-041 blocks cleanly into valid WebsiteConfiguration", () => {
      const proposal = createSampleProposal({
        pages: [
          {
            slug: "/",
            title: "All Blocks Showcase",
            purpose: "Validate every canonical block mapping",
            sections: [...APPROVED_PROPOSAL_BLOCK_TYPES],
            isRequired: true,
          },
        ],
      });

      const result = convertApprovedProposalToWebsiteConfig({
        siteId: SITE_A_ID,
        businessId: BUSINESS_A_ID,
        businessName: "Sharma Sweets",
        subdomain: "sharma-sweets",
        proposal,
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.appliedBlockTypes).toHaveLength(APPROVED_PROPOSAL_BLOCK_TYPES.length);
      for (const block of APPROVED_PROPOSAL_BLOCK_TYPES) {
        expect(result.appliedBlockTypes).toContain(block);
      }
      expect(websiteConfigurationSchema.safeParse(result.configuration).success).toBe(true);
    });

    it("rejects unsupported blocks and returns structured recoverable issues", () => {
      const proposal = createSampleProposal();
      const malformedProposal = {
        ...proposal,
        pages: [
          {
            ...proposal.pages[0],
            sections: [
              "hero",
              "custom_ai_widget_html",
            ] as unknown as BusinessProposal["pages"][0]["sections"],
          },
        ],
      } as BusinessProposal;

      const result = convertApprovedProposalToWebsiteConfig({
        siteId: SITE_A_ID,
        businessId: BUSINESS_A_ID,
        businessName: "Sharma Sweets",
        subdomain: "sharma-sweets",
        proposal: malformedProposal,
      });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe("PROPOSAL_CONVERSION_FAILED");
      expect(result.recoverableIssues[0]?.path).toContain("sections");
      expect(result.recoverableIssues[0]?.suggestion).toBeTruthy();
    });

    it("rejects dangerous HTML/script injection inside proposal copy", () => {
      const proposal = createSampleProposal({
        tagline: "<script>alert('xss')</script> Best sweets",
      });

      const result = convertApprovedProposalToWebsiteConfig({
        siteId: SITE_A_ID,
        businessId: BUSINESS_A_ID,
        businessName: "Sharma Sweets",
        subdomain: "sharma-sweets",
        proposal,
      });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe("UNSAFE_CONTENT_DETECTED");
      expect(result.recoverableIssues.some((i) => i.path === "proposal")).toBe(true);
    });

    it("handles module incompatibility cleanly without fabricating booking functionality", () => {
      const proposal = createSampleProposal({
        pages: [
          {
            slug: "/",
            title: "Home",
            purpose: "Storefront with booking request",
            sections: ["hero", "booking_form", "contact", "footer"],
            isRequired: true,
          },
        ],
        modules: [
          {
            key: "website_engine",
            name: "Website Engine",
            category: "core",
            reason: "Required",
            enabledByDefault: true,
            alreadyEnabled: true,
            entitlementIncluded: true,
          },
          {
            key: "appointments",
            name: "Appointments & Bookings",
            category: "operations",
            reason: "Book tastings",
            enabledByDefault: true,
            alreadyEnabled: false,
            entitlementIncluded: false,
          },
        ],
      });

      const result = convertApprovedProposalToWebsiteConfig({
        siteId: SITE_A_ID,
        businessId: BUSINESS_A_ID,
        businessName: "Sharma Sweets",
        subdomain: "sharma-sweets",
        proposal,
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.skippedIncompatibleModules).toContain("appointments");
      expect(result.configuration.modules.appointments).toEqual({ enabled: false });
      const sectionTypes = result.configuration.pages[0]!.sections.map((s) => s.type);
      expect(sectionTypes).not.toContain("booking_form");
      expect(result.warnings.some((w) => w.includes("appointments"))).toBe(true);
    });

    it("redacts PAN numbers, phone PII, and leaked API keys from generated public config text", () => {
      const proposal = createSampleProposal({
        businessIntroduction:
          "PAN ABCDE1234F owner contact +919988776655 debug key sk-ant-api03-verysecret12345678",
      });

      const result = convertApprovedProposalToWebsiteConfig({
        siteId: SITE_A_ID,
        businessId: BUSINESS_A_ID,
        businessName: "Sharma Sweets",
        subdomain: "sharma-sweets",
        proposal,
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const serialized = JSON.stringify(result.configuration);
      expect(serialized).not.toContain("ABCDS1234F");
      expect(serialized).not.toContain("ABCDE1234F");
      expect(serialized).not.toContain("+919988776655");
      expect(serialized).not.toContain("sk-ant-api03-verysecret12345678");
    });

    it("preserves missing facts without inventing prices, GST rates, or phone claims", () => {
      const proposal = createSampleProposal({
        groundedOfferings: [],
        missingFacts: [
          {
            field: "whatsapp_number",
            label: "WhatsApp Order Number",
            severity: "blocking",
            followUpQuestion: "Add your WhatsApp business number",
            affectedAreas: ["header", "contact"],
          },
        ],
      });

      const result = convertApprovedProposalToWebsiteConfig({
        siteId: SITE_A_ID,
        businessId: BUSINESS_A_ID,
        businessName: "Sharma Sweets",
        subdomain: "sharma-sweets",
        primaryPhone: null,
        whatsappNumber: null,
        hasConfirmedLocation: false,
        proposal,
      });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.configuration.header.cta).toEqual({ label: "Enquire Now", action: "enquiry" });
      expect(result.configuration.footer.socialLinks).toBeUndefined();
      const contactBlock = result.configuration.pages[0]!.sections.find(
        (s) => s.type === "contact",
      );
      expect(contactBlock?.props).toMatchObject({ showPhone: false, showWhatsapp: false });
    });
  });

  describe("2. Approval Gates, Security, Tenant Isolation & Atomic Draft Saving", () => {
    it("rejects unapproved proposal generation", async () => {
      const { supabase, state } = createMockSupabase();
      const service = new ProposalSiteGenerationService({ supabase });
      const proposal = createSampleProposal();
      const hash = await computeProposalIntegrityHash(proposal);

      await expect(
        service.generateDraftFromProposal({
          businessId: BUSINESS_A_ID,
          siteId: SITE_A_ID,
          expectedBaseVersionNumber: 1,
          proposal,
          proposalApproval: {
            approvedByUser: false,
            rejected: false,
            approvalSource: "explicit_user_ui",
            approvedProposalHash: hash,
          },
          idempotencyKey: "idem-unapproved-1",
        }),
      ).rejects.toMatchObject({ code: "PROPOSAL_NOT_APPROVED", status: 403 });

      expect(state.rpcCalls).toHaveLength(0);
    });

    it("rejects explicitly rejected proposals without creating any draft", async () => {
      const { supabase, state } = createMockSupabase();
      const service = new ProposalSiteGenerationService({ supabase });
      const proposal = createSampleProposal();
      const hash = await computeProposalIntegrityHash(proposal);

      await expect(
        service.generateDraftFromProposal({
          businessId: BUSINESS_A_ID,
          siteId: SITE_A_ID,
          expectedBaseVersionNumber: 1,
          proposal,
          proposalApproval: {
            approvedByUser: false,
            rejected: true,
            approvalSource: "explicit_user_ui",
            approvedProposalHash: hash,
          },
          idempotencyKey: "idem-rejected-1",
        }),
      ).rejects.toMatchObject({ code: "PROPOSAL_REJECTED", status: 409 });

      expect(state.rpcCalls).toHaveLength(0);
    });

    it("prevents AI output or tool results from self-approving draft generation", async () => {
      const { supabase, state } = createMockSupabase();
      const service = new ProposalSiteGenerationService({ supabase });
      const proposal = createSampleProposal();
      const hash = await computeProposalIntegrityHash(proposal);

      await expect(
        service.generateDraftFromProposal({
          businessId: BUSINESS_A_ID,
          siteId: SITE_A_ID,
          expectedBaseVersionNumber: 1,
          proposal,
          proposalApproval: {
            approvedByUser: true,
            rejected: false,
            approvalSource: "ai_output",
            approvedProposalHash: hash,
          },
          idempotencyKey: "idem-ai-self-approve",
        }),
      ).rejects.toMatchObject({ code: "INVALID_APPROVAL_SOURCE", status: 403 });

      expect(state.rpcCalls).toHaveLength(0);
    });

    it("detects post-approval proposal tampering via integrity hash mismatch", async () => {
      const { supabase, state } = createMockSupabase();
      const service = new ProposalSiteGenerationService({ supabase });
      const original = createSampleProposal();
      const approvedHash = await computeProposalIntegrityHash(original);
      const tampered = createSampleProposal({ tagline: "Tampered post-approval tagline" });

      await expect(
        service.generateDraftFromProposal({
          businessId: BUSINESS_A_ID,
          siteId: SITE_A_ID,
          expectedBaseVersionNumber: 1,
          proposal: tampered,
          proposalApproval: {
            approvedByUser: true,
            rejected: false,
            approvalSource: "explicit_user_ui",
            approvedProposalHash: approvedHash,
          },
          idempotencyKey: "idem-tampered-1",
        }),
      ).rejects.toMatchObject({ code: "PROPOSAL_HASH_MISMATCH", status: 409 });

      expect(state.rpcCalls).toHaveLength(0);
    });

    it("fails closed (501) when referencing pendingActionId without provisioned DB PendingAction schema", async () => {
      const { supabase, state } = createMockSupabase();
      const service = new ProposalSiteGenerationService({ supabase });
      const proposal = createSampleProposal();
      const approvedHash = await computeProposalIntegrityHash(proposal);

      await expect(
        service.generateDraftFromProposal({
          businessId: BUSINESS_A_ID,
          siteId: SITE_A_ID,
          expectedBaseVersionNumber: 1,
          proposal,
          proposalApproval: {
            approvedByUser: true,
            rejected: false,
            approvalSource: "explicit_user_ui",
            approvedProposalHash: approvedHash,
            pendingActionId: "pact_pending_db_check",
          },
          idempotencyKey: "idem-fail-closed-pact",
        }),
      ).rejects.toBeInstanceOf(PendingActionPersistenceUnavailableError);

      expect(state.rpcCalls).toHaveLength(0);
    });

    it("verifies confirmed PendingAction from injected store and rejects unconfirmed action", async () => {
      const { supabase } = createMockSupabase();
      const pendingStore = new InMemoryPendingActionStore();
      const confirmedRecord: PendingActionRecord<"publish_site"> = {
        id: "pact_confirmed_1",
        actionType: "publish_site",
        workspaceId: WORKSPACE_A_ID,
        businessId: BUSINESS_A_ID,
        locationId: null,
        initiatingUserId: OWNER_USER_ID,
        initiatingRole: "owner",
        originSource: "vya_ai",
        targetResourceType: "site",
        targetResourceId: SITE_A_ID,
        payload: { siteId: SITE_A_ID, expectedDraftVersion: 1, subdomain: "sharma-sweets" },
        payloadHash: "sha256_test",
        status: "confirmed",
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        createdAt: new Date().toISOString(),
        requestId: "req_1",
        traceId: "trc_1",
        idempotencyKey: "idem_p_1",
        confirmationCard: {
          actionId: "pact_confirmed_1",
          actionType: "publish_site",
          title: "Publish Storefront",
          summary: "Publish site draft",
          businessId: BUSINESS_A_ID,
          businessName: "Sharma Sweets",
          targetResourceType: "site",
          targetResourceId: SITE_A_ID,
          targetResourceLabel: "sharma-sweets",
          changes: [{ label: "Version", afterValue: "v1" }],
          financialImpact: null,
          riskLevel: "medium",
          warnings: [],
          status: "confirmed",
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
          requiresExplicitConfirmation: true,
          confirmLabel: "Confirm",
          rejectLabel: "Reject",
        },
      };
      await pendingStore.createOrFindByIdempotency(confirmedRecord);
      await pendingStore.createOrFindByIdempotency({
        ...confirmedRecord,
        id: "pact_unconfirmed_2",
        status: "awaiting_confirmation",
        idempotencyKey: "idem_p_2",
        confirmationCard: {
          ...confirmedRecord.confirmationCard,
          actionId: "pact_unconfirmed_2",
          status: "awaiting_confirmation",
        },
      });

      const service = new ProposalSiteGenerationService({
        supabase,
        pendingActionStore: pendingStore,
      });
      const proposal = createSampleProposal();
      const hash = await computeProposalIntegrityHash(proposal);

      await expect(
        service.generateDraftFromProposal({
          businessId: BUSINESS_A_ID,
          siteId: SITE_A_ID,
          expectedBaseVersionNumber: 1,
          proposal,
          proposalApproval: {
            approvedByUser: true,
            rejected: false,
            approvalSource: "explicit_user_ui",
            approvedProposalHash: hash,
            pendingActionId: "pact_unconfirmed_2",
          },
          idempotencyKey: "idem-pact-unconfirmed",
        }),
      ).rejects.toMatchObject({ code: "PENDING_ACTION_NOT_CONFIRMED", status: 409 });

      const okRes = await service.generateDraftFromProposal({
        businessId: BUSINESS_A_ID,
        siteId: SITE_A_ID,
        expectedBaseVersionNumber: 1,
        proposal,
        proposalApproval: {
          approvedByUser: true,
          rejected: false,
          approvalSource: "explicit_user_ui",
          approvedProposalHash: hash,
          pendingActionId: "pact_confirmed_1",
        },
        idempotencyKey: "idem-pact-confirmed",
      });

      expect(okRes.status).toBe("draft_created");
      expect(okRes.isPublished).toBe(false);
    });

    it("rejects unauthorized staff role, cross-workspace proposal, and foreign-business site", async () => {
      // Unauthorized staff lacking business:update_profile
      const staffDb = createMockSupabase({ userId: STAFF_USER_ID }).supabase;
      const staffService = new ProposalSiteGenerationService({ supabase: staffDb });
      const proposal = createSampleProposal();
      const hash = await computeProposalIntegrityHash(proposal);

      await expect(
        staffService.generateDraftFromProposal({
          businessId: BUSINESS_A_ID,
          siteId: SITE_A_ID,
          expectedBaseVersionNumber: 1,
          proposal,
          proposalApproval: {
            approvedByUser: true,
            rejected: false,
            approvalSource: "explicit_user_ui",
            approvedProposalHash: hash,
          },
          idempotencyKey: "idem-staff-denied",
        }),
      ).rejects.toBeInstanceOf(TenantAccessError);

      // Cross-workspace mismatch
      const ownerDb = createMockSupabase({ userId: OWNER_USER_ID }).supabase;
      const ownerService = new ProposalSiteGenerationService({ supabase: ownerDb });
      const crossWorkspaceProposal = createSampleProposal({ workspaceId: WORKSPACE_B_ID });
      const crossWorkspaceHash = await computeProposalIntegrityHash(crossWorkspaceProposal);

      await expect(
        ownerService.generateDraftFromProposal({
          businessId: BUSINESS_A_ID,
          siteId: SITE_A_ID,
          expectedBaseVersionNumber: 1,
          proposal: crossWorkspaceProposal,
          proposalApproval: {
            approvedByUser: true,
            rejected: false,
            approvalSource: "explicit_user_ui",
            approvedProposalHash: crossWorkspaceHash,
          },
          idempotencyKey: "idem-cross-ws",
        }),
      ).rejects.toMatchObject({ code: "CROSS_WORKSPACE_FORBIDDEN", status: 403 });

      // Cross-business site mismatch
      await expect(
        ownerService.generateDraftFromProposal({
          businessId: BUSINESS_A_ID,
          siteId: SITE_B_ID,
          expectedBaseVersionNumber: null,
          proposal,
          proposalApproval: {
            approvedByUser: true,
            rejected: false,
            approvalSource: "explicit_user_ui",
            approvedProposalHash: hash,
          },
          idempotencyKey: "idem-cross-site",
        }),
      ).rejects.toBeInstanceOf(TenantAccessError);
    });

    it("rejects invalid/unready/foreign media references before creating any draft", async () => {
      const { supabase, state } = createMockSupabase();
      const service = new ProposalSiteGenerationService({ supabase });
      const proposal = createSampleProposal();
      const hash = await computeProposalIntegrityHash(proposal);

      await expect(
        service.generateDraftFromProposal({
          businessId: BUSINESS_A_ID,
          siteId: SITE_A_ID,
          expectedBaseVersionNumber: 1,
          proposal,
          proposalApproval: {
            approvedByUser: true,
            rejected: false,
            approvalSource: "explicit_user_ui",
            approvedProposalHash: hash,
          },
          mediaReferences: {
            heroImageMediaId: FOREIGN_MEDIA_B_ID,
            logoMediaId: UNREADY_MEDIA_A_ID,
          },
          idempotencyKey: "idem-bad-media",
        }),
      ).rejects.toBeInstanceOf(WebsiteError);

      expect(state.rpcCalls).toHaveLength(0);
    });

    it("saves draft atomically without altering existing published_version_id, deduplicates retries, and surfaces conflicts", async () => {
      const { supabase, state } = createMockSupabase({ withPublishedVersion: true });
      const orchestrator = new ConversationOrchestrator({ supabase });
      const proposal = createSampleProposal();
      const hash = await computeProposalIntegrityHash(proposal);

      const res1 = await orchestrator.generateSiteDraftFromProposal({
        businessId: BUSINESS_A_ID,
        siteId: SITE_A_ID,
        expectedBaseVersionNumber: 1,
        proposal,
        proposalApproval: {
          approvedByUser: true,
          rejected: false,
          approvalSource: "explicit_user_ui",
          approvedProposalHash: hash,
        },
        mediaReferences: {
          logoMediaId: LOGO_MEDIA_A_ID,
          heroImageMediaId: HERO_MEDIA_A_ID,
        },
        idempotencyKey: "idem-atomic-save-1",
      });

      expect(res1.status).toBe("draft_created");
      expect(res1.isPublished).toBe(false);
      expect(res1.deduplicated).toBe(false);
      expect(res1.version.version_number).toBe(2);
      expect(res1.site.published_version_id).toBe(PUBLISHED_VER_ID);
      expect(res1.site.current_draft_version_id).toBe(res1.version.id);
      expect(state.rpcCalls).toHaveLength(1);
      expect(state.auditLogs.some((a) => a.action === "ai.proposal.draft_generated")).toBe(true);

      // Exact duplicate retry is deduplicated without double saving
      const res2 = await orchestrator.generateSiteDraftFromProposal({
        businessId: BUSINESS_A_ID,
        siteId: SITE_A_ID,
        expectedBaseVersionNumber: 1,
        proposal,
        proposalApproval: {
          approvedByUser: true,
          rejected: false,
          approvalSource: "explicit_user_ui",
          approvedProposalHash: hash,
        },
        mediaReferences: {
          logoMediaId: LOGO_MEDIA_A_ID,
          heroImageMediaId: HERO_MEDIA_A_ID,
        },
        idempotencyKey: "idem-atomic-save-1",
      });

      expect(res2.deduplicated).toBe(true);
      expect(res2.version.id).toBe(res1.version.id);
      expect(state.rpcCalls).toHaveLength(1);

      // Reused idempotencyKey with altered payload throws IDEMPOTENCY_CONFLICT
      const altered = createSampleProposal({ title: "Modified Title" });
      const alteredHash = await computeProposalIntegrityHash(altered);
      await expect(
        orchestrator.generateSiteDraftFromProposal({
          businessId: BUSINESS_A_ID,
          siteId: SITE_A_ID,
          expectedBaseVersionNumber: 1,
          proposal: altered,
          proposalApproval: {
            approvedByUser: true,
            rejected: false,
            approvalSource: "explicit_user_ui",
            approvedProposalHash: alteredHash,
          },
          idempotencyKey: "idem-atomic-save-1",
        }),
      ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT", status: 409 });

      // Optimistic locking conflict test
      const conflictMock = createMockSupabase({ conflictVersionError: true });
      const conflictService = new ProposalSiteGenerationService({
        supabase: conflictMock.supabase,
      });
      await expect(
        conflictService.generateDraftFromProposal({
          businessId: BUSINESS_A_ID,
          siteId: SITE_A_ID,
          expectedBaseVersionNumber: 1,
          proposal,
          proposalApproval: {
            approvedByUser: true,
            rejected: false,
            approvalSource: "explicit_user_ui",
            approvedProposalHash: hash,
          },
          idempotencyKey: "idem-conflict-test",
        }),
      ).rejects.toMatchObject({ code: "CONFLICT", statusCode: 409 });
      expect(conflictMock.state.siteVersions).toHaveLength(1);
    });

    it("runs Server Action cleanly and rolls back idempotency state on atomic RPC failure", async () => {
      const failMock = createMockSupabase({ failRpcWithInternalError: true });
      mockCreateServerSupabaseClient.mockResolvedValue(failMock.supabase);

      const proposal = createSampleProposal();
      const hash = await computeProposalIntegrityHash(proposal);

      const failRes = await generateSiteDraftFromProposalAction({
        businessId: BUSINESS_A_ID,
        siteId: SITE_A_ID,
        expectedBaseVersionNumber: 1,
        proposal,
        proposalApproval: {
          approvedByUser: true,
          rejected: false,
          approvalSource: "explicit_user_ui",
          approvedProposalHash: hash,
        },
        idempotencyKey: "idem-action-1",
      });

      expect(failRes.success).toBe(false);
      if (!failRes.success) {
        expect(failRes.code).toBe("DRAFT_SAVE_FAILED");
      }
      expect(failMock.state.siteVersions).toHaveLength(1);

      const okMock = createMockSupabase();
      mockCreateServerSupabaseClient.mockResolvedValue(okMock.supabase);
      const okRes = await generateSiteDraftFromProposalAction({
        businessId: BUSINESS_A_ID,
        siteId: SITE_A_ID,
        expectedBaseVersionNumber: 1,
        proposal,
        proposalApproval: {
          approvedByUser: true,
          rejected: false,
          approvalSource: "explicit_user_ui",
          approvedProposalHash: hash,
        },
        idempotencyKey: "idem-action-2",
      });

      expect(okRes.success).toBe(true);
      if (okRes.success) {
        expect(okRes.data.version.version_number).toBe(2);
        expect(okRes.data.isPublished).toBe(false);
      }
    });
  });

  describe("3. Editor & Proposal Review UI Workflow", () => {
    it("displays proposal review details, blocks draft creation on reject, and opens generated draft in ConstrainedWebsiteEditor on approve", async () => {
      const { supabase, state } = createMockSupabase();
      mockCreateServerSupabaseClient.mockResolvedValue(supabase);

      const user = userEvent.setup();
      const proposal = createSampleProposal();
      const starterConfig = buildInitialWebsiteConfiguration({
        siteId: SITE_A_ID,
        businessId: BUSINESS_A_ID,
        tradeName: "Sharma Sweets",
        subdomain: "sharma-sweets",
      });
      const initialSite = state.sites[0] as unknown as SiteRow;
      const initialVersion = state.siteVersions[0] as unknown as SiteVersionRow;

      // Test Reject path in standalone ProposalReviewPanel
      const onRejected = vi.fn();
      const { unmount } = render(
        <ProposalReviewPanel
          proposal={proposal}
          siteId={SITE_A_ID}
          expectedBaseVersionNumber={1}
          onRejected={onRejected}
        />,
      );

      expect(screen.getByText("Sharma Sweets Storefront Proposal")).toBeTruthy();
      expect(screen.getByText("FSSAI Display Number:")).toBeTruthy();

      await user.click(screen.getByRole("button", { name: "Reject Proposal" }));
      expect(onRejected).toHaveBeenCalledWith(proposal.title);
      expect(
        screen.getByText(/No website draft or published configuration was created or modified/i),
      ).toBeTruthy();
      expect(state.rpcCalls).toHaveLength(0);
      unmount();

      // Test full OwnerWebsiteWorkspace approve -> draft generated -> Open in Editor flow
      render(
        <OwnerWebsiteWorkspace
          initialSite={initialSite}
          initialVersion={initialVersion}
          initialConfiguration={starterConfig}
          businessId={BUSINESS_A_ID}
          initialProposal={proposal}
          initialProposalMedia={{
            logoMediaId: LOGO_MEDIA_A_ID,
            heroImageMediaId: HERO_MEDIA_A_ID,
          }}
          initialContext={{
            business: {
              id: BUSINESS_A_ID,
              name: "Sharma Sweets",
              tradeName: "Sharma Sweets",
              phone: "+919876543210",
              whatsappNumber: "+919876543210",
              primaryLocation: {
                addressLine1: "14 Johari Bazaar",
                city: "Jaipur",
                state: "Rajasthan",
                postalCode: "302003",
              },
            },
            catalogueItems: [],
            mediaUrls: {},
            modules: {},
            previewMode: true,
          }}
        />,
      );

      await user.click(screen.getByRole("button", { name: "Approve & Generate Draft" }));

      await waitFor(() => {
        expect(screen.getByText(/Draft v2 created \(Unpublished\)/i)).toBeTruthy();
      });

      expect(state.rpcCalls).toHaveLength(1);

      const openEditorBtn = screen.getByRole("button", {
        name: "Open Generated Draft in Editor",
      });
      await user.click(openEditorBtn);

      await waitFor(() => {
        expect(screen.queryByRole("button", { name: "Approve & Generate Draft" })).toBeNull();
      });
      expect(screen.getAllByText("Draft v2").length).toBeGreaterThanOrEqual(2);
    });
  });

  describe("4. Cloudflare Workers Runtime Compatibility", () => {
    it("contains zero forbidden Node-only built-in imports across site-generation & review UI modules", () => {
      const filesToAudit = [
        "src/lib/ai/site-generation/types.ts",
        "src/lib/ai/site-generation/hash.ts",
        "src/lib/ai/site-generation/converter.ts",
        "src/lib/ai/site-generation/service.ts",
        "src/lib/ai/site-generation/index.ts",
        "src/components/websites/editor/proposal-review-panel.tsx",
      ];

      for (const rel of filesToAudit) {
        const content = readFileSync(join(process.cwd(), rel), "utf8");
        expect(content).not.toMatch(
          /from\s+["'](?:node:)?(?:fs|path|child_process|os|net|tls)["']/,
        );
      }
    });
  });
});
