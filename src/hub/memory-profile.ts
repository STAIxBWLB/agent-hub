import { createHash } from "node:crypto";
import { existsSync, lstatSync, opendirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  CandidateStore, MemoryStore, aliasLogPath, assertProjectActive, realPath, memoryHome, memoryProjectKey, openShardStore, readProfileJSON, readShardedSelection, resolveAlias, resolveProfile,
  resolveShardProfile, shardDir, shardKeyHash,
  type BoundProfile, type ProfileInput, type StoreOptions,
} from "@staix/agent-mem";
import * as agentMemExports from "@staix/agent-mem";
import { AGENT_MEM_HOST_API_RANGE, AGENT_MEM_RANGE, agentMemHostApiOk, agentMemVersionInRange } from "./agent-mem-range.ts";

/**
 * Whether a curated store directory holds a derived index. agent-mem names the file per index version (`index.db` through 0.24.0, `index-v4.db` from 0.25.0, a later release its own), and
 * `indexFileName` is not a root export, so any `index.db` or `index-v<N>.db` counts. Read-only; an unreadable directory has none. Never create or probe by opening the file.
 */
export function memoryIndexExists(memoryDir: string): boolean {
  try { return readdirSync(memoryDir).some(name => /^index(-v\d+)?\.db$/.test(name)); } catch { return false; }
}

// Only host-authored compatibility refusals may reach the CLI. Package metadata can contain arbitrary text.
class AgentMemCompatibilityError extends Error {}
const releaseLabel = (value: unknown) => typeof value === "string" && /^\d{1,9}\.\d{1,9}\.\d{1,9}$/.test(value) ? value : "unknown";
const apiLabel = (value: unknown) => Number.isSafeInteger(value) ? value : "unknown";

/** Validate metadata located through the actual imported entry, never the declared range alone. */
// used-by: test/memory-profile.test.ts
export function assertAgentMemVersion(metadata: unknown, range: string = AGENT_MEM_RANGE, hostApi?: { min?: unknown; version?: unknown }): string {
  const value = (metadata ?? {}) as { name?: unknown; version?: unknown };
  if (value.name !== "@staix/agent-mem" || !agentMemVersionInRange(value.version, range)) {
    throw new AgentMemCompatibilityError(`the loaded agent-mem ${releaseLabel(value.version)} is not a plain release inside the declared range ${range}. Install a release in that range with \`bun install --frozen-lockfile\`, or raise the range in package.json with a compatibility review`);
  }
  if (hostApi && !agentMemHostApiOk(hostApi.min, hostApi.version)) {
    throw new AgentMemCompatibilityError(`the loaded agent-mem ${value.version as string} declares host API ${apiLabel(hostApi.min)}..${apiLabel(hostApi.version)}, which does not intersect the supported ${AGENT_MEM_HOST_API_RANGE[0]}..${AGENT_MEM_HOST_API_RANGE[1]} (or HOST_API_MIN and HOST_API_VERSION are missing or invalid). Install a release that exports a compatible host API with \`bun install --frozen-lockfile\`, or review the hub for the new host API`);
  }
  return value.version as string;
}

const loadedAgentMem = (() => {
  try {
    if (!new URL(import.meta.url).pathname.endsWith("/src/hub/memory-profile.ts")) throw new Error("unattested bundled memory implementation");
    const entry = import.meta.resolve("@staix/agent-mem");
    if (!new URL(entry).pathname.endsWith("/src/index.ts")) throw new Error("unknown agent-mem entry layout");
    // The package exports src/index.ts. Bundles without this resolvable layout
    // cannot attest the imported implementation and must refuse to open memory.
    const metadata: unknown = JSON.parse(readFileSync(new URL("../package.json", entry), "utf8"));
    const actual = releaseLabel((metadata as { version?: unknown } | null)?.version);
    // Read through the namespace, never a named import: a package without the constants must refuse with a cause, not fail at module link.
    const exported = agentMemExports as unknown as { HOST_API_MIN?: unknown; HOST_API_VERSION?: unknown };
    try { return { version: assertAgentMemVersion(metadata, AGENT_MEM_RANGE, { min: exported.HOST_API_MIN, version: exported.HOST_API_VERSION }), valid: true, reason: undefined }; }
    catch (error) {
      if (!(error instanceof AgentMemCompatibilityError)) throw error;
      return { version: actual, valid: false, reason: error.message };
    }
  } catch { return { version: "unknown", valid: false, reason: "the loaded agent-mem could not be attested. Restore the pinned dependencies with `bun install --frozen-lockfile`" }; }
})();
export const AGENT_MEM_VERSION = loadedAgentMem.version;
function assertLoadedAgentMem(): void {
  if (!loadedAgentMem.valid) throw new Error(loadedAgentMem.reason ?? `the loaded agent-mem ${AGENT_MEM_VERSION} is not usable`);
}
/** #1611: why the loaded agent-mem is refused (version or host API, loaded and supported ranges, next step); undefined when it is usable. */
export const AGENT_MEM_REFUSAL: string | undefined = loadedAgentMem.valid ? undefined : loadedAgentMem.reason;
export const MEMORY_PROFILE_UNAVAILABLE = "memory profile unavailable; inspect the selector and generation state, run ahub memory profile-check";
const UNAVAILABLE = MEMORY_PROFILE_UNAVAILABLE;
/** agent-mem#15 T2: a split marker that is not active (captured, malformed) is never read as an empty or legacy store. */
// used-by: test/memory-profile-shards.test.ts
export const MEMORY_SPLIT_INCOMPLETE = "memory home has a curated split that is not active; finish it with amem migrate --shards --resume, then restart the hub";
/**
 * #2155: this project is outside the active sync placement inventory, so it has no curated shard and shared memory is off.
 * Admission is a person step in agent-mem; a restart alone can never help.
 */
