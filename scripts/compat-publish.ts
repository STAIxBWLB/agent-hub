/** Publisher policy only: no I/O, clock, environment, package loading or artifact Markdown. */
/** #1808: the one limit on ids per watch, preparation and publish run (was eight, in four scripts). Every check of it reads this constant. */
export const MAX_COMPAT_IDS = 16;
export type PublishStatus = "pass" | "fail" | "not-run";
export type PublishCause = "ok" | "proof-failed" | "timeout" | "cancelled" | "platform" | "model-required" | "tui-required"
  | "producer-not-committed" | "producer-not-importable" | "not-applicable" | "disposable-required" | "process-cleanup-unproven"
  | "source-review-required" | "install-unavailable" | "integrity" | "input" | "cleanup" | "organization-prompt";
export interface PublishManifestEntry {
  receipt: string; runnerOS: readonly string[]; nativePlatform: string; autoAdmit: boolean;
  install: { method: string };
  /** #1808: set only on an entry whose COMPAT gate is `observe`. Read from the trusted manifest at main, never from a candidate or an artifact; `test/compat-observe-t3-1808.test.ts` pins it to COMPAT in both directions. */
  observe?: boolean;
  legs: readonly { id: string; category: string; runnerOS: readonly string[]; requiredForAdmission: boolean }[];
}
export interface PublishCandidate { id: string; version: string }
/** #2473 E1: `ids` is set only on a grouped PR (two or more ids of one upstream release, sorted); `id` is then the first of them. */
export interface CompatPullRequest extends PublishCandidate { number: number; branch: string; state: "open" | "closed" | "merged"; ids?: readonly string[] }
export interface PublishedLeg { id: string; category: string; requiredForAdmission: boolean; status: PublishStatus; cause: PublishCause }
export interface PublishedReceipt extends PublishCandidate {
  schemaVersion: 1; procedureReceipt: string; runnerOS: string; architecture: string;
  artifact: { method: string; integrity: string } | null;
  installation: { status: PublishStatus; cause: PublishCause };
  ownedStopConfirmed: boolean; processCleanup: "proven" | "unproven"; containment: "disposable-runner-lifetime";
  control?: ControlOutcome; outcome: PublishStatus; autoAdmit: boolean; legs: PublishedLeg[];
}
export type PublishDriftCause = "missing-artifact" | "malformed-artifact" | "proof-failed" | "contract-drift" | "not-run" | "policy" | "newer-pr" | "already-published" | "review-commit";
export type CompatPublishAction =
  | (PublishCandidate & { kind: "create-pr"; draft?: true; branch: string; receipt: PublishedReceipt })
  | (PublishCandidate & { kind: "update-pr"; draft?: true; branch: string; number: number; receipt: PublishedReceipt })
  | (PublishCandidate & { kind: "supersede-pr"; branch: string; number: number; replacementVersion: string; replacementBranch: string; /** Set only when the old PR is replaced by more than one PR (split versions or member sets): every one must be published first. */ replacementBranches?: string[]; /** Open newer PRs that carry omitted members (an explicit newer-pr cause): re-read, like a replacement, right before the note and the close. */ carriedBy?: { number: number; branch: string }[] })
  | (PublishCandidate & { kind: "create-group-pr" | "update-group-pr"; draft?: true; ids: string[]; upstream: string; branch: string; number?: number; receipts: PublishedReceipt[]; unlisted: { id: string; cause: PublishDriftCause }[] })
  | (PublishCandidate & { kind: "update-drift"; control?: ControlOutcome; cause: PublishDriftCause; legs: PublishedLeg[]; processCleanup?: "proven" | "unproven"; ownedStopConfirmed?: boolean });
