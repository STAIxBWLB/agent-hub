// #2024: the one place the hub loads `@staix/agent-review/core`. Loading never throws: the CLI commands that repair an unsupported install
// import this module too. Every callable the hub takes from the core is wrapped here with `assertArevCore()`, so no core function runs from a
// core whose contract this hub does not support; constants, classes and types pass through unwrapped.
import * as core from "@staix/agent-review/core";
import { assertArevContract } from "./arev-range.ts";

// used-by: test/arev-core-contract.test.ts (a seam: the test sets an unsupported contract and restores it)
export const arevCoreSeam: { contract: unknown } = { contract: core.CORE_CONTRACT };

/** Refuse, naming the installed contract and a repair that does not run through this hub, when the loaded core's contract is unsupported. */
export function assertArevCore(contract: unknown = arevCoreSeam.contract): void { assertArevContract(contract); }

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function guarded<F extends (...args: any[]) => any>(fn: F): F {
  return ((...args: unknown[]) => { assertArevCore(); return fn(...args); }) as F;
}

export const { CORE_CONTRACT, DEFAULT_MAX_NITS, COVERAGE_PREFIX, HOST_ORDER, DEFAULT_STOP_AFTER, Refusal, ReviewAnchorError } = core;
export const parseReviewFindings = guarded(core.parseReviewFindings);
export const blocksApproval = guarded(core.blocksApproval);
export const findingsForHead = guarded(core.findingsForHead);
export const findingTally = guarded(core.findingTally);
export const findingFollowUps = guarded(core.findingFollowUps);
export const findingHead = guarded(core.findingHead);
export const positionalFindingId = guarded(core.positionalFindingId);
export const parseReviewAnchor = guarded(core.parseReviewAnchor);
export const anchorStatus = guarded(core.anchorStatus);
export const reviewAnchorContractProblems = guarded(core.reviewAnchorContractProblems);
export const reviewThreadContractProblems = guarded(core.reviewThreadContractProblems);
export const reviewThreadsContractProblems = guarded(core.reviewThreadsContractProblems);
export const reviewAnchorErrorMessage = guarded(core.reviewAnchorErrorMessage);
export const frame = guarded(core.frame);
export const sanitize = guarded(core.sanitize);
export const safeCopyText = guarded(core.safeCopyText);
export const buildPacket = guarded(core.buildPacket);
export const packetBrief = guarded(core.packetBrief);
export const coverageGap = guarded(core.coverageGap);
export const appendPacketEvent = guarded(core.appendPacketEvent);
export const packetSettings = guarded(core.packetSettings);
export const readLedger = guarded(core.readLedger);
export const ledgerPath = guarded(core.ledgerPath);
export const reviewHome = guarded(core.reviewHome);
export const reviewProjectId = guarded(core.reviewProjectId);
export const recordId = guarded(core.recordId);
export const recordReview = guarded(core.recordReview);
export const parseReviewRecord = guarded(core.parseReviewRecord);
export const resolveFinding = guarded(core.resolveFinding);
export const coverageState = guarded(core.coverageState);
export const gateReport = guarded(core.gateReport);
export const chooseHost = guarded(core.chooseHost);
export const roundSignal = guarded(core.roundSignal);

export type {
  ReviewFinding, ReviewFindingSet, FindingContract, FindingBoundary, ReviewFindingTally,
  ReviewAnchor, ReviewSelector, ReviewThread, ReviewMaterial, ReviewAnchorStatus,
  PacketRequest, PacketBuildOptions, PacketBundle, ReviewPacket, PacketSubject, PacketUnit, PacketExcluded,
  ReviewRecordV1, RecordFinding, FindingDisposition, FindingOrigin, LedgerEvent, GateResult, HostChoice, RoundSignal, ReviewMdSettings,
} from "@staix/agent-review/core";
