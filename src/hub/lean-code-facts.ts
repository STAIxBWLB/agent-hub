import { lstatSync } from "node:fs";
import { isAbsolute, relative } from "node:path";
import { realPath } from "./project.ts";
import type { CodeSymbol } from "./code-facts.ts";

const SHA = /^[a-f0-9]{40}$/;
const SKIPPED = ["unsupported_language", "unsupported_kind", "size", "encoding", "python_indentation"] as const;

interface LeanPrimitives {
  maxOutput: number;
  maxSymbols: number;
  text: (value: unknown, cap?: number) => value is string;
  pathName: (value: unknown) => value is string;
}

export interface LeanPrContextInvocation {
  root: string;
  bin: string;
  target: string;
  args: string[];
  identity: string;
  reviewable: Set<string>;
  stamp: string;
}

export interface LeanPrContextValue {
  items: CodeSymbol[];
  complete: boolean;
}

const within = (root: string, file: string) => {
  const rel = relative(root, file);
  return rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel);
};
const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const object = (value: unknown): Record<string, unknown> | undefined => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const statStamp = (path: string) => {
  const stat = lstatSync(path);
  if (!stat.isFile() && !stat.isSymbolicLink()) throw Error();
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs].join(":");
};

export function prepareLeanPrContext(repo: string, root: string, base: string, head: string, reviewable: readonly string[], env: NodeJS.ProcessEnv, primitives: LeanPrimitives): LeanPrContextInvocation {
  if (!SHA.test(base) || !SHA.test(head) || !reviewable.length || reviewable.some(path => !primitives.pathName(path))) throw Error();
  const canonicalRepo = realPath(repo), canonicalRoot = realPath(root);
  if (canonicalRepo !== canonicalRoot) throw Error();
  const bin = Bun.which("alean", { PATH: env.PATH });
  if (!bin || !isAbsolute(bin)) throw Error();
  const target = realPath(bin);
  if (within(canonicalRoot, bin) || within(canonicalRoot, target)) throw Error();
  const binStamp = statStamp(bin), targetStamp = statStamp(target);
  const paths = [...new Set(reviewable)].sort();
  const stamp = JSON.stringify([bin, binStamp, target, targetStamp, canonicalRoot]);
  const identity = JSON.stringify(["alean 0.5.0", "pr-context", "changed-lines", canonicalRoot, base, head, paths, stamp]);
  return { root: canonicalRoot, bin, target, args: ["facts", "pr-context", base, "--rev", head, "--root", canonicalRoot, "--changed-lines"], identity, reviewable: new Set(paths), stamp };
}

export function leanPrContextCurrent(input: LeanPrContextInvocation): boolean {
  try {
    return realPath(input.root) === input.root && realPath(input.bin) === input.target
      && JSON.stringify([input.bin, statStamp(input.bin), input.target, statStamp(input.target), input.root]) === input.stamp;
  } catch { return false; }
}

export function decodeLeanPrContext(raw: string, input: LeanPrContextInvocation, base: string, head: string, primitives: LeanPrimitives): LeanPrContextValue {
  if (Buffer.byteLength(raw) > primitives.maxOutput) throw Error();
  const value = object(JSON.parse(raw)), query = object(value?.query), skipped = object(value?.skipped);
  if (!value || !query || !skipped || value.v !== 1 || value.kind !== "lean.facts" || value.status !== "known"
    || Object.keys(value).some(key => !["v", "kind", "query", "status", "root", "head", "engine", "symbols", "floor", "base", "skipped"].includes(key))
    || Object.keys(query).length !== 3 || query.verb !== "pr-context" || query.arg !== base || query.scope !== "changed-lines"
    || value.root !== input.root || realPath(value.root) !== input.root || value.head !== head || value.base !== base || value.engine !== "native 0.5.0" || value.floor !== true
    || !Array.isArray(value.symbols) || value.symbols.length > primitives.maxSymbols
    || Object.keys(skipped).length !== SKIPPED.length || SKIPPED.some(key => !count(skipped[key]))) throw Error();
  const items = value.symbols.map(rawSymbol => {
    const symbol = object(rawSymbol);
    if (!symbol || Object.keys(symbol).some(key => !["name", "kind", "path", "line", "end_line", "ambiguous"].includes(key))
      || !primitives.text(symbol.name) || !primitives.text(symbol.kind) || !/^[a-z_]+$/.test(symbol.kind) || !primitives.pathName(symbol.path) || !input.reviewable.has(symbol.path)
      || !count(symbol.line) || symbol.line < 1 || !count(symbol.end_line) || symbol.end_line < symbol.line || typeof symbol.ambiguous !== "boolean") throw Error();
    return { name: symbol.name, kind: symbol.kind, path: symbol.path, line: symbol.line, endLine: symbol.end_line, ambiguous: symbol.ambiguous, change: "unknown" as const };
  });
  return { items, complete: SKIPPED.every(key => (skipped[key] ?? 0) === 0) };
}