// used-by: test/memory-profile-shards.test.ts
export const MEMORY_REALM_NOT_ADMITTED = "this project is not admitted to the active sync placement inventory, so shared memory is off; preview admission with amem migrate --sync-placement --admit . --dry-run in the project directory, apply it after review, then restart the hub";
/** The closed, path-free memory causes a caller may print as-is; every other failure keeps the generic text (#2155). */
const MEMORY_CAUSES: readonly string[] = [
  MEMORY_REALM_NOT_ADMITTED,
  MEMORY_SPLIT_INCOMPLETE,
  "An interrupted or still-running public-prune view migration retains profile.lock; wait for it to finish or run amem migrate --public-prune-view --resume.",
  "An interrupted or still-running sync-placement activation retains profile.lock; run amem migrate --sync-placement --resume, or amem migrate --sync-placement --abandon only while both markers retain their original v2 bytes.",
  "An interrupted or still-running writer-inventory renewal retains profile.lock; run amem migrate --sync-placement --resume, or amem migrate --sync-placement --abandon only before the first commit-log byte.",
  "An interrupted or still-running writer-inventory renewal retains profile.lock and unpublished intent staging; run amem migrate --sync-placement --abandon, then amem migrate --sync-placement --dry-run before another apply.",
  "A local purge is pending; keep the home closed and use amem doctor to check status.",
  "Memory read refused [cause: home-policy-unavailable]: the configured policy could not be loaded. Run amem doctor.",
];
/** True only for one of the closed causes, so a receipt never carries package text or a path (#2155). */
export function isMemoryCause(value: unknown): value is string {
  return typeof value === "string" && MEMORY_CAUSES.includes(value);
}
export function memoryCause(error: unknown): string | undefined {
  const message = error instanceof Error ? error.message : undefined;
  return isMemoryCause(message) ? message : undefined;
}
/** Hub memory options: the project key selects this project's shard once the home is split. */
/**
 * Hub memory options. `project` is the bound (alias-resolved) key; `projectKey`, when given, is the raw key it came
 * from, and the entry fence latches the binding unavailable once the alias log maps it elsewhere.
 */
export type ProfileMemoryOptions = Omit<StoreOptions, "memoryDir"> & { project?: string; projectKey?: string };

/** No handle was opened; distinct from an unavailable, still-bound handle. */
export interface UnboundMemoryProfileReceipt {
  state: "disabled" | "unavailable";
  home: string;
  agentMemVersion: string;
  error?: string;
  profile?: never;
  generation?: never;
  selectorRevision?: never;
  skippedRows?: never;
}

export type MemoryLatchCause = "home-changed" | "profile-changed" | "alias-changed" | "metadata-read" | "metadata-stat" | "store-status";
type UnavailableObserver = (neutralReason: string, cause: MemoryLatchCause) => void;

export interface MemoryProfileReceipt {
  latchCause?: MemoryLatchCause;
  profile: BoundProfile["kind"];
  generation?: string;
  state: "ready" | "unavailable";
  selectorRevision: string;
  home: string;
  agentMemVersion: string;
  error?: string;
  skippedRows: number;
}

