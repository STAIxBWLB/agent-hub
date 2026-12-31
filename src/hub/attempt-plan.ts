import { cohortConfirmation, type Cohort } from "./cohorts.ts";
import { peerId } from "./conductor-peer.ts";
import { criterionEvidence, type CriterionKey, type VerifierObservation } from "./contract-evidence.ts";
import { completePlanInventory } from "./plan-conformance.ts";
import { attemptTarget } from "./task-worktree.ts";

type Shape = "single" | "repair" | "slice" | "race" | "mixed";
type Binding = Pick<CriterionKey, "repo" | "task" | "goalRevision" | "ownerGeneration" | "base">;
type Candidate = Pick<CriterionKey, "head" | "tree">;
type Check = Omit<CriterionKey, keyof Binding | keyof Candidate> & { matrix?: string[] };
interface Arm extends Check {
  peer: string;
  writes: string[];
  timeMs: number;
  tokens: number;
  witness?: { expected: CriterionKey; observation: VerifierObservation; failingCase: string };
}

// used-by: test/attempt-plan.test.ts
export interface AttemptPlanInput extends Binding {
  root: string;
  shape?: Shape;
  slots: number;
  held: string[];
  /** Identity of the fixed pass/fail rubric for the one contested criterion. */
  rubric?: string;
  arms: Arm[];
  /** The parent check has its own run identity and a declared full set of cases. */
  full?: Check & { matrix: string[] };
}

interface Recorded {
  attempt: number;
  status: "finished" | "late" | "lost" | "disqualified" | "unknown";
  candidate?: Candidate;
  observation?: VerifierObservation;
  elapsedMs?: number;
  tokens?: number;
  rubric?: string;
}

// used-by: test/attempt-plan.test.ts
export interface AttemptReplay {
  activeRevision: number;
  results: Recorded[];
  select?: number[];
  combined?: {
    cohort?: Cohort;
    parts: (Candidate & { attempt: number })[];
    result: Recorded;
  };
}

function count(n: number) {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error("expected a non-negative safe count");
  return n;
}

/** Freeze only the detached, data-only preview. The caller keeps its editable draft. */
function freeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  }
  return value;
}

function identity(plan: Binding, check: Check, candidate: Candidate): CriterionKey {
  const { repo, task, goalRevision, ownerGeneration, base } = plan;
  const { attempt, criterion, contractRevision, verifier, environment } = check;
  return { repo, task, goalRevision, ownerGeneration, base, attempt, criterion, contractRevision, verifier, environment,
    head: candidate.head, tree: candidate.tree };
}

function execution(expected: CriterionKey, matrix: string[] | undefined, observation?: VerifierObservation) {
  return criterionEvidence({ expected, matrix, rule: { state: "unknown", reason: "offline" }, review: { state: "missing" },
    verifier: { toolPresent: true, observation } }).execution;
}

function isolatedFailure(plan: AttemptPlanInput, arm: Arm): boolean {
  const witness = arm.witness;
  if (!witness || !witness.failingCase.trim()) return false;
  const { expected, observation, failingCase } = witness;
  const key = identity(plan, { ...arm, attempt: expected.attempt }, expected);
  return expected.attempt < arm.attempt && !plan.arms.some(a => a.attempt === expected.attempt)
    && execution(expected, arm.matrix, observation).state === "failed"
    && execution(key, arm.matrix, observation).state === "failed"
    && observation.failed === 1 && observation.cases?.[failingCase] === "failed"
    && (!arm.matrix || arm.matrix.includes(failingCase));
}

/** Plan order breaks capacity and writer conflicts only. It never chooses a winner. */
// used-by: test/planning.test.ts
export function previewAttempts(source: AttemptPlanInput) {
  const input = structuredClone(source);
  const { arms, full, shape = "single" } = input;
  count(input.slots);
  count(input.goalRevision);
  count(input.ownerGeneration);
  if (!count(input.task) || !input.root.trim() || !input.repo.trim()) throw new Error("missing task identity");
  const ids = new Set<number>();
  for (const check of full ? [...arms, full] : arms) {
    if (!count(check.attempt) || ids.has(check.attempt) || !check.criterion.trim()) throw new Error("invalid or repeated attempt");
    if (check.matrix && (new Set(check.matrix).size !== check.matrix.length || check.matrix.some(name => !name.trim()))) {
      throw new Error("invalid case list");
    }
    ids.add(check.attempt);
  }
  const groups = Map.groupBy(arms, arm => arm.criterion);
  const duplicates = [...groups.values()].filter(group => group.length > 1);
  const pair = duplicates[0];
  const distinct = groups.size === arms.length;
  const valid = shape === "single" ? arms.length === 1
    : shape === "repair" ? distinct && arms.length > 0
    : shape === "slice" ? distinct && arms.length > 1
    : duplicates.length === 1 && pair?.length === 2 && (shape === "race" ? groups.size === 1 : shape === "mixed" && groups.size > 1);
  if (!valid) throw new Error("attempts do not match the requested shape");

  const ceiling = { attempts: arms.length, timeMs: 0, tokens: 0 };
  const writers: { criterion: string; paths: string[] }[] = [];
  const steps = arms.map(arm => {
    ceiling.timeMs = count(ceiling.timeMs + count(arm.timeMs));
    ceiling.tokens = count(ceiling.tokens + count(arm.tokens));
    const blockers: string[] = [];
    if (input.held.includes(arm.peer)) blockers.push("owner-held");
    if (shape === "repair" && !isolatedFailure(input, arm)) blockers.push("unverified-witness");
    const contested = !!pair?.includes(arm);
    if (contested && pair) {
      if (!input.rubric?.trim()) blockers.push("no-rubric");
      if (!arm.environment.trim() || !arm.contractRevision.trim() || !arm.verifier.trim()
        || pair.some(other => other.environment !== arm.environment || other.contractRevision !== arm.contractRevision
          || other.verifier !== arm.verifier || JSON.stringify(other.matrix) !== JSON.stringify(arm.matrix))) blockers.push("incomparable");
    }
    const paths = completePlanInventory({ head: input.base, paths: arm.writes, pathsComplete: true, typesComplete: true });
    if (!paths?.length) blockers.push("unknown-writes");
    else if (writers.some(w => w.criterion !== arm.criterion && w.paths.some(p =>
      paths.some(q => p === q || p.startsWith(q + "/") || q.startsWith(p + "/"))))) blockers.push("writer-conflict");
    if (writers.length >= input.slots) blockers.push("no-slot");
    if (!blockers.length && paths) writers.push({ criterion: arm.criterion, paths });
    return { attempt: arm.attempt, contested, blockers, ...attemptTarget(input.root, peerId(arm.peer), input.task, arm.attempt) };
  });
  return freeze({ input, shape, steps, ceiling });
}

