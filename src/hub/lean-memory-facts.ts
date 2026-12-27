import { asRecord } from "../primitives.ts";
import type { CodeSymbol } from "./code-facts.ts";
import { leanSkipped, type LeanPrimitives } from "./lean-code-facts.ts";

// A bare name without --in returns the old answer without definitions or skip evidence.
export function leanLookup(name: string, file: string | undefined, edges: boolean, limits: LeanPrimitives) {
  if (!limits.text(name) || name.startsWith("-") || /\s|->/.test(name)
    || file !== undefined && (!limits.pathName(file) || file.startsWith("-"))) throw Error();
  // r# is a Rust identifier prefix. A leading # can also be part of a JS method name.
  const bare = /^(?:r#|#)?[^.#:]+$/.test(name);
  const owner = bare ? undefined : /^((?:r#)?[^.#:]+)(?:[.#]|::)(?:r#|#)?[^.#:]+$/.exec(name)?.[1];
  if (!bare && !owner || (edges || bare) && !file) throw Error();
  return { name, owner, scope: edges || bare ? file : undefined };
}

export function leanMemoryVersion(output: string): string {
  const version = /^alean ((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/.exec(output.trim())?.[1];
  if (!version || !Bun.semver.satisfies(version, ">=0.5.0")) throw Error();
  return version;
}

type Lookup = ReturnType<typeof leanLookup>;
const only = (row: Record<string, unknown>, keys: string[]) => Object.keys(row).every(key => keys.includes(key));
const positive = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const keys = ["kind", "v", "query", "status", "root", "head", "engine", "skipped"];
const location = ["path", "line", "kind", "owner"];

export function decodeLeanLookup(
  result: { code: number; out: string }, lookup: Lookup, verb: "callers" | "callees",
  root: string, head: string, version: string, limits: LeanPrimitives,
) {
  const value = asRecord(JSON.parse(result.out)), query = asRecord(value?.query);
  if (!value || value.v !== 1 || value.kind !== "lean.facts" || value.root !== root || value.head !== head
    || value.engine !== "native " + version || !query || !only(query, ["verb", "arg", "in"])
    || query.verb !== verb || query.arg !== lookup.name || query.in !== lookup.scope) throw Error();
  const skipped = leanSkipped(value.skipped);
  if (result.code === 3 && value.status === "unknown" && value.reason === "symbol-not-found") {
    // Only the suggestion search can be incomplete on a verified miss.
    const { similar, similar_complete, calls_by_name } = value;
    if (skipped || !only(value, [...keys, "reason", "similar", "similar_complete", "calls_by_name"])
      || similar !== undefined && (!Array.isArray(similar) || similar.length > 5 || !similar.every(name => typeof name === "string" && name.length > 0))
      || similar_complete !== undefined && typeof similar_complete !== "boolean"
      || calls_by_name !== undefined && calls_by_name !== 0 && !positive(calls_by_name)) throw Error();
    return;
  }
  if (result.code !== 0 || value.status !== "known" || value.floor !== true
    || !only(value, [...keys, "symbols", "definitions", "defs", "floor", "omitted", "total", "has_more"])
    || !Array.isArray(value.definitions) || !value.definitions.length || value.definitions.length !== value.defs
    || value.definitions.length > limits.maxSymbols || !Array.isArray(value.symbols) || value.symbols.length > limits.maxSymbols) throw Error();

  function position(input: unknown, fields: string[]) {
    const row = asRecord(input);
    if (!row || !only(row, [...location, ...fields]) || !limits.pathName(row.path) || !positive(row.line)
      || !limits.text(row.kind) || !/^[a-z_]+$/.test(row.kind) || !(row.owner === null || limits.text(row.owner))) throw Error();
    return { row, path: row.path, kind: row.kind, owner: row.owner, line: row.line };
  }
  const definitions = value.definitions.map(input => {
    const { row, path, line, owner } = position(input, ["end_line"]);
    if (!positive(row.end_line) || row.end_line < line || lookup.scope && path !== lookup.scope
      || lookup.owner && owner !== lookup.owner) throw Error();
    return { path, line, end: row.end_line, owner };
  });
  const items: CodeSymbol[] = [];
  let hidden = 0;
  for (const input of value.symbols) {
    const { row, path, line, owner, kind } = position(input, ["name", "ambiguous"]);
    if (!limits.text(row.name) || typeof row.ambiguous !== "boolean") throw Error();
    if (row.ambiguous) { hidden++; continue; }
    const name = owner ? owner + "." + row.name : row.name;
    if (!limits.text(name)) throw Error();
    items.push({ name, path, kind, line, change: "unknown", ambiguous: false });
  }
  // callers only: has_more and total come together, and total counts every caller, shown or left out.
  if (value.total !== undefined || value.has_more !== undefined) {
    if (verb !== "callers" || value.has_more !== true || !positive(value.total) || value.total <= value.symbols.length) throw Error();
    hidden = value.total - items.length;
  }
  if (value.omitted !== undefined) {
    if (verb !== "callees" || !Array.isArray(value.omitted) || value.omitted.length > limits.maxSymbols) throw Error();
    for (const input of value.omitted) {
      const row = asRecord(input);
      if (!row || !only(row, ["name", "defs"]) || !limits.text(row.name) || !positive(row.defs)) throw Error();
      hidden += row.defs;
    }
    if (!Number.isSafeInteger(hidden)) throw Error();
  }
  return { definitions, items, hidden };
}