function canonicalHome(path: string): string {
  if (existsSync(path)) return realPath(path);
  const parent = dirname(path);
  return parent === path ? resolve(path) : join(canonicalHome(parent), basename(path));
}
function sameProfile(a: BoundProfile, b: BoundProfile): boolean {
  return a.home === b.home && a.dir === b.dir && a.kind === b.kind
    && a.generation === b.generation && a.selectorRevision === b.selectorRevision
    && !!a.sharded === !!b.sharded && a.shardKey === b.shardKey && !!a.shardUser === !!b.shardUser;
}
// lstat, not exists: a dangling or unreadable marker is still a marker and must fail closed.
const splitMarked = (home: string) => lstatSync(join(home, "shards.json"), { throwIfNoEntry: false }) !== undefined;
/** Refuse an inactive split before any shard read, so the remedy names resume rather than the generic profile check. */
function assertActiveSplit(home: string): void {
  try { readShardedSelection(home); }
  catch (error) { throw new Error(memoryCause(error) ?? MEMORY_SPLIT_INCOMPLETE); }
}
/**
 * #2155: the same state agent-mem refuses on (`openShardStore`: a v3 selector and no `generation.json` in this project's
 * shard), read here without creating a lease, lock or shard. Anything unreadable answers false, so the generic text stays.
 */
function realmNotAdmitted(home: string, project: string | undefined): boolean {
  if (project === undefined || !splitMarked(home)) return false;
  try {
    const selector: unknown = JSON.parse(readFileSync(join(home, "profile.json"), "utf8"));
    if (!selector || typeof selector !== "object" || (selector as { schema?: unknown }).schema !== "agent-mem.profile/v3") return false;
    return lstatSync(join(shardDir(home, project), "generation.json"), { throwIfNoEntry: false }) === undefined;
  } catch { return false; }
}
/**
 * #2155: the one place that turns a failed shard open into the admission cause, and only in that state. Pure, so the mapping
 * is provable without a placement-active home; every other failure is returned unchanged. `home` is the canonical memory
 * directory `homeFor` resolves (`<memory root>/memory`), not a caller's `opts.home`.
 */
// used-by: test/memory-profile-shards.test.ts
export function profileOpenCause(home: string, project: string | undefined, error: unknown): unknown {
  return realmNotAdmitted(home, project) ? new Error(MEMORY_REALM_NOT_ADMITTED) : error;
}
/**
 * The one profile a binding may hold: this project's shard on a split home, the selected profile otherwise.
 * ponytail: the entry fence re-checks the project shard only; the user overlay shares its selection and selector
 * revision, so its own seal or machine drift goes unchecked. Add resolveShardProfile(home, { user: true }) if needed.
 */
function currentProfile(home: string, project: string | undefined): BoundProfile {
  if (!splitMarked(home)) return resolveProfile(home);
  assertActiveSplit(home);
  if (!project) throw new Error(UNAVAILABLE);
  return resolveShardProfile(home, { project });
}
function homeFor(opts: Pick<StoreOptions, "home">): string {
  return canonicalHome(opts.home === undefined ? memoryHome() : join(canonicalHome(opts.home), "memory"));
}
function receipt(profile: BoundProfile, state: MemoryProfileReceipt["state"], skippedRows = 0): MemoryProfileReceipt {
  return {
    profile: profile.kind, ...(profile.generation === undefined ? {} : { generation: profile.generation }),
    state, home: profile.home, selectorRevision: profile.selectorRevision, agentMemVersion: AGENT_MEM_VERSION, skippedRows,
    ...(state === "unavailable" ? { error: UNAVAILABLE } : {}),
  };
}