export interface CompatPublishInput {
  manifest: Readonly<Record<string, PublishManifestEntry>>; candidates: readonly PublishCandidate[];
  artifacts: readonly unknown[]; existingPullRequests: readonly CompatPullRequest[]; dryRun: boolean;
  /** #2473 E1: id to upstream identity (an npm package or GitHub repository). An id without one is never grouped. Ids of one upstream and version that all qualify share one PR. */
  upstreams?: Readonly<Record<string, string>>;
}
/** An old open group PR kept open, and the same-release PR that would have replaced it left unopened: these members have no replacement and no explicit cause in this run. */
export interface HeldRelease { number: number; version: string; branch: string; members: string[] }
export interface CompatPublishPlan { dryRun: boolean; actions: CompatPublishAction[]; held?: HeldRelease[] }
/** #2473 E1: id to upstream identity, from the watcher's source table. A source of kind `none` has no identity and is never grouped. */
export function upstreamIdentities(sources: Readonly<Record<string, { kind: string; pkg?: string; repo?: string }>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [id, source] of Object.entries(sources)) {
    if (source.kind === "npm" && source.pkg) out[id] = `npm:${source.pkg}`;
    else if (source.kind === "github" && source.repo) out[id] = `github:${source.repo}`;
  }
  return out;
}
/** #2473 E1: the one branch name of a PR. A single id keeps `compat/<id>-<version>`; a group joins its sorted ids with `+`. */
export function compatBranch(ids: readonly string[], version: string): string { return `compat/${[...ids].sort().join("+")}-${version}`; }
/** Longest id first at each step, as the single-id reader did; a group is two or more ids joined by `+`. */
export function parseBranch(branch: string, ids: readonly string[]): { ids: string[]; version: string } | undefined {
  const order = [...ids].sort((a, b) => b.length - a.length);
  const walk = (text: string, acc: string[]): { ids: string[]; version: string } | undefined => {
    for (const id of order) {
      if (!text.startsWith(id)) continue;
      const after = text.slice(id.length);
      if (after.startsWith("+")) { const found = walk(after.slice(1), [...acc, id]); if (found) return found; }
      else if (after.startsWith("-")) return { ids: [...acc, id], version: after.slice(1) };
    }
  };
  return walk(branch.slice("compat/".length), []);
}
export class CompatPublishInputError extends Error { constructor() { super("compat publish input invalid; no actions planned"); this.name = "CompatPublishInputError"; } }

export const PROOF_CAUSES: ReadonlySet<string> = new Set<PublishCause>(["ok", "proof-failed", "timeout", "cancelled", "platform", "model-required", "tui-required", "producer-not-committed",
  "producer-not-importable", "not-applicable", "disposable-required", "process-cleanup-unproven", "source-review-required", "install-unavailable", "integrity", "input", "cleanup", "organization-prompt"]);
/** #2473: the one list of legs that need a recorded source review (receipt, prepare and publish all read it). */
export const SOURCE_LEGS: ReadonlySet<string> = new Set(["source-impact", "source-review", "source-comparison", "upstream-impact-review", "tag-binding", "reviewed-optional-lifecycle-replay"]);
const CATEGORIES = new Set(["linux-ci", "macos-runner", "account-or-model", "tui-desktop"]);
const ID = /^[a-z][a-z0-9-]{0,63}$/;
const LEG_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const VERSION = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
function version(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 64) return false;
  const parts = VERSION.exec(value);
  return !!parts && (!parts[4] || parts[4].split(".").every(part => !/^[0-9]+$/.test(part) || part === "0" || !part.startsWith("0")));
}
export function compare(a: string, b: string): number {
  const aa = VERSION.exec(a)!, bb = VERSION.exec(b)!;
  for (const i of [1, 2, 3]) { const x = BigInt(aa[i]!), y = BigInt(bb[i]!); if (x !== y) return x > y ? 1 : -1; }
  if (aa[4] === bb[4]) return 0;
  if (!aa[4]) return 1; if (!bb[4]) return -1;
  const x = aa[4].split("."), y = bb[4].split(".");
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if (x[i] === undefined) return -1; if (y[i] === undefined) return 1;
    const left = x[i]!, right = y[i]!; if (left === right) continue;
    const ln = /^[0-9]+$/.test(left), rn = /^[0-9]+$/.test(right);
    if (ln && rn) return BigInt(left) > BigInt(right) ? 1 : -1;
    if (ln !== rn) return ln ? -1 : 1;
    return left > right ? 1 : -1;
  }
  return 0;
}
/** Refusals omit the supplied values. The Actions runner can still log the step environment. */
export class CompatDispatchError extends Error {}

