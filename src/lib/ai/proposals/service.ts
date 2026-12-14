import type { SupabaseClient } from "@supabase/supabase-js";
import { assertBusinessAccess, TenantAccessError } from "@/lib/auth/tenant-access";
import { normalizePlanId } from "@/lib/plans/constants";
import type { Database } from "@/lib/supabase/types";
import { AiInvalidRequestError } from "../errors";
import { AiGatewayService, getAiGateway } from "../gateway";
import type { AuthorizedConversationActor, IConversationAuthorizer } from "../orchestrator/types";
import { PromptRegistry, defaultPromptRegistry } from "../prompts/registry";
import { SupportedLanguageSchema, type SupportedLanguage } from "../prompts/types";
import { ReadOnlyToolRegistry, getReadOnlyToolRegistry } from "../tools/registry";
import type { AiTenantContext } from "../types";
import { collectGroundedProposalFacts, reconcileAndValidateProposal } from "./grounder";
import { buildProposalAssembledPrompt } from "./prompt";
import { UnprovisionedDurableProposalStore, type IProposalDraftStore } from "./store";
import {
  ProposalGenerationRequestSchema,
  type ProposalGenerationRequest,
  type ProposalGenerationRequestInput,
  type ProposalGenerationResult,
} from "./types";

export interface ProposalGenerationServiceConfig {
  gateway?: AiGatewayService;
  promptRegistry?: PromptRegistry;
  toolRegistry?: ReadOnlyToolRegistry;
  draftStore?: IProposalDraftStore;
  authorizer?: IConversationAuthorizer;
  supabase?: SupabaseClient<Database>;
}

/**
 * Vya Proposal Generation Service (`VO-054`).
 * - Enforces server-side authentication, business/workspace tenancy, and operator role checks
 * - Grounds context in VO-053 read-only tools, Plan entitlements, and Niche manifests
 * - Executes via provider-neutral VO-050 AI Gateway (`site_plan`) & `vya.proposal.v1` prompt
 * - Returns draft proposals marked `requiresUserReview: true`, `isIssuedDocument: false`
 */
export class ProposalGenerationService {
  private readonly gateway: AiGatewayService;
  private readonly promptRegistry: PromptRegistry;
  private readonly toolRegistry: ReadOnlyToolRegistry;
  private readonly draftStore: IProposalDraftStore;
  private readonly authorizer?: IConversationAuthorizer;
  private readonly supabase?: SupabaseClient<Database>;

  constructor(config: ProposalGenerationServiceConfig = {}) {
    this.gateway = config.gateway ?? getAiGateway();
    this.promptRegistry = config.promptRegistry ?? defaultPromptRegistry;
    this.toolRegistry = config.toolRegistry ?? getReadOnlyToolRegistry();
    this.draftStore = config.draftStore ?? new UnprovisionedDurableProposalStore();
    this.authorizer = config.authorizer;
    this.supabase = config.supabase;
  }

  async generateProposal(
    rawRequest: ProposalGenerationRequestInput,
    options?: {
      signal?: AbortSignal;
      supabaseOverride?: SupabaseClient<Database>;
    },
  ): Promise<ProposalGenerationResult> {
    const parsed = ProposalGenerationRequestSchema.safeParse(rawRequest);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new AiInvalidRequestError(
        `Invalid proposal request: ${issue?.path.join(".") || "payload"} ${
          issue?.message ?? "validation failed"
        }`,
      );
    }

    const request: ProposalGenerationRequest = parsed.data;
    const requestId = request.requestId ?? generateId("req");
    const traceId = request.traceId ?? generateId("trc");

    // 1. Deny customer channels from internal business proposal generation
    if (request.channel === "whatsapp_customer") {
      throw new TenantAccessError(
        "Proposal generation is restricted to authenticated business operators or resellers",
        "FORBIDDEN",
        403,
      );
    }

    const dbClient = options?.supabaseOverride ?? this.supabase;
    if (!dbClient) {
      throw new TenantAccessError(
        "Server database client is required to authorize and ground proposal generation",
        "UNAUTHENTICATED",
        401,
      );
    }

    // 2. Server-side tenant & role authorization
    const actor = await this.resolveAuthorizedActor(
      dbClient,
      request.businessId,
      request.locationId,
    );
    if (actor.effectiveRole === "customer") {
      throw new TenantAccessError(
        "Customers cannot generate internal business build proposals",
        "FORBIDDEN",
        403,
      );
    }

    // 3. Retrieve verified context via VO-053 read-only tools & plan/niche grounders
    const grounded = await collectGroundedProposalFacts({
      supabase: dbClient,
      actor,
      request,
      toolRegistry: this.toolRegistry,
      requestId,
      traceId,
      skipSupabaseSessionAssertion: Boolean(this.authorizer),
    });

    // 4. Assemble versioned Vya proposal prompt (`vya.proposal.v1` + `vya.persona.v1`)
    const assembledPrompt = buildProposalAssembledPrompt({
      request,
      groundedContext: {
        businessName: grounded.businessName,
        nicheSlug: grounded.nicheSlug,
        city: grounded.city,
        language: grounded.language,
        userRole: actor.effectiveRole,
        currencyCode: grounded.currencyCode,
        planId: grounded.currentPlan.id,
        confirmedCatalogueTitles: grounded.catalogueItems.map((i) => i.title),
        enabledModules: grounded.modules.filter((m) => m.alreadyEnabled).map((m) => m.name),
        missingFactsSummary: grounded.missingFacts.map((m) => m.label),
        timingsSummary: grounded.timingsSummary,
      },
      promptRegistry: this.promptRegistry,
    });

