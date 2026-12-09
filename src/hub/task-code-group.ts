import { symbolsOverlap } from "./symbol-normalizer.ts";

// #684 2c: the dashboard task sheet's "Code" group, classified on the hub so the page never matches names itself. Pure data in, ids and
// names out. The observation (`codeSymbols`) is the receipt `Tasks.publicView` already re-screened; the plan names are `plan.symbols`, the same
// list the review brief reads as `planned`. Advisory only: ripwire does not report deleted symbols, so neither list proves a plan was followed.

interface CodeGroupSymbol { id: string; name: string; path: string; kind: string; mark: "matching" | "unplanned" }
interface CodeGroup {
  state: "known" | "unknown";
  complete: boolean;
  head?: string;
  symbols: CodeGroupSymbol[];
  /** Plan names nothing changed under. */
  untouched: string[];
  /** How many more changed symbols exist than are listed, so a cap is never read as the whole. */
  more: number;
  /** Totals before the cap, so the sheet's counts are the whole and not the listed part. */
  counts: { matching: number; unplanned: number; untouched: number };
  /** Plan names the hub would not show (screened out or malformed). While any is withheld a symbol marked unplanned may be planned, and one marked untouched may not be. */
  planWithheld: number;
}

// used-by: test/ui-code-group.test.ts
export const CODE_GROUP_MAX = 40;
/** The stored plan's own bounds (`cleanPlan`: 300 characters a name, 50 names), so no stored name is dropped for its length alone. */
const PLAN_NAME_MAX = 300, PLAN_NAMES_MAX = 50;
interface Receipt { state?: unknown; complete?: unknown; head?: unknown; symbols?: unknown }
const word = (value: unknown, max: number): value is string => typeof value === "string" && value.length > 0 && value.length <= max && !/[\p{Cc}\p{Cf}]/u.test(value);

/**
 * `receipt` is the public `codeSymbols` (never the stored one, which carries `repositoryKey`); `plan` the task's `plan.symbols`; `screen`
 * the hub's `publicMetadataText`. Returns undefined for a private task: the sheet then shows no Code group at all.
 */
export function codeGroup(task: { id: number }, receipt: unknown, plan: unknown, screen: (text: string) => boolean, privateTask: boolean): CodeGroup | undefined {
  if (privateTask) return undefined;
  const r = (receipt && typeof receipt === "object" && !Array.isArray(receipt) ? receipt : undefined) as Receipt | undefined;
  if (!r || r.state !== "known" || !Array.isArray(r.symbols) || Object.hasOwn(r, "repositoryKey")) return { state: "unknown", complete: false, symbols: [], untouched: [], more: 0, counts: { matching: 0, unplanned: 0, untouched: 0 }, planWithheld: 0 };
  // Every stored plan name is read; one that is malformed or fails the screen is counted, never silently dropped, because dropping it would
  // turn a symbol the plan names into an "unplanned" one and the sheet would show a departure that never happened.
  const given = Array.isArray(plan) ? plan.slice(0, PLAN_NAMES_MAX + 1) : [];
  const planned = given.slice(0, PLAN_NAMES_MAX).filter((name): name is string => word(name, PLAN_NAME_MAX)).filter(name => { try { return screen(name); } catch { return false; } });
  const planWithheld = (given.length > PLAN_NAMES_MAX ? given.length - PLAN_NAMES_MAX : 0) + (Math.min(given.length, PLAN_NAMES_MAX) - planned.length);
  const changed: CodeGroupSymbol[] = [];
  for (const item of r.symbols as Record<string, unknown>[]) {
    if (!item || !word(item.id, 512) || !word(item.name, 512) || !word(item.path, 512) || !word(item.kind, 64) || item.id !== `symbol:${item.name}@${item.path}`) continue;
    changed.push({ id: item.id, name: item.name, path: item.path, kind: item.kind, mark: planned.some(name => symbolsOverlap(name, item.name as string)) ? "matching" : "unplanned" });
  }
  const untouched = planned.filter(name => !changed.some(symbol => symbolsOverlap(name, symbol.name)));
  const shown = changed.slice(0, CODE_GROUP_MAX);
  return { state: "known", complete: r.complete === true && changed.length === r.symbols.length && planWithheld === 0, ...(typeof r.head === "string" && /^[a-f0-9]{40}$/.test(r.head) ? { head: r.head.slice(0, 8) } : {}),
    symbols: shown, untouched: untouched.slice(0, CODE_GROUP_MAX), more: Math.max(0, changed.length - shown.length) + Math.max(0, untouched.length - CODE_GROUP_MAX),
    counts: { matching: changed.filter(s => s.mark === "matching").length, unplanned: changed.filter(s => s.mark === "unplanned").length, untouched: untouched.length }, planWithheld };
}
