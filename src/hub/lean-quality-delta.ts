import { lstatSync } from "node:fs";
import { join } from "node:path";
import { isRecord, sha256Hex } from "../primitives.ts";
import type { LeanPrimitives } from "./lean-code-facts.ts";

/** The two public views take counts only. The engine hash binds the producer cache, never a gate. */
export interface LeanDelta {
  files: number;
  added: number;
  removed: number;
  unread: number;
  quality: { state: "unknown" } | { state: "known"; engine: string; regressions: number; gating: number; minor: number };
}

/** alean owns the content hash. Invalidate our projection on replacement or change, without opening a project file. */
export function deltaRangeKey(provider: string, root: string, policy: number): string {
  const acks = lstatSync(join(root, ".ripwire_quality_acks"), { throwIfNoEntry: false });
  if (acks && !acks.isFile()) throw Error();
  return sha256Hex(JSON.stringify(["lean.delta.quality/v1", provider, policy,
    acks ? [acks.dev, acks.ino, acks.size, acks.mtimeMs, acks.ctimeMs] : "absent"]));
}

/** Every listed key is required. Any other key is ignored at every level (#2660): the provider may add fields, and nothing from one is read, kept or shown. */
function fields(value: unknown, keys: string): Record<string, unknown> {
  if (!isRecord(value) || !keys.split(" ").every(key => Object.hasOwn(value, key))) throw Error();
  return value;
}
function count(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw Error();
  return value;
}
const blobReasons = ["missing", "symlink", "submodule", "too-large", "binary"];
const manifestReasons = [...blobReasons, "unsupported-manifest", "not-utf-8", "parse-error"];
const MARKER_BYTES = 400;
const qualityFailure = /^(?:not-computed|engine-missing|acks-unreadable: .+|engine-failed: (?:exit [0-9]+|signal|not started)|engine-timeout|engine-output-too-large|engine-output-unexpected|engine-partial: [a-zA-Z0-9-]{1,32})$/;

/** Validate the entire lean.delta/v1 envelope before retaining even a count. */
export function decodeLeanDelta(raw: string, exit: number, compute: boolean, root: string, base: string, head: string,
  limits: LeanPrimitives, allowed: (text: string) => boolean): LeanDelta {
  if (Buffer.byteLength(raw) > limits.maxOutput || !/^[a-f0-9]{40}$/.test(base) || !/^[a-f0-9]{40}$/.test(head)) throw Error();
  const value = fields(JSON.parse(raw), "v kind status root base head files dependencies markers totals quality");
  if (value.v !== 1 || value.kind !== "lean.delta" || value.status !== "known" || value.root !== root || value.base !== base || value.head !== head) throw Error();
  const rows = (list: unknown): unknown[] => {
    if (!Array.isArray(list) || list.length > limits.maxSymbols) throw Error();
    return list;
  };
  const path = (item: unknown) => {
    if (!limits.pathName(item) || !allowed(item)) throw Error();
    return item;
  };
  const paths = new Set<string>(), changed = new Set<string>();
  let added = 0, removed = 0, created = 0;
  for (const item of rows(value.files)) {
    const renamed = isRecord(item) && item.change === "renamed";
    const file = fields(item, renamed ? "path old_path change added removed" : "path change added removed");
    const name = path(file.path);
    if (changed.has(name) || typeof file.change !== "string" || !["added", "modified", "deleted", "renamed", "type"].includes(file.change)) throw Error();
    changed.add(name);
    paths.add(name);
    if (renamed) paths.add(path(file.old_path));
    if (file.change === "added") created++;
    if (file.added !== null || file.removed !== null) {
      added += count(file.added);
      removed += count(file.removed);
    }
  }
  const totals = fields(value.totals, "files added removed new_files");
  if (totals.files !== changed.size || totals.new_files !== created || count(totals.added) !== added || count(totals.removed) !== removed) throw Error();
  const dependencies = fields(value.dependencies, "added removed unread"), markers = fields(value.markers, "word added removed unread");
  if (markers.word !== "ponytail") throw Error();
  for (const side of ["added", "removed"]) {
    for (const item of rows(dependencies[side])) {
      const entry = fields(item, "manifest name");
      if (!paths.has(path(entry.manifest)) || !limits.text(entry.name)) throw Error();
    }
    for (const item of rows(markers[side])) {
      const entry = fields(item, "path line text");
      if (!paths.has(path(entry.path)) || !count(entry.line) || !limits.text(entry.text, MARKER_BYTES)) throw Error();
    }
  }
  let unread = 0;
  for (const [list, reasons] of [[dependencies.unread, manifestReasons], [markers.unread, blobReasons]] as const) {
    for (const item of rows(list)) {
      const entry = fields(item, "path reason");
      if (!paths.has(path(entry.path)) || typeof entry.reason !== "string" || !reasons.includes(entry.reason)) throw Error();
      unread++;
    }
  }
  const basic = { files: changed.size, added, removed, unread };
  if (isRecord(value.quality) && value.quality.status === "unknown") {
    const q = fields(value.quality, "status reason");
    if (exit !== (compute ? 3 : 0) || !limits.text(q.reason) || !qualityFailure.test(q.reason)) throw Error();
    return { ...basic, quality: { state: "unknown" } };
  }
  const q = fields(value.quality, "status cached engine regressions gating minor rows");
  if (exit !== 0 || q.status !== "known" || typeof q.cached !== "boolean" || !compute && !q.cached
    || typeof q.engine !== "string" || !/^[a-f0-9]{64}$/.test(q.engine)) throw Error();
  const regressions = rows(q.rows), gating = count(q.gating);
  let minor = 0;
  for (const row of regressions) {
    const r = fields(row, "kind symbol path line was now severity origin");
    if (!limits.text(r.kind) || !limits.text(r.symbol) || r.was !== null && !limits.text(r.was) || r.now !== null && !limits.text(r.now)
      || typeof r.origin !== "string" || !["preexisting-worse", "new-symbol", "moved"].includes(r.origin)
      || r.severity !== "major" && r.severity !== "minor" || (r.path === null ? r.line !== null : !path(r.path) || !count(r.line))) throw Error();
    if (r.severity === "minor") minor++;
  }
  if (regressions.length !== q.regressions || gating > regressions.length || minor !== q.minor) throw Error();
  return { ...basic, quality: { state: "known", engine: q.engine, regressions: regressions.length, gating, minor } };
}

export function renderLeanDelta(value?: LeanDelta): string {
  if (!value) return "alean delta unknown, quality unknown";
  const quality = value.quality;
  const report = quality.state === "known" ? `${quality.regressions} regression${quality.regressions === 1 ? "" : "s"} (${quality.gating} gating, ${quality.minor} minor)` : "unknown";
  const unread = value.unread ? `, ${value.unread} unread comparison${value.unread === 1 ? "" : "s"}` : "";
  return `alean delta ${value.files} file${value.files === 1 ? "" : "s"}, +${value.added} -${value.removed}${unread}, quality ${report} (advisory)`;
}