export function dispatchCandidate(id: string, requested: string, entries: Record<string, { runnerOS: string[] }>): PublishCandidate | undefined {
  if (!id && !requested) return;
  if (!id || !requested) throw new CompatDispatchError("Dispatch refused for an incomplete pair. Next time supply both id and version or leave both blank.");
  if (!ID.test(id) || !Object.hasOwn(entries, id)) throw new CompatDispatchError("Dispatch refused for an id not in the manifest. Next time choose an id from scripts/compat-receipts/manifest.json.");
  if (!version(requested)) throw new CompatDispatchError("Dispatch refused because the version is not exact. Next time enter a version such as 1.2.3 without a prefix or range.");
  if (!entries[id]?.runnerOS.some(os => os === "linux" || os === "macos")) throw new CompatDispatchError("Dispatch refused because the id has no supported runner. Next time choose an entry with a Linux or macOS runner.");
  return { id, version: requested };
}

export function newestControl(verified: readonly string[]): string | undefined {
  return verified.filter(version).sort(compare).at(-1);
}

export type ControlOutcome = "candidate-only" | "both" | "control-unavailable";
export function isFailedProof(leg: Pick<PublishedLeg, "status" | "cause">): boolean {
  return leg.status === "fail" && (leg.cause === "proof-failed" || leg.cause === "organization-prompt");
}

/** A timeout warrants a comparison, but a timeout on the control cannot establish a shared failure. */
export function isControlFailure(leg: Pick<PublishedLeg, "status" | "cause">): boolean {
  return isFailedProof(leg) || (leg.status === "fail" && leg.cause === "timeout");
}

export function isControl(value: unknown): value is ControlOutcome {
  return value === "candidate-only" || value === "both" || value === "control-unavailable";
}

