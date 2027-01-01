import type { BriefFile } from "./review-brief.ts";
import { sanitize } from "./envelope.ts";
import { GIT_SAFE_OPTIONS, parseSpecsConfig, SpecsEngine, type SpecsConfig, type SpecsCheckReport, type SpecsCoverReport, type SpecsFreshnessState } from "./specs.ts";
import { telemetryId } from "./specs-telemetry.ts";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { hubGitSync } from "./git.ts";
import { realPath } from "./project.ts";

export interface SpecAck { id: string; reason: string }
export interface SpecRef { id: string; path: string; title: string; reason?: string }
export interface SpecTaskReport {
  head: string;
  complete: boolean;
  errors: number;
  unchanged: SpecRef[];
  changed: SpecRef[];
  truncated?: boolean;
  reason?: string;
}
/** #2674: the checkout just before a covering notice was answered. `at` is early by EXPOSURE_MARGIN_MS, so an edit made just before the notice also counts as a change. */
export interface SpecExposure { root: string; at: number; head: string; index: string; untracked: string }
export interface SpecsStatus { specCount: number; documents: number; errors: number; stale: number; truncated: boolean }

// File times come from a coarser clock than Date.now(), and some file systems keep whole seconds.
const EXPOSURE_MARGIN_MS = 2_000;
const UNAVAILABLE = new Set(["discovery-unavailable", "snapshot-unavailable", "coverage-unavailable"]);

/** Host-bound repository inspection only. Tasks owns caller/privacy projection and every board write. */
export class SpecTaskInspector {
  private readonly engines = new Map<string, SpecsEngine>();
  private readonly root: string;
  constructor(root: string, private readonly config: () => SpecsConfig) { this.root = realPath(root); }