type AttemptPreview = ReturnType<typeof previewAttempts>;

function outcome(input: AttemptPlanInput, check: Check, result: Recorded | undefined, activeRevision: number) {
  if (input.goalRevision !== activeRevision) return "stale";
  if (!result) return "missing";
  switch (result.status) {
    case "late": case "disqualified": case "lost": return result.status;
    case "finished": break;
    default: return "unknown";
  }
  if (!result.candidate || result.attempt !== check.attempt) return "unknown";
  return execution(identity(input, check, result.candidate), check.matrix, result.observation).state;
}

/** A combined receipt must cover the chosen fragments and the newly confirmed parent tree. */
function recombination(input: AttemptPlanInput, combined: AttemptReplay["combined"], selected: Recorded[],
  verified: ReturnType<typeof outcome> | undefined) {
  const { full } = input;
  if (!combined || !full?.matrix.length || !verified) return "missing";
  const { parts, result, cohort } = combined;
  const target = result.candidate;
  if (!target || parts.length !== selected.length || !selected.every(s => parts.some(p =>
    p.attempt === s.attempt && p.head === s.candidate?.head && p.tree === s.candidate.tree))) return "stale";
  // A no-op fragment can leave the tree unchanged. The full run must still be later than every part.
  if (selected.some(s => s.attempt >= full.attempt)) return "stale";
  if (cohortConfirmation(cohort, input.task, input.ownerGeneration, target.tree) !== true) return "unconfirmed";
  return verified;
}

function attemptRow(check: Check, result: Recorded | undefined, state: ReturnType<typeof outcome> | "blocked") {
  return { attempt: check.attempt, criterion: check.criterion, outcome: state, candidate: result?.candidate,
    tokens: result?.tokens === undefined ? null : count(result.tokens),
    elapsedMs: result?.elapsedMs === undefined ? null : count(result.elapsedMs) };
}

/** Offline evaluation only. Even a unique passing attempt needs an explicit selection. */
// used-by: test/attempt-plan.test.ts
export function replayAttempts(preview: AttemptPreview, replay: AttemptReplay) {
  const { input, steps } = preview;
  const results = new Map(replay.results.map(r => [r.attempt, r]));
  if (results.size !== replay.results.length || replay.results.some(r => !steps.some(s => s.attempt === r.attempt))) {
    throw new Error("duplicate or unplanned result");
  }
  const arms = input.arms.map((arm, index) => {
    const step = steps[index]!;
    const result = results.get(arm.attempt);
    if (step.blockers.length) return attemptRow(arm, result, "blocked");
    const state = outcome(input, arm, result, replay.activeRevision);
    const overBudget = result && ((result.tokens !== undefined && result.tokens > arm.tokens)
      || (result.elapsedMs !== undefined && result.elapsedMs > arm.timeMs));
    const disqualified = (state === "passed" || state === "failed")
      && (overBudget || (step.contested && result?.rubric !== input.rubric));
    return attemptRow(arm, result, disqualified ? "disqualified" : state);
  });
  const eligible = Map.groupBy(arms.filter(a => a.outcome === "passed"), a => a.criterion);
  const ties = [...eligible].filter(([, group]) => group.length > 1)
    .map(([criterion, group]) => ({ criterion, attempts: group.map(a => a.attempt) }));
  const choice = replay.select ?? [];
  const chosen = arms.filter(a => choice.includes(a.attempt) && a.outcome === "passed");
  const selected = chosen.length === choice.length && new Set(chosen.map(a => a.criterion)).size === chosen.length
    ? chosen.map(a => a.attempt) : [];
  const criteria = new Set(arms.map(a => a.criterion));
  const noWinner = [...criteria].filter(id => !eligible.has(id));
  // A full verification consumes resources even when the parent cannot accept its result.
  const combined = replay.combined?.result;
  if (combined && combined.attempt !== input.full?.attempt) throw new Error("duplicate or unplanned result");
  const verified = combined && input.full && outcome(input, input.full, combined, replay.activeRevision);
  const attempts = verified && input.full ? [...arms, attemptRow(input.full, combined, verified)] : arms;
  const tokens = attempts.reduce<number | null>((sum, row) =>
    sum === null || row.tokens === null ? null : count(sum + row.tokens), 0);
  const required = criteria.size;
  const parent = selected.length !== required ? "open" : required === 1 && !input.full ? "passed"
    : recombination(input, replay.combined, selected.map(id => results.get(id)!), verified);
  return { attempts, tokens, ties, noWinner, selected, parent };
}