function record(value: unknown, allowed?: readonly string[]): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value)) || Object.getOwnPropertySymbols(value).length) return;
  const fields = Object.getOwnPropertyDescriptors(value);
  if (Object.values(fields).some(field => !Object.hasOwn(field, "value")) || allowed && Object.keys(fields).some(key => !allowed.includes(key))) return;
  return value as Record<string, unknown>;
}
const text = (value: unknown): value is string => typeof value === "string" && value.length <= 4096;
function legArray(value: unknown, length: number): unknown[] | undefined {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || Object.getOwnPropertySymbols(value).length) return;
  const fields: Record<string, PropertyDescriptor> = Object.getOwnPropertyDescriptors(value as object);
  if (fields.length?.value !== length || Object.keys(fields).length !== length + 1) return;
  const rows: unknown[] = [];
  for (let i = 0; i < length; i++) { const field = fields[String(i)]; if (!field || !Object.hasOwn(field, "value")) return; rows.push(field.value); }
  return rows;
}
const status = (value: unknown): value is PublishStatus => value === "pass" || value === "fail" || value === "not-run";
function proof(value: unknown): { status: PublishStatus; cause: PublishCause } | undefined {
  const row = record(value, ["status", "cause", "reason", "nextStep"]);
  if (!row || !status(row.status) || !PROOF_CAUSES.has(row.cause as string) || (row.status === "pass") !== (row.cause === "ok")
    || !text(row.reason) || !text(row.nextStep)) return;
  return { status: row.status, cause: row.cause as PublishCause };
}
export function integrity(value: unknown, method: string): value is string {
  if (typeof value !== "string") return false;
  if (method === "github-release-asset-checksum") return /^sha256:[a-f0-9]{64}$/.test(value);
  if (method !== "npm-exact") return false;
  return /^sha256-[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/.test(value) || /^sha384-[A-Za-z0-9+/]{64}$/.test(value) || /^sha512-[A-Za-z0-9+/]{85}[AQgw]==$/.test(value);
}
/** The one policy for whether a passing receipt of this id may open a PR (#1808: the test that no two such ids share an upstream package reads it). */
export function autoAdmit(id: string, entry: PublishManifestEntry): boolean {
  return entry.autoAdmit && id !== "codex-review" && id !== "agy"
    && !entry.legs.some(leg => leg.requiredForAdmission && (leg.category === "account-or-model" || leg.category === "tui-desktop"));
}
function blocked(leg: PublishManifestEntry["legs"][number], os: string, arch: string, entry: PublishManifestEntry): PublishCause | undefined {
  if (leg.category === "account-or-model") return "model-required";
  if (leg.category === "tui-desktop") return "tui-required";
  if (!leg.runnerOS.includes(os) || leg.category === "macos-runner" && entry.nativePlatform === "macos-arm64" && arch !== "arm64") return "platform";
  if (SOURCE_LEGS.has(leg.id)) return "source-review-required";
}
function receipt(value: unknown, candidate: PublishCandidate, entry: PublishManifestEntry): PublishedReceipt | undefined {
  const row = record(value, ["schemaVersion", "id", "version", "runnerOS", "architecture", "procedureReceipt", "generatedAt", "bounds", "ownedStopConfirmed",
    "processCleanup", "processCleanupReason", "containment", "installation", "artifact", "integrity", "autoAdmit", "eligible", "outcome", "elapsedMs", "legs", "survivorDetected", "control"]);
  if (!row || row.schemaVersion !== 1 || row.id !== candidate.id || row.version !== candidate.version || row.procedureReceipt !== entry.receipt
    || !["linux", "macos"].includes(row.runnerOS as string) || !["arm64", "x64"].includes(row.architecture as string)
    || typeof row.ownedStopConfirmed !== "boolean" || !["proven", "unproven"].includes(row.processCleanup as string)
    || row.containment !== "disposable-runner-lifetime" || typeof row.autoAdmit !== "boolean" || typeof row.eligible !== "boolean"
    || !status(row.outcome) || !text(row.processCleanupReason) || !text(row.generatedAt)
    || !Number.isSafeInteger(row.elapsedMs) || Number(row.elapsedMs) < 0 || row.survivorDetected !== undefined && typeof row.survivorDetected !== "boolean") return;
  const bounds = record(row.bounds, ["totalMs", "legMs", "cleanupMs", "outputMs"]);
  if (!bounds || ["totalMs", "legMs", "cleanupMs", "outputMs"].some(key => !Number.isSafeInteger(bounds[key]) || Number(bounds[key]) <= 0)) return;
  const installation = proof(row.installation);
  const rows = legArray(row.legs, entry.legs.length);
  if (!installation || !rows) return;
  let artifact: PublishedReceipt["artifact"] = null;
  if (row.artifact !== null) {
    const art = record(row.artifact, ["method", "integrity"]);
    if (!art || art.method !== entry.install.method || !integrity(art.integrity, entry.install.method) || row.integrity !== art.integrity) return;
    artifact = { method: entry.install.method, integrity: art.integrity };
  } else if (row.integrity !== null || installation.status === "pass") return;
  if ((installation.status === "pass") !== (artifact !== null)) return;
  const legs: PublishedLeg[] = [], seen = new Set<string>();
  for (const value of rows) {
    const source = record(value, ["id", "category", "requiredForAdmission", "status", "cause", "reason", "nextStep"]);
    const spec = source && entry.legs.find(leg => leg.id === source.id);
    if (!source || !spec || seen.has(spec.id) || source.requiredForAdmission !== spec.requiredForAdmission
      || source.category !== undefined && source.category !== spec.category) return;
    const check = proof({ status: source.status, cause: source.cause, reason: source.reason, nextStep: source.nextStep });
    if (!check) return;
    const refusal = blocked(spec, row.runnerOS as string, row.architecture as string, entry);
    if (refusal && (check.status !== "not-run" || check.cause !== refusal)) return;
    seen.add(spec.id); legs.push({ id: spec.id, category: spec.category, requiredForAdmission: spec.requiredForAdmission, ...check });
  }
  if (row.control !== undefined && (!isControl(row.control) || installation.status !== "pass" || !legs.some(isControlFailure))) return;
  const required = legs.filter(leg => leg.requiredForAdmission);
  const expected = !row.ownedStopConfirmed || row.survivorDetected === true || installation.status === "fail" || required.some(leg => leg.status === "fail") ? "fail"
    : installation.status !== "pass" || required.some(leg => leg.status === "not-run") ? "not-run" : "pass";
  if (row.outcome !== expected) return;
  if (expected === "pass" && (!entry.runnerOS.includes(row.runnerOS as string)
    || entry.nativePlatform === "macos-arm64" && (row.runnerOS !== "macos" || row.architecture !== "arm64"))) return;
  return { schemaVersion: 1, id: candidate.id, version: candidate.version, procedureReceipt: entry.receipt,
    runnerOS: row.runnerOS as string, architecture: row.architecture as string, artifact, installation,
    ownedStopConfirmed: row.ownedStopConfirmed, processCleanup: row.processCleanup as "proven" | "unproven", containment: "disposable-runner-lifetime",
    ...(row.control ? { control: row.control } : {}), outcome: expected, autoAdmit: autoAdmit(candidate.id, entry), legs };
}

/** Only a real installation with every runnable required leg passed may await a review.
 * receipt() already checked each leg against the trusted manifest and refused a claimed source pass. */
export function pendingSourceLegs(receipt: PublishedReceipt): string[] {
  if (receipt.outcome !== "not-run" || receipt.installation.status !== "pass" || !receipt.artifact || !receipt.ownedStopConfirmed) return [];
  const pending = receipt.legs.filter(leg => leg.requiredForAdmission && leg.status !== "pass");
  return pending.every(leg => SOURCE_LEGS.has(leg.id) && leg.status === "not-run" && leg.cause === "source-review-required")
    ? pending.map(leg => leg.id) : [];
}

function unavailableRunnerCause(category: string): PublishCause {
  if (category === "account-or-model") return "model-required";
  if (category === "tui-desktop") return "tui-required";
  return "platform";
}

/** Inputs from the watcher/manifest/PR reader are trusted data, but still structurally checked before planning writes. */
export function planCompatPublish(input: CompatPublishInput): CompatPublishPlan {
  if (!input || !record(input.manifest) || typeof input.dryRun !== "boolean" || !Array.isArray(input.candidates) || input.candidates.length > MAX_COMPAT_IDS
    || !Array.isArray(input.artifacts) || input.artifacts.length > MAX_COMPAT_IDS || !Array.isArray(input.existingPullRequests)) throw new CompatPublishInputError();
  const selected = new Set<string>();
  const validIdentity = (row: PublishCandidate) => row && typeof row.id === "string" && ID.test(row.id) && Object.hasOwn(input.manifest, row.id) && version(row.version);
  for (const candidate of input.candidates) {
    if (!validIdentity(candidate) || selected.has(candidate.id)) throw new CompatPublishInputError(); selected.add(candidate.id);
    const entry = input.manifest[candidate.id]!;
    if (!entry || typeof entry.autoAdmit !== "boolean" || (entry.observe !== undefined && typeof entry.observe !== "boolean") || !entry.legs.length || new Set(entry.legs.map(leg => leg.id)).size !== entry.legs.length
      || entry.legs.some(leg => !LEG_ID.test(leg.id) || !CATEGORIES.has(leg.category) || typeof leg.requiredForAdmission !== "boolean")
      || !entry.legs.some(leg => leg.requiredForAdmission)) throw new CompatPublishInputError();
  }
  const numbers = new Set<number>(), opens = new Set<string>();
  for (const pr of input.existingPullRequests) {
    if (!validIdentity(pr) || !Number.isSafeInteger(pr.number) || pr.number <= 0 || numbers.has(pr.number)
      || !["open", "closed", "merged"].includes(pr.state)) throw new CompatPublishInputError();
    const members = pr.ids ?? [pr.id];
    if (pr.ids !== undefined && (!Array.isArray(pr.ids) || !pr.ids.length || pr.ids.length > MAX_COMPAT_IDS || pr.ids[0] !== pr.id
      || pr.ids.some((id: string, i: number) => typeof id !== "string" || !ID.test(id) || !Object.hasOwn(input.manifest, id) || i > 0 && pr.ids![i - 1]! >= id))
      || pr.branch !== compatBranch(members, pr.version)) throw new CompatPublishInputError();
    numbers.add(pr.number);
    // #2473 E1: two open PRs of one id and version are legal while a replacement is pending on its own branch; two on one branch are not.
    if (pr.state === "open") { if (opens.has(pr.branch)) throw new CompatPublishInputError(); opens.add(pr.branch); }
  }
  const inventory = new Map<string, PublishedReceipt>(); let malformed = false;
  for (const value of input.artifacts) {
    const row = record(value);
    const candidate = row && input.candidates.find(item => item.id === row.id && item.version === row.version);
    if (!row || !candidate || inventory.has(candidate.id)) { malformed = true; continue; }
    const summary = receipt(value, candidate, input.manifest[candidate.id]!);
    if (!summary) { malformed = true; continue; }
    inventory.set(candidate.id, summary);
  }
  const actions: CompatPublishAction[] = [];
  const drift = (candidate: PublishCandidate, cause: PublishDriftCause, summary?: PublishedReceipt) => {
    actions.push({ kind: "update-drift", id: candidate.id, version: candidate.version, cause, legs: summary?.legs ?? [],
      ...(summary?.control ? { control: summary.control } : {}),
      ...(summary ? { processCleanup: summary.processCleanup, ownedStopConfirmed: summary.ownedStopConfirmed } : {}) });
  };
  const ready = new Map<string, { candidate: PublishCandidate; summary: PublishedReceipt; previous: CompatPullRequest[] }>(), placeholders = new Map<string, number>();
  for (const candidate of input.candidates) {
    if (malformed) { drift(candidate, "malformed-artifact"); continue; }
    if (!inventory.has(candidate.id)) {
      const entry = input.manifest[candidate.id]!;
      if (entry.runnerOS.some(os => os === "linux" || os === "macos")) drift(candidate, "missing-artifact");
      else actions.push({ kind: "update-drift", id: candidate.id, version: candidate.version, cause: "not-run",
        legs: entry.legs.map(leg => ({ id: leg.id, category: leg.category, requiredForAdmission: leg.requiredForAdmission,
          status: "not-run", cause: unavailableRunnerCause(leg.category) })) });
      continue;
    }
    const summary = inventory.get(candidate.id)!;
    if (summary.outcome === "fail" || summary.legs.some(leg => leg.status === "fail")) {
      // #1808: an `observe` entry whose proof legs failed on the CLI itself (a proof failure or a timeout, nothing else) is contract drift. A leg that did not run, an install, integrity, cleanup or
      // platform problem, or any data this planner could not read stays `proof-failed`, and so does every entry whose trusted manifest row is not exactly `observe: true`.
      const failed = summary.legs.filter(leg => leg.status === "fail");
      const onTheCli = input.manifest[candidate.id]!.observe === true && summary.ownedStopConfirmed && summary.installation.status === "pass" && failed.length > 0 && failed.every(leg => leg.cause === "proof-failed" || leg.cause === "timeout");
      drift(candidate, onTheCli ? "contract-drift" : "proof-failed", summary); continue;
    }
    if (summary.outcome !== "pass") {
      const entry = input.manifest[candidate.id]!;
      if (!input.upstreams?.[candidate.id] || !pendingSourceLegs(summary).length || !entry.runnerOS.includes(summary.runnerOS)
        || entry.nativePlatform === "macos-arm64" && (summary.runnerOS !== "macos" || summary.architecture !== "arm64")) {
        drift(candidate, "not-run", summary); continue;
      }
    }
    if (!summary.autoAdmit) { drift(candidate, "policy", summary); continue; }
    const previous = input.existingPullRequests.filter(pr => (pr.ids ?? [pr.id]).includes(candidate.id));
    if (previous.some(pr => pr.state === "merged" && compare(pr.version, candidate.version) >= 0)) { drift(candidate, "already-published", summary); continue; }
    if (previous.some(pr => pr.state === "open" && compare(pr.version, candidate.version) > 0)) { drift(candidate, "newer-pr", summary); continue; }
    ready.set(candidate.id, { candidate, summary, previous });
    actions.push({ kind: "update-drift", id: candidate.id, version: candidate.version, cause: "not-run", legs: [] }); // placeholder, replaced below
    placeholders.set(candidate.id, actions.length - 1);
  }
  // #2473 E1: ready ids of one upstream and version share one branch, one PR and one commit. A lone qualifier whose same-release peers
  // were not published also takes the group form (one id), so the PR lists them. Otherwise a single id keeps its own branch and actions.
  const upstreamOf = (id: string) => input.upstreams?.[id];
  const groups = new Map<string, string[]>();
  for (const [id, row] of ready) { const key = upstreamOf(id) ? `${upstreamOf(id)}\0${row.candidate.version}` : `${id}\0${row.candidate.version}`; groups.set(key, [...(groups.get(key) ?? []), id]); }
  const expanded = new Map<number, CompatPublishAction>(), dropped = new Set<number>();
  const planned: { members: string[]; version: string; branch: string; at: number }[] = [];
  for (const members of groups.values()) {
    const ids = [...members].sort(), first = ready.get(ids[0]!)!, version = first.candidate.version, up = upstreamOf(ids[0]!), branch = compatBranch(ids, version);
    const peers = up ? input.candidates.filter(c => c.version === version && upstreamOf(c.id) === up && !ids.includes(c.id)) : [];
    const at = Math.min(...ids.map(id => placeholders.get(id)!));
    for (const id of ids) if (placeholders.get(id) !== at) dropped.add(placeholders.get(id)!);
    const current = input.existingPullRequests.find(pr => pr.state === "open" && pr.branch === branch);
    const draft = ids.some(id => pendingSourceLegs(ready.get(id)!.summary).length) ? { draft: true as const } : {};
    if (ids.length > 1 || peers.length) {
      const unlisted = peers.map(c => { const row = actions.find(a => a.kind === "update-drift" && a.id === c.id && !placeholders.has(c.id)) as Extract<CompatPublishAction, { kind: "update-drift" }> | undefined; return { id: c.id, cause: row?.cause ?? "missing-artifact" as PublishDriftCause }; }).sort((a, b) => a.id < b.id ? -1 : 1);
      const head = { ...draft, id: ids[0]!, version, ids, upstream: up ?? "", branch, receipts: ids.map(id => ready.get(id)!.summary), unlisted };
      expanded.set(at, current ? { kind: "update-group-pr", ...head, number: current.number } : { kind: "create-group-pr", ...head });
    } else {
      const id = ids[0]!, summary = first.summary;
      expanded.set(at, current ? { kind: "update-pr", ...draft, id, version, branch, number: current.number, receipt: summary } : { kind: "create-pr", ...draft, id, version, branch, receipt: summary });
    }
    planned.push({ members: ids, version, branch, at });
  }
  // One close per old open PR across the whole plan. Same release: replaced as a whole by the one PR planned for it, whatever its member set.
  // Newer release: closed only when the PRs planned for newer versions together cover every member of the old PR.
  const releaseOf = (members: readonly string[], v: string) => members.map(id => upstreamOf(id) ? `${upstreamOf(id)}\0${v}` : `${id}\0${v}`);
  const supersedes = new Map<number, CompatPublishAction[]>(), held: HeldRelease[] = [];
  const openPrs = input.existingPullRequests.filter(pr => pr.state === "open").sort((a, b) => a.number - b.number);
  // Holds settle first: removing a planned PR can take the replacement away from an earlier old PR, so the pass repeats until no new hold appears and supersedes are rebuilt from the PRs still planned.
  for (let again = true; again;) {
  again = false; supersedes.clear();
  for (const old of openPrs) {
    if (held.some(row => row.number === old.number)) continue;
    const oldMembers: readonly string[] = old.ids ?? [old.id], oldKeys = releaseOf(oldMembers, old.version);
    const touching = planned.filter(p => p.branch !== old.branch);
    const same = touching.filter(p => p.version === old.version && releaseOf(p.members, p.version).some(key => oldKeys.includes(key)));
    const newer = touching.filter(p => compare(old.version, p.version) < 0 && p.members.some(id => oldMembers.includes(id)));
    const covered = new Set(newer.flatMap(p => p.members));
    // A member already merged at a newer version is covered too: no planned PR carries it, and the old PR must still close once the rest is replaced.
    const mergedNewer = (id: string) => input.existingPullRequests.some(pr => pr.state === "merged" && (pr.ids ?? [pr.id]).includes(id) && compare(pr.version, old.version) >= 0);
    // #2473 E1: a same-release PR replaces an old group only when every omitted member is accounted for by this run: it is in a same-release PR, it has an explicit
    // cause row (failed, not run, policy, already published or covered by a newer open PR), or a newer PR planned in this run carries it. An absent candidate (lookup unknown)
    // accounts for nothing: the old PR stays open and the smaller same-release PR is not opened either, so one release never has two open PRs (AC1).
    let replacements: typeof planned = [], carriedBy: { number: number; branch: string }[] = [];
    if (same.length) {
      const inSame = new Set(same.flatMap(p => p.members)), explicit = (id: string) => actions.some(a => a.kind === "update-drift" && a.id === id && a.version === old.version && !placeholders.has(id));
      const missing = oldMembers.filter((id: string) => !inSame.has(id) && !covered.has(id) && !mergedNewer(id) && !explicit(id));
      if (missing.length) {
        held.push({ number: old.number, version: old.version, branch: old.branch, members: [...missing].sort() }); again = true;
        // The held members keep a tracker row that carries their own measured legs (the preparer reads it back), under the cause not-run; the held note says why no PR opened.
        for (const p of same) {
          expanded.delete(p.at); planned.splice(planned.indexOf(p), 1);
          for (const id of p.members) {
            const row = ready.get(id)!, index = placeholders.get(id)!; dropped.delete(index);
            actions[index] = { kind: "update-drift", id, version: row.candidate.version, cause: "not-run", legs: row.summary.legs, ...(row.summary.control ? { control: row.summary.control } : {}),
              processCleanup: row.summary.processCleanup, ownedStopConfirmed: row.summary.ownedStopConfirmed };
          }
        }
        continue;
      }
      replacements = [...same, ...newer.filter(p => p.members.some(id => oldMembers.includes(id) && !inSame.has(id) && !explicit(id)))];
      const carriers = new Map<number, string>();
      for (const id of oldMembers) if (!inSame.has(id) && !covered.has(id) && !mergedNewer(id) && actions.some(a => a.kind === "update-drift" && a.id === id && a.cause === "newer-pr" && !placeholders.has(id)))
        for (const pr of input.existingPullRequests) if (pr.state === "open" && pr.number !== old.number && (pr.ids ?? [pr.id]).includes(id) && compare(pr.version, old.version) > 0) carriers.set(pr.number, pr.branch);
      carriedBy = [...carriers].map(([number, branch]) => ({ number, branch })).sort((a, b) => a.number - b.number);
    } else if (newer.length && oldMembers.every((id: string) => covered.has(id) || mergedNewer(id))) replacements = newer;
    if (!replacements.length) continue;
    const last = Math.max(...replacements.map(p => p.at)), branches = [...new Set(replacements.map(p => p.branch))];
    const first = [...replacements].sort((a, b) => compare(a.version, b.version) || (a.branch < b.branch ? -1 : 1))[0]!;
    supersedes.set(last, [...(supersedes.get(last) ?? []), { kind: "supersede-pr", id: old.id, version: old.version, branch: old.branch, number: old.number,
      replacementVersion: first.version, replacementBranch: first.branch, ...(branches.length > 1 ? { replacementBranches: branches } : {}), ...(carriedBy.length ? { carriedBy } : {}) }]);
  }
  }
  const finalActions: CompatPublishAction[] = [];
  actions.forEach((action, index) => { if (dropped.has(index)) return; finalActions.push(expanded.get(index) ?? action); finalActions.push(...supersedes.get(index) ?? []); });
  actions.length = 0; actions.push(...finalActions);
  return { dryRun: input.dryRun, actions, ...(held.length ? { held } : {}) };
}