    // 5. Execute via provider-neutral VO-050 AI Gateway (`site_plan` heavy-task route & budget)
    const tenant: AiTenantContext = {
      workspaceId: actor.workspaceId,
      businessId: actor.businessId,
      userId: actor.userId,
      role: actor.effectiveRole,
      planId: grounded.currentPlan.id,
    };

    const keyOfferings = [
      ...grounded.catalogueItems.map((item) => item.title),
      ...(request.suppliedFacts?.keyOfferings ?? []),
    ];
    const gatewayPayload = {
      businessName: grounded.businessName,
      niche: grounded.nicheSlug,
      city: grounded.city,
      targetAudience: request.targetAudience,
      keyOfferings: keyOfferings.length > 0 ? keyOfferings.slice(0, 25) : [grounded.nicheSlug],
      tone: request.tone,
      preferredColors: request.suppliedFacts?.preferredColors,
      language: grounded.language,
    };

    const gatewayResponse = await this.gateway.execute({
      jobType: "site_plan",
      tenant,
      requestId,
      traceId,
      assembledPrompt,
      payload: gatewayPayload,
      options: {
        timeoutMs: request.timeoutMs,
        signal: options?.signal,
        promptVersion: assembledPrompt.promptVersion,
        personaVersion: assembledPrompt.personaVersion,
      },
    });

    // 6. Enforce factual accuracy, approved blocks, integer minor units, and Zod schema validation
    const proposal = reconcileAndValidateProposal({
      aiResult: gatewayResponse.data,
      grounded,
      request,
    });

    // 7. Optional draft persistence (fails closed with 501 unless durable schema provisioned)
    let persistedDraftId: string | undefined;
    if (request.saveDraft) {
      const saved = await this.draftStore.saveProposalDraft({
        workspaceId: actor.workspaceId,
        businessId: actor.businessId,
        createdByUserId: actor.userId,
        proposal,
        promptVersion: gatewayResponse.promptVersion ?? assembledPrompt.promptVersion,
        personaVersion: gatewayResponse.personaVersion ?? assembledPrompt.personaVersion,
        promptFingerprint: gatewayResponse.promptFingerprint ?? assembledPrompt.promptHash,
      });
      persistedDraftId = saved.id;
    }

    return {
      proposal,
      provider: gatewayResponse.provider,
      model: gatewayResponse.model,
      usage: gatewayResponse.usage,
      latencyMs: gatewayResponse.latencyMs,
      fallbackTriggered: gatewayResponse.fallbackTriggered,
      attempts: gatewayResponse.attempts,
      piiRedacted: gatewayResponse.piiRedacted,
      promptVersion: gatewayResponse.promptVersion ?? assembledPrompt.promptVersion,
      personaVersion: gatewayResponse.personaVersion ?? assembledPrompt.personaVersion,
      promptFingerprint: gatewayResponse.promptFingerprint ?? assembledPrompt.promptHash,
      requestId: gatewayResponse.requestId,
      traceId: gatewayResponse.traceId,
      ...(persistedDraftId ? { persistedDraftId } : {}),
    };
  }

  private async resolveAuthorizedActor(
    supabase: SupabaseClient<Database>,
    businessId: string,
    locationId?: string,
  ): Promise<AuthorizedConversationActor> {
    if (this.authorizer) {
      return this.authorizer.authorize({ businessId, locationId });
    }

    const access = await assertBusinessAccess(supabase, businessId, {
      requiredPermission: "business:view",
      requiredLocationId: locationId,
    });

    const workspaceId = access.business.workspace_id;
    if (!workspaceId) {
      throw new TenantAccessError(
        "Business record lacks valid workspace tenancy",
        "TENANT_MISMATCH",
        403,
      );
    }

    let planId = "starter";
    const { data: subscription } = await supabase
      .from("subscriptions")
      .select("plan_id, status")
      .eq("workspace_id", workspaceId)
      .in("status", ["active", "trialing", "grace_period"])
      .maybeSingle();

    if (subscription?.plan_id) {
      planId = normalizePlanId(subscription.plan_id);
    }

    const addressConfig = access.business.address_configuration as
      Record<string, unknown> | null | undefined;
    const city =
      typeof addressConfig?.city === "string" && addressConfig.city.trim().length > 0
        ? addressConfig.city.trim()
        : "India";

    const parsedLanguage = SupportedLanguageSchema.safeParse(access.business.preferred_language);
    const preferredLanguage: SupportedLanguage = parsedLanguage.success
      ? parsedLanguage.data
      : "en";

    const businessName =
      access.business.trade_name?.trim() || access.business.legal_name?.trim() || "VyapOne Store";

    const role =
      access.effectiveRole === "owner" ||
      access.effectiveRole === "manager" ||
      access.effectiveRole === "cashier" ||
      access.effectiveRole === "staff"
        ? access.effectiveRole
        : "owner";

    return {
      workspaceId,
      businessId: access.business.id,
      userId: access.callerUserId,
      effectiveRole: role,
      planId,
      businessName,
      niche: access.business.category || "other_business",
      city,
      preferredLanguage,
      locationId: access.locationId,
    };
  }
}

function generateId(prefix: string): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
}

let defaultProposalService: ProposalGenerationService | null = null;

export function getProposalGenerationService(): ProposalGenerationService {
  if (!defaultProposalService) {
    defaultProposalService = new ProposalGenerationService();
  }
  return defaultProposalService;
}
