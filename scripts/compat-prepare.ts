import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, closeSync, constants, fchmodSync, fstatSync, ftruncateSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkComparisons, publishedReceipt, type SourceComparison } from "./compat-source-publish.ts";
import { autoAdmit, compatBranch, newestControl, MAX_COMPAT_IDS, planCompatPublish, upstreamIdentities, type CompatPullRequest, type CompatPublishPlan, type PublishedReceipt, type PublishCandidate, type PublishManifestEntry } from "./compat-publish.ts";
import { SOURCES } from "./compat-sources.ts";
import { parseDiagnostic } from "./compat-receipts/types.ts";
import { COMPAT_TABLE, hasVerifiedCompatVersion, patchCompatSource, readCompatVerified } from "./compat-publish-files.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const JSON_CAP = 4 * 1024 * 1024, ASSET_CAP = 64 * 1024 * 1024, MAX_FILES = 64, MAX_PULLS = 64, MAX_DEPTH = 3, TOTAL_MS = 20 * 60_000;
const SOURCE = "src/adapters/compat.ts";
const ASSETS = ["plugins/agent-hub/server.js", "plugins/agent-hub/.claude-plugin/plugin.json", "plugins/agent-hub/ROLE-NOTICE.md"];
export interface PrepareCompatInput { root?: string; watchFile: string; summariesDir: string; out: string; sourceBaseSha: string; date: string; dryRun?: boolean; retry?: boolean }
export interface CompatBuildContext { root: string; env: NodeJS.ProcessEnv; timeoutMs: number; signal: AbortSignal }
export interface PrepareCompatPorts { compareSources?(id: string, from: string, to: string): SourceComparison; /** #2473 E1: id to upstream identity (see upstreamIdentities). Without it no ids are grouped. */ upstreams?: Record<string, string>; build?(context: CompatBuildContext): Promise<void>; head?(): string; onVerified?(message: string): void }
export interface PreparedBundleDescriptor {
  sources?: SourceComparison[];
  schemaVersion: 1; id: string; version: string; sourceBaseSha: string; originalSourceSha256: string; receiptPath: string;
  files: Record<string, { sha256: string; size: number }>;
}
/** #2473 E1: a grouped PR's bundle. `receipts` lists every id with its receipt path (sorted by id); each receipt file is `receipt-<id>.md`. */
export interface PreparedGroupDescriptor {
  sources?: SourceComparison[];
  schemaVersion: 2; ids: string[]; version: string; sourceBaseSha: string; originalSourceSha256: string;
  receipts: { id: string; receiptPath: string }[]; files: Record<string, { sha256: string; size: number }>;
}
export interface PreparedCompatArtifact {
  schemaVersion: 1; sourceBaseSha: string; dryRun: boolean;
  watch: { code: 0 | 3; report: string; candidates: PublishCandidate[]; verified: string[] };
  artifacts: unknown[]; rejectedBatch: boolean;
  plan: CompatPublishPlan;
  projections: CompatPublishPlan["actions"];
  bundles: { id: string; version: string; directory: string; descriptorSha256: string; descriptorSize: number; ids?: string[] }[];
  /** #2473 E1: the id to upstream map the plan grouped by, present only when grouping was on. The publisher recomputes the plan from it. */
  upstreams?: Record<string, string>;
  /** #2473 E1: the watcher could not read the pull inventory in full, so nothing was planned against pull requests and no bundle was made. The publisher then withholds its pull-request writes and still updates the tracker. */
  pullsUnknown?: true;
}
export class CompatPrepareError extends Error {
  readonly cause: "input" | "build" | "timeout" | "restore" | "output" | "source-comparison";
  constructor(cause: CompatPrepareError["cause"]) {
    super(`compat preparation ${cause}; no GitHub operation performed` +
      (cause === "source-comparison" ? ". Check the exact artifacts, digests and archive limits before retrying." : ""));
    this.cause = cause;
    this.name = "CompatPrepareError";
  }
}
const hash = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
function ownedDirectory(directory: string): void {
  const info = lstatSync(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || process.getuid && info.uid !== process.getuid() || (info.mode & 0o022) !== 0) throw new CompatPrepareError("input");
}
function read(file: string, cap: number): { bytes: Buffer; mode: number } {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || info.size > cap || process.getuid && info.uid !== process.getuid()) throw new CompatPrepareError("input");
    const bytes = Buffer.alloc(info.size + 1); let size = 0;
    while (size < bytes.length) { const n = readSync(fd, bytes, size, bytes.length - size, size); if (!n) break; size += n; }
    if (size !== info.size || fstatSync(fd).size !== info.size) throw new CompatPrepareError("input");
    return { bytes: bytes.subarray(0, size), mode: info.mode & 0o777 };
  } finally { closeSync(fd); }
}
function restore(file: string, value: { bytes: Buffer; mode: number }): void {
  const fd = openSync(file, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || process.getuid && info.uid !== process.getuid()) throw new CompatPrepareError("restore");
    // Write through the opened leaf; neither a symlink nor a hardlink may redirect restoration.
    ftruncateSync(fd, 0); writeFileSync(fd, value.bytes); fchmodSync(fd, value.mode);
  } finally { closeSync(fd); }
}
function json(file: string): unknown { try { return JSON.parse(read(file, JSON_CAP).bytes.toString("utf8")); } catch { throw new CompatPrepareError("input"); } }
function object(value: unknown): value is Record<string, unknown> { return !!value && typeof value === "object" && !Array.isArray(value); }
function watch(value: unknown, manifest: Record<string, PublishManifestEntry>): PreparedCompatArtifact["watch"] {
  if (!object(value) || value.schemaVersion !== 1 || value.code !== 0 && value.code !== 3 || typeof value.report !== "string" || value.report.length > JSON_CAP || !Array.isArray(value.ahead) || !Array.isArray(value.verified)) throw new CompatPrepareError("input");
  const report = value.report.replace(/\p{Cc}/gu, character => character === "\n" ? character : "");
  // Trusted watcher display text is opaque; machine decisions use only structured fields.
  const candidates = value.ahead as PublishCandidate[];
  // Planner validates canonical identities, duplicate IDs and the sixteen-ID ceiling (#1808).
  planCompatPublish({ manifest, candidates, artifacts: [], existingPullRequests: [], dryRun: false });
  if (value.code === 0 && candidates.length) throw new CompatPrepareError("input");
  const verified: string[] = [];
  if (value.verified.length > MAX_COMPAT_IDS) throw new CompatPrepareError("input");
  for (const id of value.verified) {
    if (typeof id !== "string" || !/^[a-z][a-z0-9-]*$/.test(id) || !Object.hasOwn(manifest, id)
      || verified.includes(id) || candidates.some(candidate => candidate.id === id)) throw new CompatPrepareError("input");
    verified.push(id);
  }
  return { code: value.code, report, candidates: candidates.map(row => ({ id: row.id, version: row.version })), verified };
}
/** The watcher could not read the pull inventory completely (or it is past the bound): preparation plans against no pull request and prepares nothing, never a partial plan. */
export function pullsUnknown(value: unknown): boolean { return object(value) && (value.openPullsUnknown === true || Array.isArray(value.openPulls) && value.openPulls.length > MAX_PULLS); }
/** #2473 E1: the open bot compat PRs the watcher read (data only, unverified: the publisher verifies ownership). A malformed row is dropped, never a reason to stop preparation. */
export function readOpenPulls(value: unknown, manifest: Record<string, PublishManifestEntry>): CompatPullRequest[] {
  if (!object(value) || !Array.isArray(value.openPulls) || pullsUnknown(value)) return [];
  const rows: CompatPullRequest[] = [], seen = new Set<string>();
  for (const row of value.openPulls) {
    if (!object(row) || !Number.isSafeInteger(row.number) || Number(row.number) <= 0 || typeof row.id !== "string" || typeof row.version !== "string" || typeof row.branch !== "string") continue;
    const ids = Array.isArray(row.ids) ? row.ids : undefined;
    const members = ids ?? [row.id];
    if (members.length > MAX_COMPAT_IDS || members.some((id, i) => typeof id !== "string" || !Object.hasOwn(manifest, id) || i > 0 && String(members[i - 1]) >= id) || members[0] !== row.id
      || row.branch !== compatBranch(members as string[], row.version) || (row.state !== undefined && row.state !== "open" && row.state !== "merged")) continue;
    const state = row.state === "merged" ? "merged" : "open", key = `${state}:${row.branch}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({ number: Number(row.number), id: row.id, version: row.version, state, branch: row.branch, ...(ids ? { ids: ids as string[] } : {}) });
  }
  try { planCompatPublish({ manifest, candidates: [], artifacts: [], existingPullRequests: rows, dryRun: false }); } catch { return []; }
  return rows;
}
function summaries(directory: string): unknown[] {
  ownedDirectory(directory); const found: unknown[] = []; let count = 0;
  const visit = (current: string, depth: number) => {
    if (depth > MAX_DEPTH) throw new CompatPrepareError("input");
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (++count > MAX_FILES || entry.isSymbolicLink()) throw new CompatPrepareError("input");
      const file = join(current, entry.name);
      if (entry.isDirectory()) { ownedDirectory(file); visit(file, depth + 1); }
      else if (!entry.isFile()) throw new CompatPrepareError("input");
      else if (entry.name === "summary.json") found.push(json(file));
    }
  };
  visit(directory, 0); return found;
}
/** #2466: a receipt's legs and installation may carry closed diagnostic codes. The publisher reads exact leg keys, so they are checked here (an unknown one refuses the batch) and removed before planning; they are never forwarded. */
function splitDiagnostics(raw: unknown[], manifest: Record<string, PublishManifestEntry>): { values: unknown[]; refused: boolean } {
  let refused = false;
  const strip = (row: unknown, names: ReadonlySet<string>): unknown => {
    if (!object(row) || row.diagnostic === undefined) return row;
    const { diagnostic, ...rest } = row;
    if (!parseDiagnostic(diagnostic, names)) refused = true;
    return rest;
  };
  const values = raw.map(value => {
    if (!object(value)) return value;
    const spec = typeof value.id === "string" && Object.hasOwn(manifest, value.id) ? manifest[value.id] : undefined, names = new Set(spec?.legs.map(leg => leg.id) ?? []);
    return { ...value, ...(object(value.installation) ? { installation: strip(value.installation, names) } : {}), ...(Array.isArray(value.legs) ? { legs: value.legs.map(leg => strip(leg, names)) } : {}) };
  });
  return { values, refused };
}
/** Preserve actual scalar measurements, but never carry producer prose into the trusted artifact. */
function canonicalEnvelopes(raw: unknown[], plan: CompatPublishPlan, candidates: PublishCandidate[], manifest: Record<string, PublishManifestEntry>): { artifacts: unknown[]; rejectedBatch: boolean } {
  const rejected = () => ({ artifacts: [], rejectedBatch: true });
  if (raw.length > candidates.length || plan.actions.some(action => action.kind === "update-drift" && action.cause === "malformed-artifact")) return rejected();
  const artifacts: unknown[] = [];
  for (const value of raw) {
    if (!object(value)) return rejected();
    const candidate = candidates.find(row => row.id === value.id && row.version === value.version);
    if (!candidate || typeof value.generatedAt !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value.generatedAt)
      || !Number.isFinite(Date.parse(value.generatedAt)) || new Date(value.generatedAt).toISOString() !== value.generatedAt
      || !object(value.bounds) || !Number.isSafeInteger(value.elapsedMs) || Number(value.elapsedMs) < 0) return rejected();
    const bounds: Record<string, number> = {};
    for (const key of ["totalMs", "legMs", "cleanupMs", "outputMs"]) {
      const measurement = value.bounds[key];
      if (typeof measurement !== "number" || !Number.isSafeInteger(measurement) || measurement <= 0) return rejected();
      bounds[key] = measurement;
    }
    const grouped = plan.actions.find(row => (row.kind === "create-group-pr" || row.kind === "update-group-pr") && row.ids.includes(candidate.id) && row.version === candidate.version);
    const action = grouped ?? plan.actions.find(row => row.kind !== "supersede-pr" && row.id === candidate.id && row.version === candidate.version);
    if (!action || action.kind === "supersede-pr" || !object(value.installation)) return rejected();
    const spec = manifest[candidate.id]!, projected: PublishedReceipt | undefined = action.kind === "update-drift" ? undefined : "receipts" in action ? action.receipts.find(row => row.id === candidate.id) : action.receipt;
    const legs = projected?.legs ?? (action.kind === "update-drift" ? action.legs : []);
    if (!legs.length) return rejected();
    const policy = projected?.autoAdmit ?? autoAdmit(candidate.id, spec);
    artifacts.push({ ...(action.kind === "update-drift" && action.control ? { control: action.control } : {}), schemaVersion: 1, id: candidate.id, version: candidate.version, generatedAt: value.generatedAt, bounds, elapsedMs: value.elapsedMs,
      procedureReceipt: spec.receipt, runnerOS: projected?.runnerOS ?? value.runnerOS, architecture: projected?.architecture ?? value.architecture,
      ownedStopConfirmed: projected?.ownedStopConfirmed ?? (action.kind === "update-drift" ? action.ownedStopConfirmed : undefined),
      processCleanup: projected?.processCleanup ?? (action.kind === "update-drift" ? action.processCleanup : undefined), processCleanupReason: "",
      containment: "disposable-runner-lifetime", autoAdmit: policy, eligible: false, outcome: projected?.outcome ?? value.outcome,
      artifact: value.artifact === null ? null : object(value.artifact) ? { method: spec.install.method, integrity: value.artifact.integrity } : undefined,
      integrity: value.integrity, installation: { status: value.installation.status, cause: value.installation.cause, reason: "", nextStep: "" },
      legs: legs.map(leg => ({ id: leg.id, category: leg.category, requiredForAdmission: leg.requiredForAdmission, status: leg.status, cause: leg.cause, reason: "", nextStep: "" })),
      ...(typeof value.survivorDetected === "boolean" ? { survivorDetected: value.survivorDetected } : {}) });
  }
  return { artifacts, rejectedBatch: false };
}
function sourceHead(root: string): string {
  const env = { PATH: process.env.PATH, HOME: root, LANG: "C", LC_ALL: "C", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_OPTIONAL_LOCKS: "0" };
  const args = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-C", root];
  try {
    const head = execFileSync("git", [...args, "rev-parse", "HEAD"], { env, encoding: "utf8", timeout: 5000, maxBuffer: 4096 }).trim();
    execFileSync("git", [...args, "diff", "--quiet", "--no-ext-diff", "--no-textconv", "HEAD", "--"], { env, timeout: 5000, stdio: "ignore" });
    return head;
  } catch { throw new CompatPrepareError("input"); }
}
async function build(context: CompatBuildContext): Promise<void> {
  try {
    const pinned = read(join(context.root, ".bun-version"), JSON_CAP).bytes.toString("utf8").trim();
    const actual = execFileSync("bun", ["--version"], { env: context.env, encoding: "utf8", timeout: Math.min(context.timeoutMs, 5000), maxBuffer: 4096 }).trim();
    if (actual !== pinned) throw new CompatPrepareError("build");
    await new Promise<void>((accept, reject) => {
      const child = spawn("bun", ["run", "build"], { cwd: context.root, env: context.env, detached: true, stdio: "ignore" });
      let stopped = false;
      const stop = () => {
        stopped = true;
        if (child.pid && child.exitCode === null && child.signalCode === null) try { process.kill(-child.pid, "SIGKILL"); } catch { /* The close event still decides completion. */ }
      };
      const timer = setTimeout(stop, context.timeoutMs); context.signal.addEventListener("abort", stop, { once: true });
      child.once("spawn", () => { if (context.signal.aborted) stop(); });
      child.once("error", () => { clearTimeout(timer); context.signal.removeEventListener("abort", stop); reject(new CompatPrepareError("build")); });
      child.once("close", code => { clearTimeout(timer); context.signal.removeEventListener("abort", stop); if (stopped) reject(new CompatPrepareError("timeout")); else if (code !== 0) reject(new CompatPrepareError("build")); else accept(); });
    });
  } catch (error) { throw error instanceof CompatPrepareError ? error : new CompatPrepareError("build"); }
}
function write(file: string, bytes: Uint8Array | string): void { writeFileSync(file, bytes, { flag: "wx", mode: 0o600 }); }

// Reconcile only the validated, canonical batch. Never rescue an invalid receipt by dropping its candidate.
function reconcileRetry(result: PreparedCompatArtifact, source: string, manifest: Record<string, PublishManifestEntry>, ports: PrepareCompatPorts, open: readonly CompatPullRequest[]) {
  const upstreams = ports.upstreams;
  if (result.rejectedBatch) return;
  const dropped = result.watch.candidates.filter(({ id, version }) =>
    (!manifest[id]!.observe || autoAdmit(id, manifest[id]!)) && hasVerifiedCompatVersion(source, id, version));
  if (!dropped.length) return;
  const ids = new Set(dropped.map(row => row.id));
  result.watch.candidates = result.watch.candidates.filter(row => !ids.has(row.id));
  result.watch.verified.push(...ids);
  result.artifacts = result.artifacts.filter(row => !object(row) || !ids.has(String(row.id)));
  result.plan = planCompatPublish({ manifest, candidates: result.watch.candidates, artifacts: result.artifacts, existingPullRequests: open, dryRun: result.dryRun, ...(upstreams ? { upstreams } : {}) });
  result.projections = result.plan.actions;
  const message = `Already verified on fresh main, skipped ${dropped.map(row => row.id + " " + row.version).join(", ")}.`;
  result.watch.report = message + "\n\nOriginal watch report before the retry\n\n" + result.watch.report;
  ports.onVerified?.(message);
}

/** Trusted read-only job only; native summaries never provide executable source or generated bundle bytes. */
async function prepare(input: PrepareCompatInput, ports: PrepareCompatPorts): Promise<PreparedCompatArtifact> {
  const root = resolve(input.root ?? ROOT), out = resolve(input.out);
  if (!ports.head && root !== ROOT || !/^[a-f0-9]{40}$/.test(input.sourceBaseSha) || !/^\d{4}-\d{2}-\d{2}$/.test(input.date)
    || new Date(`${input.date}T00:00:00.000Z`).toISOString().slice(0, 10) !== input.date || input.dryRun !== undefined && typeof input.dryRun !== "boolean") throw new CompatPrepareError("input");
  ownedDirectory(root);
  if ((ports.head ?? (() => sourceHead(root)))() !== input.sourceBaseSha || lstatSync(out, { throwIfNoEntry: false })) throw new CompatPrepareError("input");
  const manifestData = json(join(root, "scripts/compat-receipts/manifest.json"));
  if (!object(manifestData) || !object(manifestData.entries)) throw new CompatPrepareError("input");
  const manifest = manifestData.entries as Record<string, PublishManifestEntry>, watchData = json(resolve(input.watchFile)), observed = watch(watchData, manifest), open = readOpenPulls(watchData, manifest);
  const split = splitDiagnostics(summaries(resolve(input.summariesDir)), manifest), raw = split.values, planInput = { manifest, candidates: observed.candidates, existingPullRequests: open, dryRun: !!input.dryRun, ...(ports.upstreams ? { upstreams: ports.upstreams } : {}) };
  const originalPlan = planCompatPublish({ ...planInput, artifacts: raw }), canonical = split.refused ? { artifacts: [], rejectedBatch: true } : canonicalEnvelopes(raw, originalPlan, observed.candidates, manifest);
  const plan = planCompatPublish({ ...planInput, artifacts: canonical.rejectedBatch ? [{}] : canonical.artifacts });
  if (!canonical.rejectedBatch && JSON.stringify(plan) !== JSON.stringify(originalPlan)) throw new CompatPrepareError("input");
  const originals = new Map([SOURCE, ...ASSETS].map(file => [file, read(join(root, file), ASSET_CAP)]));
  if (lstatSync(join(root, COMPAT_TABLE), { throwIfNoEntry: false })) originals.set(COMPAT_TABLE, read(join(root, COMPAT_TABLE), ASSET_CAP));
  const source = originals.get(SOURCE)!.bytes.toString("utf8"), result: PreparedCompatArtifact = { schemaVersion: 1, sourceBaseSha: input.sourceBaseSha,
    dryRun: !!input.dryRun, watch: observed, ...canonical, plan, projections: plan.actions, bundles: [], ...(ports.upstreams ? { upstreams: ports.upstreams } : {}), ...(pullsUnknown(watchData) ? { pullsUnknown: true as const } : {}) };
  if (input.retry === true) reconcileRetry(result, source, manifest, ports, open);
  const parent = dirname(out); ownedDirectory(parent); mkdirSync(out, { mode: 0o700 });
  const home = mkdtempSync(join(tmpdir(), "ahub-compat-prepare-")), controller = new AbortController(), deadline = performance.now() + TOTAL_MS;
  const timer = setTimeout(() => controller.abort(), TOTAL_MS);
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home, TMPDIR: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, XDG_DATA_HOME: home,
    LANG: "C", LC_ALL: "C", TZ: "UTC", TERM: "dumb", AHUB_BUILD_PINNED_BUN: "1" };
  try {
    for (const action of result.plan.actions) {
      if (pullsUnknown(watchData)) continue;
      if (action.kind !== "create-pr" && action.kind !== "update-pr" && action.kind !== "create-group-pr" && action.kind !== "update-group-pr") continue;
      const grouped = "receipts" in action, ids = grouped ? [...action.ids] : [action.id];
      const receipts: PublishedReceipt[] = grouped ? action.receipts : [action.receipt];
      if (ids.some(id => readCompatVerified(source, id).includes(action.version))) throw new CompatPrepareError("input");
      let sources: SourceComparison[] | undefined;
      try {
        if (action.draft) sources = ids.map(id => {
          const from = newestControl(readCompatVerified(source, id));
          if (!from) throw new CompatPrepareError("input");
          const remaining = Math.floor(deadline - performance.now());
          if (remaining <= 0) throw new CompatPrepareError("timeout");
          if (ports.compareSources) return ports.compareSources(id, from, action.version);
          return JSON.parse(execFileSync("bun", ["--no-install", "scripts/compat-source-diff.ts", "--metadata", id, from, action.version],
            { cwd: root, env, encoding: "utf8", timeout: remaining, maxBuffer: JSON_CAP, stdio: ["ignore", "pipe", "pipe"] })) as SourceComparison;
        });
        checkComparisons(sources, receipts, id => readCompatVerified(source, id));
      } catch (error) {
        if (error instanceof CompatPrepareError) throw error;
        if (performance.now() >= deadline || (error instanceof Error && "code" in error && error.code === "ETIMEDOUT"))
          throw new CompatPrepareError("timeout");
        // Neither the child output nor the parser's exception may expose upstream text.
        throw new CompatPrepareError("source-comparison");
      }
      const paths = ids.map(id => `docs/verification/${input.date}-compat-${id}-${action.version}.md`);
      const patched = ids.reduce((text, id, i) => patchCompatSource(text, id, action.version, paths[i]!), source);
      const directory = `${ids.join("+")}-${action.version}`, target = join(out, directory); mkdirSync(target, { mode: 0o700 });
      try {
        restore(join(root, SOURCE), { ...originals.get(SOURCE)!, bytes: Buffer.from(patched) });
        const timeoutMs = Math.floor(deadline - performance.now());
        if (timeoutMs <= 0 || controller.signal.aborted) throw new CompatPrepareError("timeout");
        await (ports.build ?? build)({ root, env, timeoutMs, signal: controller.signal });
        if (controller.signal.aborted || performance.now() >= deadline) throw new CompatPrepareError("timeout");
        if (read(join(root, SOURCE), ASSET_CAP).bytes.toString("utf8") !== patched) throw new CompatPrepareError("build");
        const contents: Record<string, Buffer> = { "compat.ts": Buffer.from(patched), "server.js": read(join(root, ASSETS[0]!), ASSET_CAP).bytes, "plugin.json": read(join(root, ASSETS[1]!), ASSET_CAP).bytes };
        if (grouped) ids.forEach((id, i) => { contents[`receipt-${id}.md`] = Buffer.from(publishedReceipt(receipts[i]!, sources?.[i])); });
        else contents["receipt.md"] = Buffer.from(publishedReceipt(receipts[0]!, sources?.[0]));
        const files: PreparedBundleDescriptor["files"] = {};
        for (const [name, bytes] of Object.entries(contents)) { files[name] = { sha256: hash(bytes), size: bytes.length }; write(join(target, name), bytes); }
        const descriptor: PreparedBundleDescriptor | PreparedGroupDescriptor = grouped
          ? { schemaVersion: 2, ids, version: action.version, sourceBaseSha: input.sourceBaseSha, originalSourceSha256: hash(source), receipts: ids.map((id, i) => ({ id, receiptPath: paths[i]! })), files }
          : { schemaVersion: 1, id: action.id, version: action.version, sourceBaseSha: input.sourceBaseSha, originalSourceSha256: hash(source), receiptPath: paths[0]!, files };
        if (sources) descriptor.sources = sources;
        const encoded = `${JSON.stringify(descriptor, null, 2)}\n`; write(join(target, "descriptor.json"), encoded);
        result.bundles.push({ id: ids[0]!, version: action.version, directory, descriptorSha256: hash(encoded), descriptorSize: Buffer.byteLength(encoded), ...(grouped ? { ids } : {}) });
      } finally {
        let failed = false;
        for (const [file, original] of originals) try { restore(join(root, file), original); } catch { failed = true; }
        if (failed) throw new CompatPrepareError("restore");
      }
    }
    write(join(out, "index.json"), `${JSON.stringify(result, null, 2)}\n`); return result;
  } catch (error) { throw error instanceof CompatPrepareError ? error : new CompatPrepareError("build"); }
  finally { clearTimeout(timer); controller.abort(); rmSync(home, { recursive: true, force: true }); }
}

export async function prepareCompatArtifacts(input: PrepareCompatInput, ports: PrepareCompatPorts = {}): Promise<PreparedCompatArtifact> {
  try { return await prepare(input, ports); }
  catch (error) { throw error instanceof CompatPrepareError ? error : new CompatPrepareError("input"); }
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2), fields: Record<string, string> = {}; let dryRun = false, retry = false;
    while (args.length) { const key = args.shift()!; if (key === "--dry-run" && !dryRun) { dryRun = true; continue; }
      if (key === "--retry" && !retry) { retry = true; continue; }
      if (!["--watch", "--summaries", "--out", "--source-base", "--date"].includes(key) || fields[key] || !args.length || !args[0] || args[0].startsWith("--")) throw new CompatPrepareError("input"); fields[key] = args.shift()!; }
    if (["--watch", "--summaries", "--out", "--source-base", "--date"].some(key => !fields[key])) throw new CompatPrepareError("input");
    const result = await prepareCompatArtifacts({ watchFile: fields["--watch"]!, summariesDir: fields["--summaries"]!, out: fields["--out"]!, sourceBaseSha: fields["--source-base"]!, date: fields["--date"]!, dryRun, retry }, {
      upstreams: upstreamIdentities(SOURCES),
      onVerified(message) { if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, message + "\n"); },
    });
    console.log(JSON.stringify({ schemaVersion: 1, bundles: result.bundles.length }));
  } catch (error) { console.error(error instanceof CompatPrepareError ? error.message : "compat preparation input invalid; no GitHub operation performed"); process.exitCode = 1; }
}