  /** A positive absence only; unsafe or incomplete reads must not claim the block is missing. */
  missingBlock(): boolean | undefined {
    const file = join(this.root, "AGENTS.md");
    let fd: number | undefined;
    try {
      const before = lstatSync(file);
      if (!before.isFile() || before.isSymbolicLink() || before.size > 256 * 1024) return undefined;
      fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      const opened = fstatSync(fd);
      if (opened.dev !== before.dev || opened.ino !== before.ino) return undefined;
      const bytes = Buffer.alloc(before.size + 1);
      let count = 0;
      while (count < bytes.length) { const got = readSync(fd, bytes, count, bytes.length - count, count); if (!got) break; count += got; }
      const text = bytes.subarray(0, count).toString("utf8"), after = lstatSync(file);
      if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size || after.mtimeMs !== before.mtimeMs) return undefined;
      const begin = text.indexOf("<!-- AGENT_HUB_SPECS:BEGIN"), end = text.indexOf("<!-- AGENT_HUB_SPECS:END");
      return begin < 0 || end < begin;
    } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? true : undefined; }
    finally { if (fd !== undefined) try { closeSync(fd); } catch { /* The optional hint must not break status. */ } }
  }

  private engine(commit?: string): SpecsEngine {
    const config = parseSpecsConfig(this.config());
    const key = JSON.stringify([config.roots, config.stamps_file, commit ?? "live"]);
    const cached = this.engines.get(key);
    if (cached) { this.engines.delete(key); this.engines.set(key, cached); return cached; }
    const engine = new SpecsEngine(this.root, config, commit === undefined ? {} : { commit });
    this.engines.set(key, engine);
    // One live view and a small number of immutable submitted-head views, never an unbounded PR cache.
    if (this.engines.size > 4) this.engines.delete(this.engines.keys().next().value!);
    return engine;
  }

  /**
   * #2113: a cheap key for what a live check reads that changes without a hub action: HEAD, the index file and the specs config. One git call, against about a
   * thousand for a check on this repository. Undefined when unreadable, so the caller falls back to its time window.
   * ponytail: an unstaged edit in the daemon's own checkout keeps the key; the roadmap's hour backstop bounds that, and an off-loop check is the upgrade path.
   */
  stateKey(): string | undefined {
    const git = this.gitState();
    try { return git && JSON.stringify([this.config(), git.head, git.index]); } catch { return undefined; }
  }

  /** HEAD and the identity of the index file, in one git call. */
  private gitState(): Pick<SpecExposure, "head" | "index"> | undefined {
    try {
      const result = hubGitSync(["-C", this.root, ...GIT_SAFE_OPTIONS, "rev-parse", "HEAD", "--git-path", "index"], { encoding: "utf8", timeout: 2000 });
      const [head, index] = result.status === 0 ? String(result.stdout).trim().split("\n") : [];
      if (!head || !index) return undefined;
      const info = statSync(resolve(this.root, index));
      return { head, index: [info.dev, info.ino, info.size, info.mtimeMs].join() };
    } catch { return undefined; }
  }

  /** With the file times, everything a spec's state is computed from. */
  private checkoutState(seen?: readonly string[]): Omit<SpecExposure, "root" | "at"> | undefined {
    const git = this.gitState(), untracked = git && this.engine().untrackedKey(seen);
    return git && untracked ? { ...git, untracked } : undefined;
  }

  /** `exposure` is for the caller that measures (#2674), to be read before the notice is answered. Its `at` precedes the coverage, so a later edit counts. */
  notice(paths: readonly string[]): SpecsCoverReport & { exposure?: () => SpecExposure | undefined } | undefined {
    const config = this.config();
    if (!config.enabled || config.review === "off" || !paths.length) return undefined;
    const at = Date.now() - EXPOSURE_MARGIN_MS, report = this.engine().covers(paths);
    return report.specs.length ? { ...report, exposure: () => { const checkout = this.checkoutState(); return checkout && { root: this.root, at, ...checkout }; } } : undefined;
  }

  /**
   * #2674: one state per recorded id as the exposure had it. Null: no single row for the id, or its inputs may have changed since.
   * ponytail: a tracked change, index or HEAD that came and went while this ran can go unseen (limit stated in #2674). A snapshot of the inputs is the upgrade path.
   */
  freshnessAt(exposure: SpecExposure, ids: readonly string[]): (SpecsFreshnessState | null)[] {
    const measured = this.engine().measured();
    if (!measured) return ids.map(() => null);
    const rows = measured.rows.flatMap(row => row.id === undefined ? [] : [{ ...row, id: telemetryId(sanitize(row.id)) }]);
    const found = ids.map(id => { const own = rows.filter(row => row.id === id); return own.length === 1 ? own[0]! : null; });
    // Compared after the measurement, so a change while it ran is seen as well.
    const untouched = this.engine().untouchedSince(new Set(found.flatMap(row => row ? [row.path] : [])), exposure.at);
    const checkout = this.checkoutState(measured.untracked);
    if (!checkout || checkout.head !== exposure.head || checkout.index !== exposure.index || checkout.untracked !== exposure.untracked) return ids.map(() => null);
    return found.map(row => row && untouched.has(row.path) ? row.state : null);
  }

  read(action: "check", paths: readonly string[]): SpecsCheckReport;
  read(action: "covers", paths: readonly string[]): SpecsCoverReport;
  read(action: "check" | "covers", paths: readonly string[]): SpecsCheckReport | SpecsCoverReport;
  read(action: "check" | "covers", paths: readonly string[]): SpecsCheckReport | SpecsCoverReport {
    return action === "check" ? this.engine().check() : this.engine().covers(paths);
  }

  /** R3 (#1481): spec ids, titles and status for the roadmap's unplaced list. Specs off is no list, never an empty one. */
  list(): { specs: { id: string; title: string; status: string | null }[]; errors: number; truncated: boolean } | undefined {
    if (!this.config().enabled) return undefined;
    const report = this.engine().list();
    return { specs: report.specs.map(spec => ({ id: spec.id, title: spec.title, status: spec.status })), errors: report.errors, truncated: report.truncated };
  }

  status(): SpecsStatus | undefined {
    const config = this.config();
    if (!config.enabled) return undefined;
    const report = this.engine().check();
    if (!report.specCount && !report.freshness.length && !(config.stamps_file && report.errors)) return undefined;
    return { specCount: report.specCount, documents: report.freshness.length, errors: report.errors, stale: report.stale, truncated: report.truncated };
  }

  inspect(head: string, changedFiles: readonly BriefFile[] | undefined, options: { complete: boolean; acks?: readonly SpecAck[] }): SpecTaskReport | undefined {
    const config = this.config();
    if (!config.enabled || config.review === "off") return undefined;
    // Commitless and explicitly empty changes carry no coverage obligation.
    if (!/^[0-9a-f]{40}$/.test(head) || changedFiles?.length === 0 && options.complete) return undefined;
    let engine: SpecsEngine, check: SpecsCheckReport;
    try { engine = this.engine(head); check = engine.check(); }
    catch { return { head, complete: false, errors: 0, unchanged: [], changed: [], reason: "submitted spec tree is unavailable" }; }
    if (!check.specCount && !check.freshness.length && !config.stamps_file && !check.truncated && !check.errors) return undefined;
    const coverage = engine.list();
    const unavailable = coverage.items.some(item => UNAVAILABLE.has(item.code));
    if (!options.complete || !changedFiles || coverage.truncated || unavailable) return { head, complete: false, errors: check.errors, unchanged: [], changed: [], truncated: coverage.truncated, reason: "spec coverage or submitted changed-file evidence is incomplete" };
    const changedPaths = new Set(changedFiles.flatMap(file => [file.path, ...(file.oldPath ? [file.oldPath] : [])]));
    const covers = engine.covers([...changedPaths]);
    if (covers.items.some(item => UNAVAILABLE.has(item.code) || item.code === "invalid-cover-path")) return { head, complete: false, errors: check.errors, unchanged: [], changed: [], reason: "changed-file path coverage is unavailable" };
    const acks = new Map((options.acks ?? []).map(ack => [ack.id, ack.reason]));
    const changed: SpecRef[] = [], unchanged: SpecRef[] = [];
    for (const spec of covers.specs) {
      const row: SpecRef = { ...spec, ...(acks.has(spec.id) ? { reason: acks.get(spec.id)! } : {}) };
      (changedPaths.has(spec.path) ? changed : unchanged).push(row);
    }
    const touchedSpec = coverage.specs.some(spec => changedPaths.has(spec.path));
    if (!changed.length && !unchanged.length && !touchedSpec && !covers.truncated) return undefined;
    return { head, complete: !covers.truncated, errors: check.errors, changed, unchanged, truncated: covers.truncated };
  }
}
