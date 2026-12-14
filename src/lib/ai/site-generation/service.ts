import type { SupabaseClient } from "@supabase/supabase-js";
import { recordAuditEvent } from "@/lib/audit/service";
import { assertBusinessAccess } from "@/lib/auth/tenant-access";
import type { BusinessRow, ContactConfiguration } from "@/lib/businesses/types";
import type { Database } from "@/lib/supabase/types";
import { getSiteById, saveSiteDraftConfiguration } from "@/lib/websites/service";
import { sanitizeSecretText } from "../errors";
import {
  UnprovisionedDurablePendingActionStore,
  type IPendingActionStore,
} from "../pending-actions/store";
import { computeProposalIntegrityHash, convertApprovedProposalToWebsiteConfig } from "./converter";
import {
  ProposalSiteGenerationRequestSchema,
  type GenerateSiteDraftFromProposalResult,
  type ProposalConversionIssue,
  type ProposalSiteGenerationRequest,
  type ProposalSiteGenerationRequestInput,
  type ProposalToWebsiteConversionResult,
} from "./types";

export class ProposalSiteGenerationError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly status: number = 400,
    public readonly recoverableIssues: readonly ProposalConversionIssue[] = [],
  ) {
    super(sanitizeSecretText(message));
    this.name = "ProposalSiteGenerationError";
  }
}

export interface ProposalSiteGenerationServiceConfig {
  supabase?: SupabaseClient<Database>;
  pendingActionStore?: IPendingActionStore;
}

interface IdempotencyEntry {
  readonly proposalHash: string;
  readonly promise: Promise<GenerateSiteDraftFromProposalResult>;
}

/**
 * Generates and atomically saves a versioned draft website (`VO-040`) from an
 * explicitly user-approved Vya AI BusinessProposal (`VO-054`), enforcing
 * human confirmation, payload integrity, module compatibility, media ownership,
 * tenant isolation, and fail-closed PendingAction lookup when referenced (`VO-057`).
 */
export class ProposalSiteGenerationService {
  private readonly supabase?: SupabaseClient<Database>;
  private readonly pendingActionStore: IPendingActionStore;
  private readonly idempotencyCache = new Map<string, IdempotencyEntry>();

  constructor(config: ProposalSiteGenerationServiceConfig = {}) {
    this.supabase = config.supabase;
    this.pendingActionStore =
      config.pendingActionStore ?? new UnprovisionedDurablePendingActionStore();
  }

  /**
   * Previews conversion of a BusinessProposal to a structured `WebsiteConfiguration`
   * using server-verified business metadata without saving a draft version.
   */
  async previewConversion(
    rawInput: ProposalSiteGenerationRequestInput,
    supabaseOverride?: SupabaseClient<Database>,
  ): Promise<ProposalToWebsiteConversionResult> {
    const parsed = ProposalSiteGenerationRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      return {
        ok: false,
        code: "VALIDATION_FAILED",
        message: "Proposal site-generation request failed schema validation",
        recoverableIssues: parsed.error.issues.map((issue) => ({
          path: issue.path.join(".") || "request",
          message: issue.message,
          suggestion: "Correct the invalid field and retry conversion",
        })),
      };
    }

    const req = parsed.data;
    const db = supabaseOverride ?? this.supabase;
    if (!db) {
      throw new ProposalSiteGenerationError(
        "Database client is required for authorized proposal preview",
        "SERVICE_UNAVAILABLE",
        500,
      );
    }

    if (req.proposal.businessId !== req.businessId) {
      throw new ProposalSiteGenerationError(
        "Proposal businessId does not match target businessId",
        "TENANT_MISMATCH",
        403,
      );
    }

    const access = await assertBusinessAccess(db, req.businessId, {
      requiredPermission: "business:update_profile",
    });

    if (
      !access.business.workspace_id ||
      access.business.workspace_id !== req.proposal.workspaceId
    ) {
      throw new ProposalSiteGenerationError(
        "Proposal workspaceId does not match authorized business workspace",
        "CROSS_WORKSPACE_FORBIDDEN",
        403,
      );
    }

