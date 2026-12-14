"use client";

/**
 * VyapOne — Vya AI Proposal Review & Structured Site Draft Generator [VO-057]
 *
 * Presents a generated VO-054 BusinessProposal for explicit human inspection,
 * approval, or rejection before generating an unpublished VO-040 website draft.
 * Follows VyapOne Emerald/Marigold styling and WCAG 2.2 AA mobile-first controls.
 */

import React, { useMemo, useState } from "react";
import { Badge } from "@/components/ui";
import type { BusinessProposal } from "@/lib/ai/proposals/types";
import { computeProposalIntegrityHash } from "@/lib/ai/site-generation/hash";
import type {
  GenerateSiteDraftFromProposalResult,
  ProposalMediaReferences,
} from "@/lib/ai/site-generation/types";
import { generateSiteDraftFromProposalAction } from "@/lib/websites/actions";

export interface ProposalReviewPanelProps {
  proposal?: BusinessProposal | null;
  siteId: string;
  expectedBaseVersionNumber: number | null;
  mediaReferences?: ProposalMediaReferences;
  onDraftGenerated?: (result: GenerateSiteDraftFromProposalResult) => void;
  onOpenEditor?: (result: GenerateSiteDraftFromProposalResult) => void;
  onRejected?: (proposalTitle: string) => void;
  onClose?: () => void;
}

type ReviewDecisionState = "pending" | "generating" | "generated" | "rejected";

