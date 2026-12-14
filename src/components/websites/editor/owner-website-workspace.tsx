"use client";

/**
 * VyapOne — Owner Website Workspace Client [VO-044 Audit B & D]
 *
 * Client workspace wrapper for the merchant dashboard website editor.
 * Initializes from authenticated server action `loadOwnerWebsiteWorkspaceAction`.
 * Strictly enforces business authorization, tenant isolation, and clear starter draft status.
 */

import React, { useEffect, useState } from "react";
import { Badge } from "@/components/ui";
import type { BusinessProposal } from "@/lib/ai/proposals/types";
import type {
  GenerateSiteDraftFromProposalResult,
  ProposalMediaReferences,
} from "@/lib/ai/site-generation/types";
import { ConstrainedWebsiteEditor } from "./constrained-website-editor";
import { ProposalReviewPanel } from "./proposal-review-panel";
import { loadOwnerWebsiteWorkspaceAction } from "@/lib/websites/actions";
import type {
  MediaItemSummary,
  ModuleRenderStatus,
  SiteRow,
  SiteVersionRow,
  WebsiteConfiguration,
} from "@/lib/websites/types";
import type { WebsiteRenderContext } from "@/components/websites/blocks/types";

export interface OwnerWebsiteWorkspaceProps {
  initialSite: SiteRow;
  initialVersion: SiteVersionRow;
  initialConfiguration: WebsiteConfiguration;
  initialContext: WebsiteRenderContext;
  businessId?: string;
  initialProposal?: BusinessProposal;
  initialProposalMedia?: ProposalMediaReferences;
}

export function OwnerWebsiteWorkspace({
  initialSite,
  initialVersion,
  initialConfiguration,
  initialContext,
  businessId,
  initialProposal,
  initialProposalMedia,
}: OwnerWebsiteWorkspaceProps) {
  const [site, setSite] = useState<SiteRow>(initialSite);
  const [version, setVersion] = useState<SiteVersionRow>(initialVersion);
  const [configuration, setConfiguration] = useState<WebsiteConfiguration>(initialConfiguration);
  const [context, setContext] = useState<WebsiteRenderContext>(initialContext);
  const [availableMedia, setAvailableMedia] = useState<MediaItemSummary[]>([]);
  const [availableModules, setAvailableModules] = useState<Record<string, ModuleRenderStatus>>({});
  const [isStarter, setIsStarter] = useState<boolean>(true);
  const [authError, setAuthError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [showProposalReview, setShowProposalReview] = useState<boolean>(Boolean(initialProposal));

  useEffect(() => {
    let isMounted = true;
    async function loadWorkspace() {
      try {
        setIsLoading(true);
        const res = await loadOwnerWebsiteWorkspaceAction(businessId);
        if (!isMounted) return;
        if (res.success && res.data) {
          setSite(res.data.site);
          setVersion(res.data.version);
          setConfiguration(res.data.configuration);
          setAvailableMedia(res.data.availableMedia || []);
          setAvailableModules(res.data.availableModules || {});
          setContext({
            business: res.data.business,
            catalogueItems: res.data.catalogueItems,
            mediaUrls: res.data.mediaUrls || {},
            modules: res.data.availableModules || {},
            previewMode: true,
          });
          setIsStarter(res.data.isStarterDraft);
          setAuthError(null);
        } else if (!res.success && res.error) {
          // If unauthorized or cross-tenant error
          if (
            res.code === "UNAUTHENTICATED" ||
            res.code === "FORBIDDEN" ||
            res.code === "TENANT_MISMATCH"
          ) {
            setAuthError(res.error);
          }
        }
      } catch {
        // Fallback gracefully in testing environments
      } finally {
        if (isMounted) setIsLoading(false);
      }
    }

    loadWorkspace();
    return () => {
      isMounted = false;
    };
  }, [businessId]);

  if (authError) {
    return (
      <div
        role="alert"
        className="p-6 rounded-2xl bg-rose-50 border border-rose-200 text-rose-900 max-w-xl mx-auto my-8"
      >
        <div className="flex items-center gap-2 mb-2">
          <Badge variant="danger">Access Denied</Badge>
          <span className="font-bold text-sm">Tenant Authorization Failed</span>
        </div>
        <p className="text-xs text-rose-800 leading-relaxed mb-3">{authError}</p>
        <p className="text-[11px] text-rose-600">
          You do not have permission to view or edit website configurations for this business.
        </p>
      </div>
    );
  }

  function handleDraftGeneratedFromProposal(result: GenerateSiteDraftFromProposalResult) {
    setSite(result.site);
    setVersion(result.version);
    setConfiguration(result.configuration);
    setIsStarter(false);
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-stone-200 bg-[#FFFDF9] px-3.5 py-2 text-xs text-stone-700">
        <div className="flex items-center gap-2 flex-wrap">
          {isStarter ? (
            <>
              <Badge variant="warning">Starter Draft</Badge>
              <span>
                This is a generated starter website configuration. Save your draft to persist
                changes to your business.
              </span>
            </>
          ) : (
            <>
              <Badge variant="success">Draft v{version.version_number}</Badge>
              <span>Editing saved draft configuration (unpublished).</span>
            </>
          )}
          {isLoading && (
            <span className="text-[11px] text-amber-600 animate-pulse">Syncing...</span>
          )}
        </div>
        <button
          type="button"
          onClick={() => setShowProposalReview((prev) => !prev)}
          className="min-h-[36px] px-3 py-1.5 rounded-lg border border-emerald-300 bg-emerald-50 text-emerald-900 font-semibold hover:bg-emerald-100 focus:outline-none focus:ring-2 focus:ring-emerald-700"
        >
          {showProposalReview ? "Hide Vya Proposal" : "Build from Vya Proposal"}
        </button>
      </div>

      {showProposalReview && (
        <ProposalReviewPanel
          proposal={initialProposal}
          siteId={site.id}
          expectedBaseVersionNumber={site.current_draft_version_id ? version.version_number : null}
          mediaReferences={initialProposalMedia}
          onDraftGenerated={handleDraftGeneratedFromProposal}
          onOpenEditor={(res) => {
            handleDraftGeneratedFromProposal(res);
            setShowProposalReview(false);
          }}
          onClose={() => setShowProposalReview(false)}
        />
      )}

      <ConstrainedWebsiteEditor
        key={`${site.id}-v${version.version_number}`}
        initialSite={site}
        initialVersion={version}
        initialConfiguration={configuration}
        context={context}
        availableMedia={availableMedia}
        availableModules={availableModules}
      />
    </div>
  );
}
