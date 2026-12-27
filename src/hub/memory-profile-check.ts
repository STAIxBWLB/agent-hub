import { accessSync, constants, lstatSync } from "node:fs";
import { join, parse, resolve, sep } from "node:path";
import { registeredProjects } from "../cli/upgrade.ts";
import { ControlClient, readControl, type ControlDescriptor } from "./control-client.ts";
import { canonicalPath, hubHome, realPath } from "./project.ts";
import { processLiveness, type Liveness } from "../pi/process-signature.ts";
import type { Project } from "./registry.ts";
import { curatedReadRefusal, inspectProjectSelection, isMemoryCause, memoryCause, shardProfileForProject, type UnboundMemoryProfileReceipt } from "./memory-profile.ts";
import { isRecord as object } from "../primitives.ts";

// used-by: test/memory-profile-check.test.ts
export interface ExpectedMemoryProfile {
  home: string;
  profile: "shared-v1" | "generation";
  generation?: string;
  selectorRevision: string;
}
interface RunningMemoryProfile extends ExpectedMemoryProfile {
  agentMemVersion: string;
  state: "ready" | "stale" | "unavailable";
  skippedRows?: number;
}
type UnboundMemoryProfile = UnboundMemoryProfileReceipt;
type ReportedMemoryProfile = RunningMemoryProfile | UnboundMemoryProfile;
// used-by: test/memory-profile-shards.test.ts
export interface ProfileEvidence {
  project: Project;
  liveness: Liveness;
  descriptor?: ControlDescriptor;
  status?: unknown;
  /** Resolved only after authenticated status; unknown is never treated as a different home. */
  canonicalHome?: string;
}
interface CheckedMemoryDaemon {
  projectId: string;
  projectRoot: string;
  pid: number | null;
  instanceId: string | null;
  hubVersion: string | null;
  agentMemVersion: string | null;
  memoryProfile: ReportedMemoryProfile | null;
  scope: "same-home" | "different-home" | "unknown";
  ready: boolean;
  quiesced?: true;
  diagnosis?: keyof typeof diagnostics | "unopenable";
  nextStep?: string;
  reason?: string;
}
interface MemoryProfileCheck {
  ready: boolean;
  expected: ExpectedMemoryProfile;
  /** Only this registry was inventoried; other custom registries are outside this receipt. */
  registryHome?: string;
  daemons: CheckedMemoryDaemon[];
  reason?: string;
}
const revision = (value: unknown): value is string => value === "absent" || typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const generationCapable = (version: string): boolean => {
  const parts = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.exec(version);
  return !!parts && (Number(parts[1]) > 0 || Number(parts[2]) >= 3);
};
function receipt(value: unknown): ReportedMemoryProfile | undefined {
  if (!object(value) || typeof value.home !== "string" || !value.home || value.home.length > 4096 || typeof value.agentMemVersion !== "string") return undefined;
  if (!Object.hasOwn(value, "profile") && (value.state === "disabled" || value.state === "unavailable")) {
    if (["generation", "selectorRevision", "skippedRows"].some(field => Object.hasOwn(value, field))) return undefined;
    // #2155: an unbound daemon may name the cause it recorded, but only a closed one; raw package text and paths never pass.
    return { home: value.home, agentMemVersion: value.agentMemVersion, state: value.state,
      ...(isMemoryCause(value.error) ? { error: value.error } : {}) };
  }
  if (value.profile !== "shared-v1" && value.profile !== "generation") return undefined;
  if (value.state !== "ready" && value.state !== "stale" && value.state !== "unavailable") return undefined;
  if (!revision(value.selectorRevision) || value.profile === "generation" && (typeof value.generation !== "string" || !/^[a-f0-9]{32}$/.test(value.generation))
    || value.profile === "shared-v1" && value.generation !== undefined
    || value.skippedRows !== undefined && (!Number.isSafeInteger(value.skippedRows) || Number(value.skippedRows) < 0)) return undefined;
  return { home: value.home, profile: value.profile, ...(value.generation ? { generation: value.generation as string } : {}),
    selectorRevision: value.selectorRevision, state: value.state, agentMemVersion: value.agentMemVersion,
    ...(value.skippedRows !== undefined ? { skippedRows: value.skippedRows as number } : {}) };
}

function matchesSelection(a: ExpectedMemoryProfile, b: ExpectedMemoryProfile): boolean {
  return a.profile === b.profile && a.generation === b.generation && a.selectorRevision === b.selectorRevision;
}

