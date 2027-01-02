import { lstatSync, readlinkSync } from "node:fs";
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
  /** The alean version that answered. The cache identity carries the Suite alean link target and stamp, so a value is only reused while that link is unchanged. */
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

// The Suite launcher picks the binary through <suite>/pkgs/alean/current, so a move of that link changes what runs behind unchanged launcher bytes. An unreadable link throws, which callers read as unknown.
function suiteLink(target: string): string[] {
  if (basename(target) !== ".asuite-launcher" || basename(dirname(target)) !== "bin") return [];
  const link = join(dirname(dirname(target)), "pkgs", "alean", "current");
  return [link, readlinkSync(link), statStamp(link)];
}

// Preserve the dispatch basename for Suite. An external PATH directory can itself alias the checkout.
function executableStamp(root: string, bin: string, target: string): string {
  const invocation = join(realPath(dirname(bin)), basename(bin));
  if ([bin, invocation, target].some(file => within(root, file))) throw Error();
  return JSON.stringify([bin, invocation, statStamp(bin), target, statStamp(target), root, ...suiteLink(target)]);
}

export function prepareLeanPrContext(repo: string, root: string, base: string, head: string, reviewable: readonly string[], env: NodeJS.ProcessEnv, primitives: LeanPrimitives): LeanPrContextInvocation {
  if (!SHA.test(base) || !SHA.test(head) || !reviewable.length || reviewable.some(path => !primitives.pathName(path))) throw Error();
  const canonicalRepo = realPath(repo), canonicalRoot = realPath(root);
  if (canonicalRepo !== canonicalRoot) throw Error();
  const { bin, target, stamp } = prepareLeanLauncher(canonicalRoot, env);
  const paths = [...new Set(reviewable)].sort();
  // The two caches keep a fixed-size key even for packets with hundreds of long paths.
  const identity = sha256Hex(JSON.stringify(["alean pr-context", "changed-lines", canonicalRoot, base, head, paths, stamp]));
  return { root: canonicalRoot, bin, target, args: ["facts", "pr-context", base, "--rev", head, "--root", canonicalRoot, "--changed-lines"], identity, reviewable: new Set(paths), stamp };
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
  if (!skipped || SKIPPED.some(key => !Object.hasOwn(skipped, key) || !count(skipped[key]))) throw Error();
  // alean 0.10.0 and later omit nesting when no file exceeded the depth limit.
  const nested = Object.hasOwn(skipped, "nesting");
  if (Object.keys(skipped).length !== SKIPPED.length + (nested ? 1 : 0)) throw Error();
  if (nested && (!count(skipped.nesting) || skipped.nesting === 0)) throw Error();
  return nested || SKIPPED.some(key => skipped[key] !== 0);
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
