import { computePendingActionPayloadHash } from "../pending-actions/card";
import type { BusinessProposal } from "../proposals/types";

/**
 * Computes a deterministic, tamper-evident integrity digest for a `BusinessProposal`
 * before user approval (`VO-057`), without importing heavy server schemas in client bundles.
 */
export async function computeProposalIntegrityHash(proposal: BusinessProposal): Promise<string> {
  return computePendingActionPayloadHash({
    actionType: "proposal_approval",
    workspaceId: proposal.workspaceId,
    businessId: proposal.businessId,
    targetResourceId: proposal.businessId,
    payload: proposal,
  });
}
