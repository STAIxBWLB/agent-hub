// #1830 S5l: the synthetic research campaign contract and experiment protocol that the research tests declared with identical text. Pure builders: no setup, teardown, env or temp dirs, so each file's lifecycle is unchanged.
import type { ResearchCampaignContract } from "../../src/hub/research-campaign.ts";
import type { ExperimentProtocolContract } from "../../src/hub/research-experiments.ts";

const NOW = Date.UTC(2026, 10, 1), SOURCE = "src:0123456789abcdef", HASH = "a".repeat(64), COMMIT = "b".repeat(40);
export const syntheticCampaignContract = (): ResearchCampaignContract => ({ question: "What does the fixture show?", scope: "Synthetic inputs only", exclusions: [], sourceIds: [SOURCE],
  units: [
    { id: "discover", round: 0, question: "Inspect the synthetic source", perspective: "measurement", requiredOutput: "a bounded handoff", sourceIds: [SOURCE], dependsOn: [], purpose: "discovery" },
    { id: "synthesis", round: 0, question: "Combine the synthetic evidence", perspective: "synthesis", requiredOutput: "the result section", sourceIds: [], dependsOn: ["discover"], purpose: "synthesis" },
  ], deliverableSections: [{ id: "result", title: "Result", ownerUnitId: "synthesis" }],
  stopPolicy: { maxUnits: 2, maxFollowUpRounds: 1, deadline: new Date(NOW + 86_400_000).toISOString() } });
export const syntheticExperimentProtocol = (campaignId: string): ExperimentProtocolContract => ({ campaignId, campaignRevision: 1, lineage: "synthetic", claimIds: [], inputs: [{ sourceId: SOURCE, sha256: HASH }],
  code: { commit: COMMIT }, environment: { descriptor: "Synthetic CPU fixture with no environment values" }, method: "Compare two fixed synthetic numbers", parameters: { size: 2 }, seeds: [1],
  evaluator: { id: "fixture", version: "v1" }, metrics: [{ name: "score", unit: "fraction", direction: "higher" }], role: "baseline", splits: ["test"], resourceLimits: [], sealed: false });