const reopen = "In the affected project, preview a session-preserving restart with ahub restart --dry-run, then run ahub restart --yes after reviewing the plan.";
const diagnostics = {
  "missing-handle": `The project selection now verifies. ${reopen}`,
  "invalidated": `The selection still matches and verifies. The running binding remains invalidated. ${reopen}`,
  "selection-changed": "The running binding differs from the selected profile.",
  "unknown": "Current project selection unknown. Retry when the memory home is stable and the registered project directory is accessible.",
};

function setDiagnosis(row: CheckedMemoryDaemon, diagnosis: keyof typeof diagnostics): void {
  row.diagnosis = diagnosis;
  if (diagnosis === "selection-changed") {
    row.nextStep = "Quiesce all consumers of this memory home and close their handles. Confirm the intended selection, reopen consumers through the session-preserving lifecycle, then run ahub memory profile-check again.";
  }
}

/** Diagnose only authenticated, same-home failures. This evidence never grants migration readiness. */
function diagnoseUnavailable(expected: ExpectedMemoryProfile, row: CheckedMemoryDaemon, bound: ReportedMemoryProfile, homeRefusal?: string): void {
  const fresh = homeRefusal ? { refusal: homeRefusal } : inspectProjectSelection(expected.home, row.projectRoot);
  // Retain a startup remedy in the screened copy only while the same refusal still applies.
  if (fresh !== "unknown" && "refusal" in fresh) {
    if (bound.profile === undefined && bound.error !== fresh.refusal) delete bound.error;
    row.diagnosis = "unopenable";
    row.reason = fresh.refusal;
    return;
  }
  if (bound.profile === undefined) delete bound.error;
  let diagnosis: keyof typeof diagnostics;
  if (fresh === "unknown") {
    diagnosis = "unknown";
    row.nextStep = "Check that the registered project directory exists and you can enter it. Restore the directory or your access to it if needed, then rerun ahub memory profile-check.";
  } else if (fresh.home !== expected.home || !matchesSelection(fresh, expected)) {
    // The project was accessible, but the selection changed during the check.
    diagnosis = "unknown";
  } else if (bound.profile === undefined) diagnosis = "missing-handle";
  else diagnosis = matchesSelection(bound, fresh) ? "invalidated" : "selection-changed";
  setDiagnosis(row, diagnosis);
  row.reason += `. ${diagnostics[diagnosis]}`;
}

/** Only a daemon's authenticated receipt can establish its running version and handle state. */
// used-by: test/memory-profile-shards.test.ts
export function evaluateMemoryProfileCheck(expected: ExpectedMemoryProfile, evidence: readonly ProfileEvidence[], homeRefusal?: string): MemoryProfileCheck {
  const daemons: CheckedMemoryDaemon[] = [];
  for (const item of evidence) {
    if (item.liveness === "gone") continue;
    const { project, descriptor, status } = item;
    const result: CheckedMemoryDaemon = { projectId: project.id, projectRoot: project.root, pid: project.pid, instanceId: project.instanceId,
      hubVersion: null, agentMemVersion: null, memoryProfile: null, scope: "unknown", ready: false };
    const reject = (reason: string) => { result.reason = reason; daemons.push(result); };
    if (item.liveness !== "live" || !project.pidSignature || !project.instanceId || !project.pid) { reject("running owner identity is unknown"); continue; }
    if (!descriptor || descriptor.pid !== project.pid || descriptor.pidSignature !== project.pidSignature || descriptor.projectId !== project.id
      || descriptor.instanceId !== project.instanceId || descriptor.cwd !== project.root || !object(status) || status.pid !== project.pid
      || status.projectId !== project.id || status.instanceId !== project.instanceId || status.cwd !== project.root) { reject("authenticated running identity was not confirmed"); continue; }
    if (typeof status.version === "string") result.hubVersion = status.version;
    const bound = receipt(status.memoryProfile);
    if (!bound || !item.canonicalHome) { reject("running memory home/profile receipt is unavailable"); continue; }
    result.memoryProfile = bound; result.agentMemVersion = bound.agentMemVersion;
    if (item.canonicalHome !== expected.home) { result.scope = "different-home"; result.reason = "different canonical memory home"; daemons.push(result); continue; }
    result.scope = "same-home";
    if (!result.hubVersion || !/^[0-9]+\.[0-9]+\.[0-9]+$/.test(result.hubVersion) || !generationCapable(bound.agentMemVersion)) { reject("running memory library does not confirm generation support"); continue; }
    if (bound.profile === undefined || bound.state !== "ready") {
      if (bound.profile === undefined) {
        result.ready = true; result.quiesced = true; result.reason = `memory handle ${bound.state}; quiesced`;
      } else result.reason = "running memory binding is not ready";
      if (bound.state !== "disabled") diagnoseUnavailable(expected, result, bound, homeRefusal);
      daemons.push(result); continue;
    }
    // #536: on a split home each hub is bound to its own project's shard, so compare like with like.
    let want: ExpectedMemoryProfile = expected;
    try { want = shardProfileForProject(expected.home, project.root) ?? expected; }
    catch (error) { reject(memoryCause(error) ?? "running memory binding differs from the selected profile"); continue; }
    if (!matchesSelection(bound, want)) { setDiagnosis(result, "selection-changed"); reject("running memory binding differs from the selected profile"); continue; }
    result.ready = true; daemons.push(result);
  }
  const relevant = daemons.filter(row => row.scope !== "different-home");
  const ready = relevant.every(row => row.ready);
  return { ready, expected, daemons, ...(!relevant.length ? { reason: "no live binding in this registry for this memory home; quiesced in this inventory only" } : {}) };
}