export function ProposalReviewPanel({
  proposal,
  siteId,
  expectedBaseVersionNumber,
  mediaReferences,
  onDraftGenerated,
  onOpenEditor,
  onRejected,
  onClose,
}: ProposalReviewPanelProps) {
  const [decisionState, setDecisionState] = useState<ReviewDecisionState>("pending");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [validationDetails, setValidationDetails] = useState<Record<string, string[]> | null>(null);
  const [generatedResult, setGeneratedResult] =
    useState<GenerateSiteDraftFromProposalResult | null>(null);

  const attachedMediaEntries = useMemo(() => {
    if (!mediaReferences) return [];
    const entries: { label: string; value: string }[] = [];
    if (mediaReferences.logoMediaId) {
      entries.push({ label: "Logo Media", value: mediaReferences.logoMediaId });
    }
    if (mediaReferences.heroImageMediaId) {
      entries.push({ label: "Hero Media", value: mediaReferences.heroImageMediaId });
    }
    if (mediaReferences.aboutImageMediaId) {
      entries.push({ label: "About Media", value: mediaReferences.aboutImageMediaId });
    }
    if (mediaReferences.faviconMediaId) {
      entries.push({ label: "Favicon Media", value: mediaReferences.faviconMediaId });
    }
    if (mediaReferences.galleryImageMediaIds && mediaReferences.galleryImageMediaIds.length > 0) {
      entries.push({
        label: "Gallery Media",
        value: `${mediaReferences.galleryImageMediaIds.length} asset(s)`,
      });
    }
    return entries;
  }, [mediaReferences]);

  if (!proposal) {
    return (
      <section
        aria-label="Vya Proposal Review"
        className="rounded-2xl border border-stone-200 bg-[#FFFDF9] p-4 sm:p-5 text-stone-800 space-y-3"
      >
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2">
            <Badge variant="default">Vya Site Generator</Badge>
            <h2 className="text-sm font-bold text-stone-900">No Active Proposal Selected</h2>
          </div>
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              className="min-h-[44px] px-3 py-2 text-xs font-medium rounded-xl border border-stone-300 bg-white text-stone-700 hover:bg-stone-50 focus:outline-none focus:ring-2 focus:ring-emerald-700"
            >
              Close
            </button>
          )}
        </div>
        <p className="text-xs text-stone-600 leading-relaxed">
          Generate a structured proposal with Vya AI first, then review every proposed page,
          canonical block, module requirement, and missing detail here before creating an
          unpublished storefront draft.
        </p>
      </section>
    );
  }

  async function handleApproveAndGenerate() {
    if (!proposal || decisionState === "generating" || decisionState === "rejected") return;
    setDecisionState("generating");
    setErrorMessage(null);
    setValidationDetails(null);

    try {
      const approvedProposalHash = await computeProposalIntegrityHash(proposal);
      const idempotencyKey = `proposal-draft:${proposal.businessId}:${approvedProposalHash.slice(0, 16)}`;

      const response = await generateSiteDraftFromProposalAction({
        businessId: proposal.businessId,
        siteId,
        expectedBaseVersionNumber,
        proposal,
        proposalApproval: {
          approvedByUser: true,
          rejected: false,
          approvalSource: "explicit_user_ui",
          approvedProposalHash,
        },
        mediaReferences,
        idempotencyKey,
      });

      if (!response.success) {
        setDecisionState("pending");
        setErrorMessage(response.error);
        setValidationDetails(response.validationErrors ?? null);
        return;
      }

      setGeneratedResult(response.data);
      setDecisionState("generated");
      onDraftGenerated?.(response.data);
    } catch (err) {
      setDecisionState("pending");
      setErrorMessage(
        err instanceof Error ? err.message : "Unable to generate website draft from proposal.",
      );
    }
  }

  function handleRejectProposal() {
    if (!proposal || decisionState === "generating" || decisionState === "generated") return;
    setErrorMessage(null);
    setValidationDetails(null);
    setDecisionState("rejected");
    onRejected?.(proposal.title);
  }

  return (
    <section
      aria-label="Vya Proposal Review"
      className="rounded-2xl border border-emerald-200 bg-[#FFFDF9] p-4 sm:p-6 shadow-sm space-y-5 text-stone-900"
    >
      {/* Header & Approval Status */}
      <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3 border-b border-stone-200 pb-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2 flex-wrap">
            <Badge variant="default">Vya AI Proposal</Badge>
            {decisionState === "pending" && <Badge variant="warning">Awaiting Approval</Badge>}
            {decisionState === "generating" && <Badge variant="warning">Generating Draft…</Badge>}
            {decisionState === "generated" && (
              <Badge variant="success">Draft Created (Unpublished)</Badge>
            )}
            {decisionState === "rejected" && <Badge variant="danger">Proposal Rejected</Badge>}
          </div>
          <h2 className="text-base sm:text-lg font-bold text-stone-900">{proposal.title}</h2>
          <p className="text-xs sm:text-sm text-stone-600">{proposal.tagline}</p>
        </div>

        {onClose && (
          <button
            type="button"
            onClick={onClose}
            className="self-start min-h-[44px] px-3.5 py-2 text-xs font-semibold rounded-xl border border-stone-300 bg-white text-stone-700 hover:bg-stone-50 focus:outline-none focus:ring-2 focus:ring-emerald-700"
          >
            Hide Proposal
          </button>
        )}
      </div>

      {/* Business Overview & Design Tokens */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="rounded-xl border border-stone-200 bg-white p-3.5 space-y-1.5">
          <h3 className="text-xs font-bold uppercase tracking-wide text-stone-700">
            Business Introduction
          </h3>
          <p className="text-xs sm:text-sm text-stone-700 leading-relaxed">
            {proposal.businessIntroduction}
          </p>
        </div>

        <div className="rounded-xl border border-stone-200 bg-white p-3.5 space-y-2">
          <h3 className="text-xs font-bold uppercase tracking-wide text-stone-700">
            Design &amp; Theme Direction
          </h3>
          <div className="flex items-center gap-2 text-xs text-stone-700">
            <span className="font-semibold">Preset:</span>
            <code className="px-1.5 py-0.5 rounded bg-stone-100 text-stone-800">
              {proposal.designDirection.themeId}
            </code>
          </div>
          <div className="flex items-center gap-3 text-xs text-stone-700">
            <span className="inline-flex items-center gap-1.5">
              <span
                aria-hidden="true"
                className="w-3.5 h-3.5 rounded-full border border-stone-300"
                style={{ backgroundColor: proposal.designDirection.primaryColor }}
              />
              Primary ({proposal.designDirection.primaryColor})
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span
                aria-hidden="true"
                className="w-3.5 h-3.5 rounded-full border border-stone-300"
                style={{ backgroundColor: proposal.designDirection.accentColor }}
              />
              Accent ({proposal.designDirection.accentColor})
            </span>
          </div>
          <p className="text-xs text-stone-600">
            Fonts: {proposal.designDirection.headingFont} / {proposal.designDirection.bodyFont}
          </p>
        </div>
      </div>

      {/* Proposed Pages & Canonical Blocks */}
      <div className="space-y-2">
        <h3 className="text-xs font-bold uppercase tracking-wide text-stone-700">
          Proposed Pages &amp; Canonical Sections ({proposal.pages.length})
        </h3>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {proposal.pages.map((page) => (
            <div
              key={`${page.slug}:${page.title}`}
              className="rounded-xl border border-stone-200 bg-white p-3 space-y-2"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-bold text-stone-900">{page.title}</span>
                <code className="text-[11px] px-1.5 py-0.5 rounded bg-stone-100 text-stone-700">
                  {page.slug}
                </code>
              </div>
              <p className="text-xs text-stone-600">{page.purpose}</p>
              <div className="flex flex-wrap gap-1.5" aria-label={`Blocks for ${page.title}`}>
                {page.sections.map((block, idx) => (
                  <span
                    key={`${page.slug}-${block}-${idx}`}
                    className="inline-flex items-center px-2 py-0.5 rounded-md bg-emerald-50 border border-emerald-200 text-[11px] font-medium text-emerald-900"
                  >
                    {block}
                  </span>
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Modules, Dependencies & Verified Media */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="rounded-xl border border-stone-200 bg-white p-3.5 space-y-2">
          <h3 className="text-xs font-bold uppercase tracking-wide text-stone-700">
            Modules &amp; Dependencies
          </h3>
          {proposal.modules.length === 0 ? (
            <p className="text-xs text-stone-600">Core website engine only.</p>
          ) : (
            <ul className="space-y-1.5 text-xs">
              {proposal.modules.map((mod) => (
                <li key={mod.key} className="flex items-center justify-between gap-2">
                  <span className="font-medium text-stone-800">{mod.name}</span>
                  <Badge variant={mod.entitlementIncluded ? "success" : "warning"}>
                    {mod.entitlementIncluded ? "Eligible" : "Requires Plan Upgrade"}
                  </Badge>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="rounded-xl border border-stone-200 bg-white p-3.5 space-y-2">
          <h3 className="text-xs font-bold uppercase tracking-wide text-stone-700">
            Media &amp; Missing Fact Warnings
          </h3>
          {attachedMediaEntries.length > 0 && (
            <ul className="space-y-1 text-xs text-stone-700">
              {attachedMediaEntries.map((item) => (
                <li key={item.label} className="flex items-center justify-between gap-2">
                  <span className="font-medium">{item.label}:</span>
                  <code className="text-[11px] text-stone-600 truncate max-w-[180px]">
                    {item.value}
                  </code>
                </li>
              ))}
            </ul>
          )}
          {proposal.missingFacts.length > 0 ? (
            <div
              role="note"
              className="rounded-lg border border-amber-300 bg-amber-50 p-2.5 text-xs text-amber-950 space-y-1"
            >
              <p className="font-bold">Missing details (not invented in draft):</p>
              <ul className="list-disc pl-4 space-y-0.5">
                {proposal.missingFacts.map((fact) => (
                  <li key={fact.field}>
                    <span className="font-semibold">{fact.label}:</span> {fact.followUpQuestion}
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <p className="text-xs text-stone-600">
              All referenced storefront facts verified without missing fields.
            </p>
          )}
        </div>
      </div>

      {/* Actionable Validation / Authorization Error Banner */}
      {errorMessage && (
        <div
          role="alert"
          className="rounded-xl border border-rose-300 bg-rose-50 p-3.5 text-xs text-rose-950 space-y-2"
        >
          <p className="font-bold">{errorMessage}</p>
          {validationDetails && (
            <ul className="list-disc pl-4 space-y-1 text-rose-900">
              {Object.entries(validationDetails).flatMap(([field, msgs]) =>
                msgs.map((msg, i) => (
                  <li key={`${field}-${i}`}>
                    <span className="font-semibold">{field}:</span> {msg}
                  </li>
                )),
              )}
            </ul>
          )}
        </div>
      )}

      {/* Rejected State Banner */}
      {decisionState === "rejected" && (
        <div
          role="status"
          className="rounded-xl border border-stone-300 bg-stone-100 p-3.5 text-xs text-stone-800"
        >
          Proposal rejected. No website draft or published configuration was created or modified.
        </div>
      )}

      {/* Success Banner & Editor Link */}
      {decisionState === "generated" && generatedResult && (
        <div
          role="status"
          className="rounded-xl border border-emerald-300 bg-emerald-50 p-4 text-xs text-emerald-950 space-y-3"
        >
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
            <div>
              <p className="font-bold text-sm text-emerald-950">
                Draft v{generatedResult.version.version_number} created (Unpublished)
              </p>
              <p className="text-emerald-900">
                Saved safely as an editable draft. Your live storefront remains unchanged until you
                publish it manually.
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                onOpenEditor?.(generatedResult);
                onClose?.();
              }}
              className="min-h-[44px] px-4 py-2 rounded-xl bg-emerald-800 text-white font-semibold hover:bg-emerald-900 focus:outline-none focus:ring-2 focus:ring-emerald-700 focus:ring-offset-2"
            >
              Open Generated Draft in Editor
            </button>
          </div>
          {generatedResult.warnings.length > 0 && (
            <ul className="list-disc pl-4 text-amber-900 space-y-0.5">
              {generatedResult.warnings.map((warn, idx) => (
                <li key={idx}>{warn}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* Explicit Approval / Rejection Controls */}
      {decisionState !== "generated" && (
        <div className="flex flex-wrap items-center justify-end gap-3 pt-2 border-t border-stone-200">
          <button
            type="button"
            disabled={decisionState === "generating" || decisionState === "rejected"}
            onClick={handleRejectProposal}
            className="min-h-[44px] px-4 py-2.5 text-xs sm:text-sm font-semibold rounded-xl border border-stone-300 bg-white text-stone-800 hover:bg-stone-100 disabled:opacity-50 focus:outline-none focus:ring-2 focus:ring-stone-500"
          >
            Reject Proposal
          </button>
          <button
            type="button"
            disabled={decisionState === "generating" || decisionState === "rejected"}
            onClick={handleApproveAndGenerate}
            className="min-h-[44px] px-5 py-2.5 text-xs sm:text-sm font-semibold rounded-xl bg-emerald-800 text-white hover:bg-emerald-900 disabled:opacity-50 focus:outline-none focus:ring-2 focus:ring-emerald-700 focus:ring-offset-2"
          >
            {decisionState === "generating" ? "Creating Draft..." : "Approve & Generate Draft"}
          </button>
        </div>
      )}
    </section>
  );
}