/** One stat tuple: the identity a metadata object carries between two reads. `follow` resolves a configured home's symlinks. */
function statStamp(path: string, follow = false): string {
  const stat = follow
    ? statSync(path, { bigint: true, throwIfNoEntry: false })
    : lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat) return "absent";
  const kind = stat.isDirectory() ? "d" : stat.isFile() ? "f" : stat.isSymbolicLink() ? "l" : "o";
  return `${kind}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

/** A directory with more names than the fence lists: no stamp is made, and the full fence gives the verdict. */
class DirectoryBound extends Error {}
/** Above agent-mem's own limits for a placement directory (4 names in a checkpoint, 256 records in a window) and for the memory home. */
const PLACEMENT_DIR_MAX_NAMES = 4096, HOME_MAX_NAMES = 20_000;
/** agent-mem's own limit for a placement activation. */
const ACTIVATION_MAX_BYTES = 262_144;

/** The sorted names in a directory; none when it is absent, a link or no longer a directory, which its own stamp shows. */
function entries(dir: string, limit = PLACEMENT_DIR_MAX_NAMES): string[] {
  try {
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return [];
    const names: string[] = [], reader = opendirSync(dir);
    try {
      for (let entry = reader.readSync(); entry; entry = reader.readSync()) if (names.push(entry.name) > limit) throw new DirectoryBound();
    } finally { reader.closeSync(); }
    return names.sort();
  } catch (error) { if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return []; throw error; }
}

/**
 * The home's intent files, with their staging and adoption names, that agent-mem reads or refuses on. Other names must not count: `ingest-pending`
 * holds an ordinary capture queue. A name agent-mem adds later needs an entry here; the oracle sweep in test/memory-fence-gate-cutover-2573.test.ts covers today's.
 */
const HOME_INTENT = /^(?:\.?placement-remote-adoption-|placement-realm-intent-|sync-placement-writer-renewal\.json|sync-placement-activation\.json|public-prune-view\.intent\.json|purge-intent\.json)/;

/**
 * Every metadata object `assertCurrent()` resolves, in a fixed order: the selector pair and machine identity, the alias log, the public-prune
 * and placement markers with the realm admissions, the checkpoint log and every file of the live placement window (journal records, publications,
 * writer revisions and an unfinished append), then this project's shard descriptor and generation files. A stamped directory covers a child
 * created, removed or renamed inside it. Of a window a checkpoint has frozen only the directory is stamped: the first operation after
 * `FULL_FENCE_MAX_AGE_MS` sees a file rewritten there, if the full fence reads that file. The newest window is the live one wherever the full fence
 * reads the placement history, because agent-mem then refuses while a checkpoint is unfinished. A project included at the activation, with no
 * realm admitted since, still reads with a new window staged but not committed; its full fence reads no window, so none decides its verdict. States in which the fence reads more than these objects are `stampCoversFence()`'s: no pass is reused there.
 * ponytail: a stat tuple per call is the whole change signal. A filesystem with a coarser mtime tick (a few ms on Linux) could
 * hide an in-place rewrite of the same size, or a name added to a directory, in the tick of the last pass until the window ends; agent-mem's own placement-binding memo accepts the same ceiling (agent-mem 0.30.0,
 * `readActivePlacementBinding`). Upgrade to a kernel-sequenced revision if a target filesystem loses nanosecond stamps.
 */
function fenceObjects(home: string, profile: BoundProfile, project: string | undefined, projectKey: string | undefined): string[] {
  const paths = [
    home,
    join(home, "profile.json"), join(home, "shards.json"), join(home, "machine.json"),
    join(home, "public-prune-view.intent.json"), join(home, "profile.lock"),
    join(home, "sync-placement"), join(home, "sync-placement", "active.json"), join(home, "sync-placement-activation.json"),
  ];
  if (projectKey !== undefined) paths.push(aliasLogPath(home));
  if (profile.pruneInputSetHash !== undefined) {
    paths.push(join(home, "public-prune-input-sets"), join(home, "public-prune-input-sets", `${profile.pruneInputSetHash}.json`));
  }
  if (profile.placementHead !== undefined) {
    const epochs = join(home, "sync-placement", "epochs"), epoch = join(epochs, profile.placementHead);
    paths.push(epochs, join(epoch, "epoch.json"), join(epoch, "activation.json"), join(home, "placement-realm-extensions.jsonl"));
    const checkpoints = join(home, "sync-placement-checkpoints"), checkpoint = join(checkpoints, profile.placementHead), windows = join(checkpoint, "windows");
    const dirs = [epoch, ...entries(windows).map(name => join(windows, name))];
    paths.push(checkpoints, checkpoint, ...dirs);
    for (const dir of [checkpoint, dirs.at(-1)!]) paths.push(...entries(dir).map(name => join(dir, name)));
  }
  if (profile.sharded === true && project !== undefined) {
    const projects = join(home, "projects"), descriptor = join(projects, shardKeyHash(project));
    paths.push(projects, descriptor, join(descriptor, "project.json"));
  }
  if (profile.kind === "generation" && profile.sharded !== true) paths.push(join(home, "generations"));
  paths.push(profile.dir);
  for (const name of ["generation.json", "generation-seal.json", "migration-sources.json", "machine.json", "project.json", "prune-translations.jsonl"]) {
    paths.push(join(profile.dir, name));
  }
  for (const name of ["legacy", "legacy-main"]) paths.push(join(profile.dir, name));
  return paths;
}

/**
 * The memory sync policy version. `changeKey` is cheap (fence stat tuples plus the policy inputs) and is taken on every call;
 * `read` resolves the profile and is reached only when that key moved. A key that moved without the policy inputs changing
 * recomputes the same version, so a rewrite that keeps the identity does not abort an in-flight pass.
 */
export function createMemoryPolicyVersion(
  changeKey: () => string,
  read: () => { profile: MemoryProfileReceipt | "unbound"; inputs: readonly unknown[] },
): () => string {
  let last: { key: string; version: string } | undefined;
  return () => {
    const key = changeKey();
    if (last?.key === key) return last.version;
    const { profile, inputs } = read();
    const identity = profile === "unbound" ? "unbound" : [profile.state, profile.profile, profile.generation, profile.selectorRevision];
    const version = createHash("sha256").update(JSON.stringify([identity, ...inputs])).digest("hex");
    last = { key, version };
    return version;
  };
}

/**
 * The project key agent-mem's own CLI binds: memoryProjectKey(cwd) through the person-reviewed alias log of the
 * canonical memory home. The daemon and `ahub memory`/`ahub goal` use it so both open the same shard and rows.
 */
export function memoryProjectFor(cwd: string, opts: Pick<StoreOptions, "home"> = {}): string {
  return resolveAlias(homeFor(opts), memoryProjectKey(cwd));
}

/**
 * #240: the project key for a caller-injected store. Its alias log is the one in its own bound home (`profile.home`),
 * never the ambient memory home's: a different alias log could hide that store's rows or refuse its writes.
 */
export function memoryProjectForStore(store: MemoryStore, cwd: string): string {
  return resolveAlias(canonicalHome(store.profile.home), memoryProjectKey(cwd));
}

function profileLockAbsent(home: string): boolean {
  try { return lstatSync(join(home, "profile.lock"), { throwIfNoEntry: false }) === undefined; }
  catch { return false; }
}

/** Inspect selection without constructing a store, index, or candidate sidecar. */
export function selectedMemoryProfile(opts: StoreOptions = {}): MemoryProfileReceipt {
  assertLoadedAgentMem();
  let home: string | undefined;
  try {
    home = homeFor(opts);
    if (!splitMarked(home)) return receipt(resolveProfile(home), "ready");
    // #536: the sealed user shard names the active generation and selector revision on a split home.
    assertActiveSplit(home);
    return receipt(resolveShardProfile(home, { user: true }), "ready");
  } catch (error) {
    // The CLI prints this refusal directly. Never forward a package error or a local identifier.
    const remedy = memoryCause(error);
    if (remedy) throw new Error(remedy);
    if (home && !profileLockAbsent(home)) throw new Error("memory profile unknown; retry the check when the home is accessible and stable");
    throw new Error("memory profile unavailable; could not verify the selected profile. Inspect the profile selector and any user shard, then rerun ahub memory profile-check.");
  }
}

/**
 * #536: the shard profile a hub bound to `projectRoot` reports on an active split home, without opening a store.
 * Returns undefined on an unsplit home; throws MEMORY_SPLIT_INCOMPLETE on an inactive split, and whatever the
 * shard resolution throws when this project's seal is missing or corrupt.
 */
export function shardProfileForProject(canonicalMemoryHome: string, projectRoot: string): MemoryProfileReceipt | undefined {
  assertLoadedAgentMem();
  if (!splitMarked(canonicalMemoryHome)) return undefined;
  assertActiveSplit(canonicalMemoryHome);
  return receipt(resolveShardProfile(canonicalMemoryHome, { project: resolveAlias(canonicalMemoryHome, memoryProjectKey(projectRoot)) }), "ready");
}

/** #2157: run the same curated floor and purge checks as the store. With no ids the public
 * read stops before enumerating shards or opening an index. Only the numeric release in a
 * format error is public. The path, date and any version suffix are local input. */
export async function curatedReadRefusal(home: string): Promise<string | undefined> {
  try {
    await agentMemExports.readCuratedEntries(home, [], { policy: { screen: async () => false } });
  } catch (error) {
    const failure = error as { code?: unknown; floor?: { minReader?: unknown } } | undefined;
    if (failure?.code === "format_floor") {
      const version = failure.floor?.minReader;
      const minimum = releaseLabel(typeof version === "string" ? version.replace(/[-+].*$/s, "") : undefined);
      if (minimum === "unknown") return "The curated format floor exceeds this reader. Upgrade amem to the minimum version recorded in formats.json or later.";
      return `amem ${AGENT_MEM_VERSION} is below the curated format floor ${minimum}. Upgrade amem to ${minimum} or later.`;
    }
    if (failure?.code === "format_floor_unreadable") return "formats.json is unreadable. Fix or restore the file (it is append-only and written by a person).";
    return memoryCause(error) ?? UNAVAILABLE;
  }
}

/** #2157: check a fresh binding without opening a store (which can create a shard, a lease or an index).
 * A concurrent writer, uncertain project identity or a failed second fence cannot prove a stable refusal. */
export function inspectProjectSelection(home: string, projectRoot: string): MemoryProfileReceipt | { refusal: string } | "unknown" {
  try {
    assertLoadedAgentMem();
    if (!profileLockAbsent(home) || !lstatSync(home).isDirectory()) return "unknown";
    const projectKey = memoryProjectKey(projectRoot, { strictGitErrors: true, repositoryIsolation: true });
    const project = resolveAlias(home, projectKey);
    let binding: MemoryProfileBinding;
    try {
      binding = new MemoryProfileBinding({ project, projectKey }, undefined, home);
      if (binding.profile.sharded) {
        assertProjectActive(home, project);
        resolveShardProfile(home, { user: true });
      } else if (binding.profile.kind === "shared-v1") {
        // An implicit empty profile is not evidence of a previously initialized store.
        const machine = readProfileJSON(join(home, "machine.json")) as { id?: unknown } | undefined;
        if (!machine) return "unknown";
        if (typeof machine.id !== "string" || !/^[a-f0-9]{16}$/.test(machine.id)) return { refusal: UNAVAILABLE };
      }
    } catch (error) {
      if (!profileLockAbsent(home)) return "unknown";
      // Use the same admission decision as a real open, on the current alias-resolved shard.
      return { refusal: memoryCause(profileOpenCause(home, project, error)) ?? UNAVAILABLE };
    }
    binding.assertCurrent();
    return profileLockAbsent(home) ? receipt(binding.profile, "ready") : "unknown";
  } catch { return "unknown"; }
}

/**
 * How long one passing full fence answers for `assertCurrent()` while the fence stamp stays the same (#2573). It bounds what the stamp does
 * not cover: a file rewritten in place inside a placement window a checkpoint has frozen (test/memory-fence-gate-cutover-2573.test.ts).
 */
export const FULL_FENCE_MAX_AGE_MS = 10_000;

export class MemoryProfileBinding {
  readonly home: string;
  readonly profile: BoundProfile;
  readonly explicitProfile: ProfileInput;
  private readonly options: Pick<StoreOptions, "home">;
  private readonly directMemoryDir: string | undefined;
  /** The shard key on a split home; unused on an unsplit one. */
  private readonly project: string | undefined;
  /** The raw key `project` was resolved from; an alias added later must not leave writes on the old key. */
  private readonly projectKey: string | undefined;
  private latchCause?: MemoryLatchCause;

  constructor(opts: ProfileMemoryOptions = {}, private readonly onUnavailable?: UnavailableObserver, directMemoryDir?: string,
    private readonly clock: () => number = () => performance.now()) {
    assertLoadedAgentMem();
    this.options = { home: opts.home };
    this.directMemoryDir = directMemoryDir;
    this.project = opts.project;
    this.projectKey = opts.projectKey;
    this.home = this.resolvedHome();
    this.profile = Object.freeze({ ...currentProfile(this.home, this.project) });
    this.explicitProfile = this.profile.kind === "shared-v1" ? "shared-v1" : Object.freeze({ generation: this.profile.generation! });
  }

  /**
   * The memory dir `assertCurrent()` compares against, by the same resolution: the whole string is the change signal for the
   * home itself, so every input agent-mem's resolution reads shows when it moves - `AMEM_HOME` (canonicalized to its target,
   * which a stamp of the old target cannot see), the machine config's `home` key inside the default home, and the
   * `AGENTHUB_HOME` default with its `memory` child. Cost: one resolution, no profile, shard or alias parse.
   */
  private resolvedHome(): string {
    return this.directMemoryDir === undefined ? homeFor(this.options) : canonicalHome(this.directMemoryDir);
  }

  /**
   * The home's own change signal. An explicit home is a fixed string, so its followed tuple already sees every retarget
   * below it (a link swap changes the containing directory's tuple) and costs one stat. The environment home is not fixed:
   * agent-mem canonicalizes `AMEM_HOME` to its target and reads the default home's config pointer, so there the resolution
   * itself is the signal.
   */
  private homeSignal(): string {
    if (this.directMemoryDir !== undefined) return statStamp(this.directMemoryDir, true);
    if (this.options.home !== undefined) return statStamp(this.options.home, true);
    return this.resolvedHome();
  }

  /** #2573: the stamp and start time of the last full fence that passed. */
  private passed: { stamp: string; at: number } | undefined;

  /**
   * The fence at a memory operation. A split home's full check re-verifies the whole placement journal through agent-mem, synchronously
   * (about 0.2 s on a home in use), and one hub call fences dozens of times. So it runs in full when the stamp moved or the last pass is
   * `FULL_FENCE_MAX_AGE_MS` old; a cutover (selector, shard, generation, alias or placement activation) moves the stamp and is refused at once.
   */
  assertCurrent(): void {
    if (this.latchCause) throw new Error(UNAVAILABLE);
    const passed = this.passed;
    if (passed && this.clock() - passed.at < FULL_FENCE_MAX_AGE_MS && this.stampOrUndefined() === passed.stamp) return;
    this.assertCurrentInFull();
  }

  /** The fence without the gate: the sync pass takes it at its entry and after its transport returns. */
  assertCurrentInFull(): void {
    if (this.latchCause) throw new Error(UNAVAILABLE);
    // Stamp and time are taken before the check, so a change during it is seen by the next fence.
    const stamp = this.stampOrUndefined(), at = this.clock();
    this.resolveCurrent();
    // Asked only of metadata the check has accepted. A state that began or ended meanwhile has moved the stamp.
    this.passed = stamp !== undefined && this.stampCoversFence() ? { stamp, at } : undefined;
  }

  private resolveCurrent(): void {
    let cause: MemoryLatchCause;
    try {
      const currentHome = this.resolvedHome();
      if (currentHome !== this.home) cause = "home-changed";
      else if (!sameProfile(currentProfile(currentHome, this.project), this.profile)) cause = "profile-changed";
      else if (this.projectKey !== undefined) {
        const resolved = resolveAlias(currentHome, this.projectKey);
        if (resolved === this.project) return;
        // ponytail: agent-mem returns the raw key on read failure. A concurrent replacement before this
        // diagnostic read can change only the label. Use a single resolution with read status when exported.
        if (resolved === this.projectKey) readFileSync(aliasLogPath(currentHome));
        cause = "alias-changed";
      } else return;
    } catch {
      cause = "metadata-read";
    }
    this.invalidate(cause);
    throw new Error(UNAVAILABLE);
  }

  /** Entry fence only; migration requires quiescing and closing all consumers first. */
  run<T>(work: () => T): T {
    this.assertCurrentInFull();
    return work();
  }

  private invalidate(cause: MemoryLatchCause): void {
    if (this.latchCause) return;
    this.latchCause = cause;
    try { this.onUnavailable?.(UNAVAILABLE, cause); } catch { /* Observer failures cannot undo the latch. */ }
  }

  /**
   * The cheap change signal for `assertCurrent()`: `homeSignal()` plus the stat tuple of every metadata object it resolves,
   * or `unavailable` once the fence latched. It never parses a profile, shard or alias file, so a caller may poll it per
   * fence check.
   * A stat can still throw where `assertCurrent()` would have latched (ENOTDIR once a metadata directory became a file,
   * EACCES on a directory that lost read permission), and callers poll this unguarded on a peer's turn: every stat error
   * latches the binding unavailable and returns `unavailable`, the same fail-closed result the fence gives.
   * A directory over its listing bound is not a verdict: each read then gives a new value, so the caller runs the full check.
   */
  fenceStamp(): string {
    if (this.latchCause) return "unavailable";
    try { return this.readStamp(); } catch (error) {
      if (error instanceof DirectoryBound) return `unstamped:${++this.unstamped}`;
      this.invalidate("metadata-stat");
      return "unavailable";
    }
  }

  private unstamped = 0;

  private readStamp(): string {
    const anchor = this.homeSignal();
    return [anchor, ...fenceObjects(this.home, this.profile, this.project, this.projectKey).map(path => statStamp(path))].join("|");
  }

  /**
   * Whether the stamp covers what the full fence reads in the home's present state. In these states the fence reads files the stamp does not
   * name, so a pass is never reused: a published intent of a realm admission or writer renewal, an alias log behind a link, and a public-prune
   * view advanced past the activation's (the fence then also reads the activation's view and the input chains of the changed realms).
   * Each state starts with a change the stamp sees, so asking once per full fence is enough.
   * ponytail: a home whose prune view advanced pays the full fence on every operation, as before #2573. Upgrade to agent-mem's
   * `profileRevision` (agent-mem#1220), which names its own read set, once a release exports it.
   */
  private stampCoversFence(): boolean {
    try {
      const home = this.home, { placementHead, pruneInputSetHash } = this.profile;
      if (entries(home, HOME_MAX_NAMES).some(name => HOME_INTENT.test(name))) return false;
      if (this.projectKey !== undefined && lstatSync(aliasLogPath(home), { throwIfNoEntry: false })?.isSymbolicLink()) return false;
      if (placementHead === undefined || pruneInputSetHash === undefined) return true;
      const activation = readProfileJSON(join(home, "sync-placement", "epochs", placementHead, "activation.json"), ACTIVATION_MAX_BYTES);
      return (activation as { targetProfile?: { pruneInputSetHash?: unknown } } | null)?.targetProfile?.pruneInputSetHash === pruneInputSetHash;
    } catch { return false; }
  }

  /** A stamp that cannot be read never matches a pass: the full fence then gives the verdict and its cause. */
  private stampOrUndefined(): string | undefined {
    try { return this.readStamp(); } catch { return undefined; }
  }

  /** #1747: the fence stamp of the last status read whose full check passed. */
  private verifiedStamp: string | undefined;

  status(store?: MemoryStore, opts: { skippedRows?: boolean } = {}): MemoryProfileReceipt {
    // #1747: status is read on every status answer, and the full fence re-resolves the profile through agent-mem (every shard placement through
    // canonicalJSON). Run it only when the cheap stamp moved since the last passing check. The stamp is taken first, so a change during the check
    // is seen by the next read.
    // ponytail: a change the stamp does not cover (a file rewritten in a frozen placement window, see fenceObjects) shows in status only after the
    // next full fence latches the binding; stamp those files too if status alone must report it.
    const stamp = this.fenceStamp();
    if (stamp === "unavailable" || stamp !== this.verifiedStamp) {
      try { this.assertCurrent(); this.verifiedStamp = stamp; } catch { /* Report the latched state without exposing metadata errors. */ }
    }
    let skippedRows = 0;
    if (opts.skippedRows !== false && !this.latchCause && store) {
      try { skippedRows = store.bridgeStatus()?.skippedRows ?? 0; } catch { this.invalidate("store-status"); }
    }
    return this.latchCause
      ? { ...receipt(this.profile, "unavailable", skippedRows), latchCause: this.latchCause }
      : receipt(this.profile, "ready", skippedRows);
  }

  candidateOptions(opts: { home?: string; now?: () => number } = {}): { home?: string; now?: () => number } {
    this.assertCurrent();
    const inheritedHome = this.directMemoryDir === undefined ? this.options.home
      : homeFor({}) === this.home ? undefined : dirname(this.home);
    const options = { ...opts, home: opts.home ?? inheritedHome };
    if (homeFor(options) !== this.home) throw new Error(UNAVAILABLE);
    return options;
  }
}

export function openProfileMemory(opts: ProfileMemoryOptions = {}, onUnavailable?: UnavailableObserver): {
  store: MemoryStore; binding: MemoryProfileBinding;
} {
  const { project, ...storeOptions } = opts;
  const home = homeFor(opts);
  let raw: MemoryStore, binding: MemoryProfileBinding;
  if (splitMarked(home)) {
    // agent-mem#15 T2: a plain MemoryStore refuses a split home. The shard store opens this project's shard (created on
    // first use) with the user shard as its overlay; the binding is resolved after it, since a new shard has no seal yet.
    assertActiveSplit(home);
    if (!project) throw new Error(UNAVAILABLE);
    // The canonical memory directory the binding resolves: a lexical home (a symlinked AGENTHUB_HOME or memory dir)
    // would give the shard a different profile.home and dir than the binding compares against.
    try { raw = openShardStore({ ...storeOptions, home: undefined, memoryDir: home, project }); }
    // #2155: name the admission step instead of generic restart advice; every other failure keeps its own error.
    catch (error) { const cause = profileOpenCause(home, project, error); if (cause !== error) throw cause; throw error; }
    try { binding = new MemoryProfileBinding(opts, onUnavailable); }
    catch (error) { raw.close(); throw error; }
  } else {
    binding = new MemoryProfileBinding(opts, onUnavailable);
    binding.assertCurrent();
    raw = new MemoryStore({ ...storeOptions, profile: binding.explicitProfile });
  }
  try {
    binding.assertCurrent();
    if (!sameProfile(raw.profile, binding.profile)) throw new Error(UNAVAILABLE);
    // ponytail: entry checks exclude an in-flight cutover; quiesce and close
    // consumers before migration. Upgrade to a public core pre-write hook if
    // atomic cutover across an in-flight operation becomes required.
    return { store: raw, binding };
  } catch (error) {
    raw.close();
    throw error;
  }
}

/**
 * Bind a caller-owned store only when it exactly matches the current person selection. `projectKey` is the raw key
 * the caller resolves its project from (#240): a sharded store whose home now aliases that key to another project is
 * refused, and a later remap latches the binding unavailable, so a command never runs as B through A's shard.
 */
export function bindProfileMemory(store: MemoryStore, onUnavailable?: UnavailableObserver, projectKey?: string): {
  store: MemoryStore; binding: MemoryProfileBinding;
} {
  const sharded = store.profile.shardKey !== undefined;
  const binding = new MemoryProfileBinding({ project: store.profile.shardKey, ...(sharded && projectKey !== undefined ? { projectKey } : {}) }, onUnavailable, store.profile.home);
  binding.assertCurrent();
  if (!sameProfile(store.profile, binding.profile)) throw new Error(UNAVAILABLE);
  return { store, binding };
}

export function openProfileCandidates(binding: MemoryProfileBinding, opts: { home?: string; now?: () => number } = {}): CandidateStore {
  const options = binding.candidateOptions(opts);
  const raw = new CandidateStore(options);
  try {
    binding.assertCurrent();
    if (canonicalHome(raw.dir) !== binding.home) throw new Error(UNAVAILABLE);
    return raw;
  } catch (error) {
    raw.close();
    throw error;
  }
}