    const site = await getSiteById(db, req.siteId);
    if (!site) {
      throw new ProposalSiteGenerationError("Target site not found", "SITE_NOT_FOUND", 404);
    }
    if (site.business_id !== access.business.id) {
      throw new ProposalSiteGenerationError(
        "Target site belongs to a different business",
        "TENANT_MISMATCH",
        403,
      );
    }

    const env = await this.loadConversionContextMetadata(db, access.business.id);
    const contact = (access.business.contact_configuration as ContactConfiguration | null) ?? {};

    return convertApprovedProposalToWebsiteConfig({
      siteId: site.id,
      businessId: access.business.id,
      businessName: access.business.trade_name || access.business.legal_name,
      subdomain: site.subdomain,
      description: access.business.description,
      preferredLanguage: access.business.preferred_language,
      primaryPhone: contact.primary_phone ?? null,
      whatsappNumber: contact.whatsapp_number ?? null,
      hasConfirmedLocation: env.hasConfirmedLocation,
      enabledBusinessModuleKeys: env.enabledBusinessModuleKeys,
      availablePlatformModuleKeys: env.availablePlatformModuleKeys,
      mediaReferences: req.mediaReferences,
      proposal: req.proposal,
    });
  }

  /**
   * Translates a confirmed proposal into a structured `WebsiteConfiguration` JSON
   * and atomically saves a new immutable `site_versions` draft (`VO-040`).
   * Never auto-publishes the draft (`sites.published_version_id` remains untouched).
   */
  async generateDraftFromProposal(
    rawInput: ProposalSiteGenerationRequestInput,
    supabaseOverride?: SupabaseClient<Database>,
  ): Promise<GenerateSiteDraftFromProposalResult> {
    const parsed = ProposalSiteGenerationRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      const issues: ProposalConversionIssue[] = parsed.error.issues.map((issue) => ({
        path: issue.path.join(".") || "request",
        message: issue.message,
        suggestion: "Review the required request fields and resubmit",
      }));
      throw new ProposalSiteGenerationError(
        "Proposal site-generation request failed validation",
        "VALIDATION_FAILED",
        400,
        issues,
      );
    }

    const req = parsed.data;
    const requestId = req.requestId || crypto.randomUUID();
    const traceId = req.traceId || crypto.randomUUID();

    // 1. Explicit human approval gate — never trust AI/tool self-approval
    if (req.proposalApproval.rejected) {
      throw new ProposalSiteGenerationError(
        "Rejected proposals cannot generate a website draft",
        "PROPOSAL_REJECTED",
        409,
      );
    }

    if (!req.proposalApproval.approvedByUser) {
      throw new ProposalSiteGenerationError(
        "Explicit user confirmation is required before creating a website draft",
        "PROPOSAL_NOT_APPROVED",
        403,
      );
    }

    if (req.proposalApproval.approvalSource !== "explicit_user_ui") {
      throw new ProposalSiteGenerationError(
        "Only explicit user UI approval can authorize website draft creation",
        "INVALID_APPROVAL_SOURCE",
        403,
      );
    }

    // 2. Verify tamper-evident proposal integrity hash
    const actualHash = await computeProposalIntegrityHash(req.proposal);
    if (actualHash !== req.proposalApproval.approvedProposalHash) {
      throw new ProposalSiteGenerationError(
        "Proposal payload changed after approval; explicit re-approval is required",
        "PROPOSAL_HASH_MISMATCH",
        409,
      );
    }

    // 3. Server-side tenant & permission authorization
    const db = supabaseOverride ?? this.supabase;
    if (!db) {
      throw new ProposalSiteGenerationError(
        "Database client is required for website draft generation",
        "SERVICE_UNAVAILABLE",
        500,
      );
    }

    if (req.proposal.businessId !== req.businessId) {
      throw new ProposalSiteGenerationError(
        "Proposal businessId does not match target businessId",
        "TENANT_MISMATCH",
        403,
      );
    }

    const access = await assertBusinessAccess(db, req.businessId, {
      requiredPermission: "business:update_profile",
    });

    if (
      !access.business.workspace_id ||
      access.business.workspace_id !== req.proposal.workspaceId
    ) {
      throw new ProposalSiteGenerationError(
        "Proposal workspaceId does not match authorized business workspace",
        "CROSS_WORKSPACE_FORBIDDEN",
        403,
      );
    }

    // 4. Optional durable PendingAction verification (fail-closed if DB table absent)
    if (req.proposalApproval.pendingActionId) {
      const pending = await this.pendingActionStore.getActionById({
        workspaceId: access.business.workspace_id,
        businessId: access.business.id,
        actionId: req.proposalApproval.pendingActionId,
      });

      if (!pending) {
        throw new ProposalSiteGenerationError(
          "Referenced PendingAction confirmation record was not found",
          "PENDING_ACTION_NOT_FOUND",
          404,
        );
      }

      if (pending.status !== "confirmed" && pending.status !== "completed") {
        throw new ProposalSiteGenerationError(
          `PendingAction must be explicitly confirmed (current status: ${pending.status})`,
          "PENDING_ACTION_NOT_CONFIRMED",
          409,
        );
      }
    }

    // 5. Deduplicate concurrent or repeated submissions within tenant+site scope
    const scopeKey = `${access.business.workspace_id}:${access.business.id}:${req.siteId}:${req.idempotencyKey}`;
    const existing = this.idempotencyCache.get(scopeKey);
    if (existing) {
      if (existing.proposalHash !== actualHash) {
        throw new ProposalSiteGenerationError(
          "Idempotency key was already used with a different proposal payload",
          "IDEMPOTENCY_CONFLICT",
          409,
        );
      }
      const prior = await existing.promise;
      return {
        ...prior,
        deduplicated: true,
        requestId,
        traceId,
      };
    }

    const executionPromise = this.executeDraftGeneration({
      db,
      req,
      accessBusiness: access.business,
      callerUserId: access.callerUserId,
      proposalHash: actualHash,
      requestId,
      traceId,
    });

    this.idempotencyCache.set(scopeKey, {
      proposalHash: actualHash,
      promise: executionPromise,
    });

    try {
      return await executionPromise;
    } catch (error) {
      this.idempotencyCache.delete(scopeKey);
      throw error;
    }
  }

  private async executeDraftGeneration(params: {
    db: SupabaseClient<Database>;
    req: ProposalSiteGenerationRequest;
    accessBusiness: BusinessRow;
    callerUserId: string;
    proposalHash: string;
    requestId: string;
    traceId: string;
  }): Promise<GenerateSiteDraftFromProposalResult> {
    const { db, req, accessBusiness, callerUserId, proposalHash, requestId, traceId } = params;

    const site = await getSiteById(db, req.siteId);
    if (!site) {
      throw new ProposalSiteGenerationError("Target site not found", "SITE_NOT_FOUND", 404);
    }

    if (site.business_id !== accessBusiness.id) {
      throw new ProposalSiteGenerationError(
        "Target site belongs to a different business",
        "TENANT_MISMATCH",
        403,
      );
    }

    const env = await this.loadConversionContextMetadata(db, accessBusiness.id);
    const contact = (accessBusiness.contact_configuration as ContactConfiguration | null) ?? {};

    const conversion = convertApprovedProposalToWebsiteConfig({
      siteId: site.id,
      businessId: accessBusiness.id,
      businessName: accessBusiness.trade_name || accessBusiness.legal_name,
      subdomain: site.subdomain,
      description: accessBusiness.description,
      preferredLanguage: accessBusiness.preferred_language,
      primaryPhone: contact.primary_phone ?? null,
      whatsappNumber: contact.whatsapp_number ?? null,
      hasConfirmedLocation: env.hasConfirmedLocation,
      enabledBusinessModuleKeys: env.enabledBusinessModuleKeys,
      availablePlatformModuleKeys: env.availablePlatformModuleKeys,
      mediaReferences: req.mediaReferences,
      proposal: req.proposal,
    });

    if (!conversion.ok) {
      throw new ProposalSiteGenerationError(
        conversion.message,
        conversion.code,
        400,
        conversion.recoverableIssues,
      );
    }

    const changeSummary = (
      req.changeSummary ||
      `Vya AI proposal draft: ${req.proposal.title.replace(/\s+/g, " ").trim()}`
    ).slice(0, 255);

    const saveResult = await saveSiteDraftConfiguration(db, callerUserId, {
      siteId: site.id,
      configuration: conversion.configuration,
      changeSummary,
      expectedBaseVersionNumber: req.expectedBaseVersionNumber,
    });

    // Safe append-only audit log (does not alter generated draft if audit store is unmocked)
    try {
      await recordAuditEvent(db, {
        workspaceId: accessBusiness.workspace_id ?? req.proposal.workspaceId,
        businessId: accessBusiness.id,
        actorUserId: callerUserId,
        action: "ai.proposal.draft_generated",
        resource: `site:${site.id}`,
        metadata: {
          siteId: site.id,
          versionNumber: saveResult.version.version_number,
          proposalTitle: req.proposal.title,
          proposalHash,
          appliedBlockTypes: conversion.appliedBlockTypes,
          skippedIncompatibleModules: conversion.skippedIncompatibleModules,
          requestId,
          traceId,
        },
      });
    } catch {
      // Audit logging must not roll back an already committed atomic draft version
    }

    return {
      status: "draft_created",
      isPublished: false,
      site: saveResult.site,
      version: saveResult.version,
      configuration: conversion.configuration,
      warnings: conversion.warnings,
      skippedIncompatibleModules: conversion.skippedIncompatibleModules,
      proposalHash,
      idempotencyKey: req.idempotencyKey,
      deduplicated: false,
      requestId,
      traceId,
      editorRoute: "/dashboard/website",
    };
  }

  private async loadConversionContextMetadata(
    db: SupabaseClient<Database>,
    businessId: string,
  ): Promise<{
    hasConfirmedLocation: boolean;
    enabledBusinessModuleKeys?: ReadonlySet<string>;
    availablePlatformModuleKeys?: ReadonlySet<string>;
  }> {
    let hasConfirmedLocation = false;
    try {
      const { data: primaryLoc } = await db
        .from("locations")
        .select("id")
        .eq("business_id", businessId)
        .eq("is_primary", true)
        .maybeSingle();
      hasConfirmedLocation = Boolean(primaryLoc?.id);
    } catch {
      hasConfirmedLocation = false;
    }

    let enabledBusinessModuleKeys: ReadonlySet<string> | undefined;
    try {
      const { data: bizModules } = await db
        .from("business_modules")
        .select("module_key, is_enabled")
        .eq("business_id", businessId);
      if (Array.isArray(bizModules) && bizModules.length > 0) {
        enabledBusinessModuleKeys = new Set(
          bizModules.filter((m) => m.is_enabled).map((m) => m.module_key),
        );
      }
    } catch {
      enabledBusinessModuleKeys = undefined;
    }

    let availablePlatformModuleKeys: ReadonlySet<string> | undefined;
    try {
      const { data: platformModules } = await db.from("platform_modules").select("key, status");
      if (Array.isArray(platformModules) && platformModules.length > 0) {
        availablePlatformModuleKeys = new Set(
          platformModules
            .filter((pm) => pm.status !== "coming_soon" && pm.status !== "deprecated")
            .map((pm) => pm.key),
        );
      }
    } catch {
      availablePlatformModuleKeys = undefined;
    }

    return {
      hasConfirmedLocation,
      enabledBusinessModuleKeys,
      availablePlatformModuleKeys,
    };
  }
}
