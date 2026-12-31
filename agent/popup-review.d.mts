import type { AgentAccess, AgentProposal, PreviewResult } from "../src/types";

export function accessLabel(access?: AgentAccess): string;
export function missingProposalRef(accepted: AgentProposal[]): string | null;
export function appendPreview(previous: PreviewResult | undefined, page: PreviewResult): PreviewResult;