/** Reuse the recovery planner's readonly SQLite reader: never constructs/migrates a Registry. */
// used-by: test/memory-profile-check.test.ts
export function readProfileCheckProjects(registryHome = hubHome()): Project[] {
  const absolute = resolve(registryHome), root = parse(absolute).root;
  let cursor = root;
  for (const part of absolute.slice(root.length).split(sep).filter(Boolean)) {
    cursor = join(cursor, part);
    let stat: ReturnType<typeof lstatSync>;
    try { stat = lstatSync(cursor); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw new Error("profile-check registry path unavailable"); }
    // Existing directory aliases are supported, but a dangling alias is not proof of an absent registry.
    if (stat.isSymbolicLink()) { try { stat = lstatSync(realPath(cursor)); } catch { throw new Error("profile-check registry path unavailable"); } }
    if (!stat.isDirectory() || !(Number(stat.mode) & 0o111)) throw new Error("profile-check registry path unavailable");
    accessSync(cursor, constants.X_OK);
  }
  const file = join(absolute, "registry.db");
  let stat: ReturnType<typeof lstatSync>;
  try { stat = lstatSync(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw new Error("profile-check registry unavailable"); }
  if (!stat.isFile() || stat.isSymbolicLink() || !(Number(stat.mode) & 0o444)) throw new Error("profile-check registry unavailable");
  accessSync(file, constants.R_OK);
  return registeredProjects(canonicalPath(absolute));
}

// used-by: test/memory-profile-check.test.ts
export async function probeMemoryProfile(project: Project): Promise<ProfileEvidence> {
  const liveness = project.pid ? processLiveness(project.pid, project.pidSignature) : project.instanceId ? "unknown" : "gone";
  const evidence: ProfileEvidence = { project, liveness };
  if (liveness !== "live" || !project.pidSignature || !project.instanceId) return evidence;
  const descriptor = readControl(project.stateDir);
  evidence.descriptor = descriptor;
  if (!descriptor || descriptor.pid !== project.pid || descriptor.pidSignature !== project.pidSignature || descriptor.projectId !== project.id
    || descriptor.instanceId !== project.instanceId || descriptor.cwd !== project.root) return evidence;
  let client: ControlClient | undefined;
  try {
    client = await ControlClient.connect(project.stateDir, { role: "console", projectId: project.id, instanceId: project.instanceId, projectRoot: project.root }, 3000, descriptor.protocol);
    const reply = await client.request({ t: "status" }, 5000);
    if (reply.t !== "status" || reply.ok === false) return evidence;
    evidence.status = reply.status;
    const bound = object(reply.status) ? receipt(reply.status.memoryProfile) : undefined;
    if (bound) evidence.canonicalHome = canonicalPath(bound.home);
    evidence.liveness = processLiveness(project.pid!, project.pidSignature);
  } catch { /* A timeout, old protocol or refusal is unknown evidence, never permission to migrate. */ }
  finally { client?.close(); }
  return evidence;
}

export async function checkMemoryProfiles(expected: ExpectedMemoryProfile, options: {
  registryHome?: string;
  projects?: readonly Project[];
  probe?: (project: Project) => Promise<ProfileEvidence>;
} = {}): Promise<MemoryProfileCheck> {
  let projects: readonly Project[];
  let registryHome = resolve(options.registryHome ?? hubHome());
  try { projects = options.projects ?? readProfileCheckProjects(registryHome); registryHome = canonicalPath(registryHome); }
  catch { return { ready: false, expected, registryHome, daemons: [], reason: "project registry could not be read without mutation" }; }
  const evidence: ProfileEvidence[] = [];
  for (const project of projects) evidence.push(await (options.probe ?? probeMemoryProfile)(project));
  const home = canonicalPath(expected.home);
  // Check the loaded reader once, after the asynchronous probes and before any restart advice.
  const refusal = await curatedReadRefusal(home);
  return { ...evaluateMemoryProfileCheck({ ...expected, home }, evidence, refusal), registryHome };
}

const latchCauses = ["home-changed", "profile-changed", "alias-changed", "metadata-read", "metadata-stat", "store-status"];

// Project only a closed set of values. Never echo a path, error, sync payload or registry count.
export async function checkOwnMemoryProfile(connect: () => Promise<ControlClient>) {
  let client: ControlClient | undefined, reply: unknown;
  try {
    client = await connect();
    reply = await client.request({ t: "status", profileCheck: true }, 5000);
  } catch {
    throw new Error("Cannot reach the current project hub. Check ahub status in your original project.");
  } finally { client?.close(); }
  if (object(reply) && reply.profileCheck === "refused")
    throw new Error("Profile checks are unavailable to remote peers and private turns. Retry ahub memory profile-check in a public local turn.");
  const status = object(reply) && reply.t === "status" && reply.ok !== false && reply.profileCheck === "public" ? reply.status : undefined;
  const value = object(status) && object(status.memoryProfile) ? status.memoryProfile : undefined;
  const profile = value?.profile === "shared-v1" || value?.profile === "generation" ? value.profile : "unknown";
  const state = value?.state === "ready" && profile !== "unknown" ? "ready"
    : value?.state === "disabled" || value?.state === "unavailable" || value?.state === "stale" ? value.state : "unknown";
  const diagnosis = typeof value?.latchCause === "string" && latchCauses.includes(value.latchCause) ? value.latchCause
    : state === "unavailable" && profile === "unknown" ? "missing-handle" : state;
  const ready = state === "ready" && diagnosis === "ready";
  const nextStep = ready ? "No action needed for this binding."
    : state === "disabled" ? "Check the project's native memory setting with ahub doctor."
    : diagnosis === "missing-handle" ? "Check ahub doctor for the memory opening failure before planning a restart."
    : state === "unknown" ? "Check ahub status and retry with a hub that supports project profile checks."
    : "Check the memory selection with ahub doctor and preview recovery with ahub restart --dry-run.";
  return { scope: "own-project" as const, migrationEvidence: false, ready, profile, state, diagnosis, nextStep };
}

type OwnMemoryProfileCheck = Awaited<ReturnType<typeof checkOwnMemoryProfile>>;

export function formatMemoryProfileCheck(result: MemoryProfileCheck | OwnMemoryProfileCheck): string {
  if ("scope" in result) return [
    "memory profile-check: own project only, not migration evidence",
    `profile: ${result.profile}, state: ${result.state}, diagnosis: ${result.diagnosis}`,
    result.nextStep,
  ].join("\n");
  // #2155 AC5: `ready` means the checked hubs open a profile; unbound hubs are fail-open and counted so it is not read as
  // "every hub has memory". The exit code stays 0 for them (docs/agent-notes/daemon.md records the decision).
  const unbound = result.daemons.filter(row => row.quiesced).length;
  const lines = [`memory profile-check: ${result.ready ? "ready" : "not ready"}${unbound ? ` (${unbound} unbound)` : ""}`, `home: ${result.expected.home}`, `selected: ${result.expected.profile}${result.expected.generation ? ` ${result.expected.generation}` : ""}`];
  if (result.registryHome) lines.push(`registry inventory: ${result.registryHome}`, "scope: this registry only; check other custom registries separately before migration");
  if (result.reason) lines.push(result.reason);
  for (const row of result.daemons) {
    lines.push(`${row.projectId} pid:${row.pid ?? "unknown"} hub:${row.hubVersion ?? "unknown"} agent-mem:${row.agentMemVersion ?? "unknown"} ${row.quiesced ? "unbound" : row.memoryProfile?.profile ?? "unknown"}${row.memoryProfile?.generation ? ` ${row.memoryProfile.generation}` : ""}: ${row.quiesced ? row.reason : row.ready ? "ready" : row.reason ?? "not ready"}`);
    if (row.nextStep) lines.push(`  ${row.nextStep}`);
  }
  return lines.join("\n");
}
