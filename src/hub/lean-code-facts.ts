import { lstatSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { realPath } from "./project.ts";
import { asRecord as object, sha256Hex } from "../primitives.ts";
import type { CodeSymbol } from "./code-facts.ts";

const SHA = /^[a-f0-9]{40}$/;
const SKIPPED = ["unsupported_language", "unsupported_kind", "size", "encoding", "python_indentation"] as const;

export interface LeanPrimitives {
  maxOutput: number;
  maxSymbols: number;
  text: (value: unknown, cap?: number) => value is string;
  pathName: (value: unknown) => value is string;
}

export interface LeanLauncher {
  root: string;
  bin: string;
  target: string;
  stamp: string;
  /** The alean version selected when this was prepared. A suite can change it behind a launcher and symlink that stay byte for byte the same. */
  version?: string;
  current?: () => boolean;
}

interface LeanPrContextInvocation extends LeanLauncher {
  args: string[];
  identity: string;
  reviewable: Set<string>;
}

export interface LeanPrContextValue {
  items: CodeSymbol[];
  complete: boolean;
  /** The alean version that answered. The cache identity carries the selected version, so a value is only reused for the version that made it. */
  version: string;
}

const within = (root: string, file: string) => {
  const rel = relative(root, file);
  return rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel);
};
const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const statStamp = (path: string) => {
  const stat = lstatSync(path);
  if (!stat.isFile() && !stat.isSymbolicLink()) throw Error();
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
};

// Preserve the dispatch basename for Suite. An external PATH directory can itself alias the checkout.
function executableStamp(root: string, bin: string, target: string): string {
  const invocation = join(realPath(dirname(bin)), basename(bin));
  if ([bin, invocation, target].some(file => within(root, file))) throw Error();
  return JSON.stringify([bin, invocation, statStamp(bin), target, statStamp(target), root]);
}

export function prepareLeanPrContext(repo: string, root: string, base: string, head: string, reviewable: readonly string[], env: NodeJS.ProcessEnv, primitives: LeanPrimitives, selected: ReadonlyMap<string, string> = new Map()): LeanPrContextInvocation {
  if (!SHA.test(base) || !SHA.test(head) || !reviewable.length || reviewable.some(path => !primitives.pathName(path))) throw Error();
  const canonicalRepo = realPath(repo), canonicalRoot = realPath(root);
  if (canonicalRepo !== canonicalRoot) throw Error();
  const { bin, target, stamp } = prepareLeanLauncher(canonicalRoot, env);
  const paths = [...new Set(reviewable)].sort();
  // The two caches keep a fixed-size key even for packets with hundreds of long paths.
  const version = selected.get(stamp);
  // An unprobed or failed selection has its own identity, so no earlier answer is reused for it.
  const identity = sha256Hex(JSON.stringify(["alean pr-context", "changed-lines", canonicalRoot, base, head, paths, stamp, version ?? null]));
  return { root: canonicalRoot, bin, target, args: ["facts", "pr-context", base, "--rev", head, "--root", canonicalRoot, "--changed-lines"], identity, reviewable: new Set(paths), stamp, ...(version ? { version } : {}) };
}

export function prepareLeanLauncher(root: string, env: NodeJS.ProcessEnv): LeanLauncher {
  const bin = Bun.which("alean", { PATH: env.PATH });
  if (!bin || !isAbsolute(bin)) throw Error();
  const target = realPath(bin);
  return { root, bin, target, stamp: executableStamp(root, bin, target) };
}

export function leanPrContextCurrent(input: LeanLauncher): boolean {
  try {
    return (!input.current || input.current()) && realPath(input.root) === input.root && realPath(input.bin) === input.target
      && executableStamp(input.root, input.bin, input.target) === input.stamp;
  } catch { return false; }
}

export function screenLeanSymbols(value: LeanPrContextValue, allowed?: (text: string) => boolean): LeanPrContextValue {
  if (!allowed) return value;
  const items = value.items.filter(s => [s.name, s.kind, s.path, `symbol:${s.name}@${s.path}`].every(allowed));
  return { items, complete: value.complete && items.length === value.items.length, version: value.version };
}

export function leanSkipped(value: unknown): boolean {
  const skipped = object(value);
  if (!skipped || Object.keys(skipped).length !== SKIPPED.length || SKIPPED.some(key => !count(skipped[key]))) throw Error();
  return SKIPPED.some(key => skipped[key] !== 0);
}

export function decodeLeanPrContext(raw: string, input: LeanPrContextInvocation, base: string, head: string, primitives: LeanPrimitives, version: string): LeanPrContextValue {
  if (Buffer.byteLength(raw) > primitives.maxOutput) throw Error();
  const value = object(JSON.parse(raw)), query = object(value?.query), skipped = object(value?.skipped);
  if (!value || !query || !skipped || value.v !== 1 || value.kind !== "lean.facts" || value.status !== "known"
    || Object.keys(value).some(key => !["v", "kind", "query", "status", "root", "head", "engine", "symbols", "floor", "base", "skipped"].includes(key))
    || Object.keys(query).length !== 3 || query.verb !== "pr-context" || query.arg !== base || query.scope !== "changed-lines"
    || value.root !== input.root || realPath(value.root) !== input.root || value.head !== head || value.base !== base || value.engine !== "native " + version || value.floor !== true
    || !Array.isArray(value.symbols) || value.symbols.length > primitives.maxSymbols) throw Error();
  const items = value.symbols.map(rawSymbol => {
    const symbol = object(rawSymbol);
    if (!symbol || Object.keys(symbol).some(key => !["name", "kind", "path", "line", "end_line", "ambiguous"].includes(key))
      || !primitives.text(symbol.name) || !primitives.text(symbol.kind) || !/^[a-z_]+$/.test(symbol.kind) || !primitives.pathName(symbol.path) || !input.reviewable.has(symbol.path)
      || !count(symbol.line) || symbol.line < 1 || !count(symbol.end_line) || symbol.end_line < symbol.line || typeof symbol.ambiguous !== "boolean") throw Error();
    return { name: symbol.name, kind: symbol.kind, path: symbol.path, line: symbol.line, endLine: symbol.end_line, ambiguous: symbol.ambiguous, change: "unknown" as const };
  });
  return { items, complete: !leanSkipped(skipped), version };
}
