import { types } from "node:util";
import { statSync } from "node:fs";
import { isAbsolute, sep } from "node:path";
import { canonicalHome } from "./instances.ts";
import { NATIVE_ADAPTER_POLICY } from "../adapters/definitions/native-adapter-policy.ts";
import { isBuiltinAdapterKind } from "../adapters/definitions/native-help.ts";

/**
 * #1810: an account is a label the person declares for a kind and a home, never an identity. The label is what the hub stores, shows and logs. The path stays
 * in `config.local.json` and in this module's return value; no event, log, status reply or CLI output carries it (#1806 AC7).
 */
interface AccountDeclaration { readonly kind: string; readonly home: string }
export type Accounts = Readonly<Record<string, AccountDeclaration>>;

/** The label of a peer on its kind's undeclared (default) account. Its budget key stays the bare kind until the kind has a declared account; then it is `<kind>:default` (#1941, `accountKeyFor`). */
export const DEFAULT_ACCOUNT_LABEL = "default";
/** The kinds whose home variable the hub already handles (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`). A kind with no confirmed variable stays out. */
/** The fixed builtin kinds with a native account home: the Claude channel and the Codex app-server. Read from the builtin transport policy. */
export const isClaudeAccountKind = (kind: string): boolean => isClaudeKind(kind);
const isClaudeKind = (kind: string): boolean => isBuiltinAdapterKind(kind) && NATIVE_ADAPTER_POLICY[kind].metadata.transport === "claude-channel";
const isCodexKind = (kind: string): boolean => isBuiltinAdapterKind(kind) && NATIVE_ADAPTER_POLICY[kind].metadata.transport === "codex-appserver";
export const accountKinds = (): string[] => Object.keys(NATIVE_ADAPTER_POLICY).filter(kind => isClaudeKind(kind) || isCodexKind(kind));
export const MAX_ACCOUNTS_PER_KIND = 8;
const LABEL = /^[a-z][a-z0-9-]{0,31}$/;
const fail = (field: string, reason: string): never => { throw new Error(`${field}: ${reason}`); };

/** Own data descriptors only: an accessor, a proxy, a symbol or a custom prototype is not configuration. */
function plain(value: unknown, field: string): Record<string, PropertyDescriptor> {
  if (!value || typeof value !== "object" || types.isProxy(value) || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value)) || Object.getOwnPropertySymbols(value).length) return fail(field, "must be a plain own-data object");
  const descriptors: Record<string, PropertyDescriptor> = Object.assign(Object.create(null), Object.getOwnPropertyDescriptors(value));
  if (Object.values(descriptors).some(entry => !Object.hasOwn(entry, "value") || !entry.enumerable)) return fail(field, "must contain enumerable data fields only");
  return descriptors;
}

/**
 * Validate `accounts` as `jcode_home` is: each home absolute and an existing directory, no two the same directory however they are spelled
 * and none nested in another, at most 8 per kind, and every label a plain word that is not `default`. Throws a message that names the label, never a path.
 */
export function readAccounts(raw: unknown): Accounts {
  if (raw === undefined) return Object.freeze({});
  const declared = plain(raw, "accounts");
  const out: Record<string, AccountDeclaration> = {};
  const seen: { label: string; key: string; identity?: string }[] = [];
  const perKind: Record<string, number> = {};
  for (const [label, descriptor] of Object.entries(declared)) {
    const at = `accounts.${label}`;
    if (!LABEL.test(label) || label === DEFAULT_ACCOUNT_LABEL) return fail(at, `the label must be a lowercase word of at most 32 characters and not "${DEFAULT_ACCOUNT_LABEL}"`);
    const entry = plain(descriptor.value, at);
    if (Object.keys(entry).some(key => key !== "kind" && key !== "home")) return fail(at, "only kind and home are accepted");
    const kind: unknown = entry.kind?.value, home: unknown = entry.home?.value;
    if (typeof kind !== "string" || !accountKinds().includes(kind)) return fail(`${at}.kind`, `must be one of ${accountKinds().join(", ")}`);
    if (typeof home !== "string" || !isAbsolute(home) || !home.trim() || Buffer.byteLength(home) > 4096 || /\p{Cc}/u.test(home)) return fail(`${at}.home`, "must be a nonempty control-free absolute path of at most 4096 bytes");
    let info;
    try { info = statSync(home); } catch { /* reported below, without the path */ }
    if (!info?.isDirectory()) return fail(`${at}.home`, "is not an existing directory; the person creates it and signs in there first");
    if ((perKind[kind] = (perKind[kind] ?? 0) + 1) > MAX_ACCOUNTS_PER_KIND) return fail(`accounts`, `at most ${MAX_ACCOUNTS_PER_KIND} ${kind} accounts are supported`);
    const canonical = canonicalHome(home);
    for (const other of seen) {
      if (canonical.key === other.key || (canonical.identity !== undefined && canonical.identity === other.identity)) return fail(`${at}.home`, `is the same directory as accounts.${other.label}`);
      if (canonical.key.startsWith(`${other.key}${sep}`) || other.key.startsWith(`${canonical.key}${sep}`)) return fail(`${at}.home`, `is nested inside or around accounts.${other.label}`);
    }
    seen.push({ label, ...canonical });
    out[label] = Object.freeze({ kind, home });
  }
  return Object.freeze(out);
}

/**
 * The label of the declared account whose home is `home` for a kind, or `default` for an undeclared home. The path is compared and discarded here:
 * only a label comes back, so no caller can store, log or show it (#1806 AC7).
 */
export function labelForHome(home: unknown, kind: string, accounts: Accounts | undefined): string {
  if (!accounts || typeof home !== "string" || !isAbsolute(home) || Buffer.byteLength(home) > 4096 || /\p{Cc}/u.test(home)) return DEFAULT_ACCOUNT_LABEL;
  const mine = canonicalHome(home);
  for (const [label, declared] of Object.entries(accounts)) {
    if (declared.kind !== kind) continue;
    const other = canonicalHome(declared.home);
    if (mine.key === other.key || (mine.identity !== undefined && mine.identity === other.identity)) return label;
  }
  return DEFAULT_ACCOUNT_LABEL;
}

/** A budget key: the bare account for the default label (today's key, so a project without accounts is unchanged), `<account>:<label>` otherwise. A peer id never contains a colon. */
export function accountKey(account: string, label: string | undefined): string {
  return label === undefined || label === DEFAULT_ACCOUNT_LABEL ? account : `${account}:${label}`;
}
/** The account a key was built from: `claude:team` is `claude`. */
export const baseAccount = (key: string): string => key.split(":", 1)[0]!;
export { homeTag } from "./home-tag.ts";

/** #1810: whether a bare `claude-usage.json` reading came from a declared account's home (its `home` tag). That reading is reported under `claude:<label>`, so the bare key must not take it too. */
export function isDeclaredReading(homeTagOfReading: unknown, accounts: Accounts | undefined, tagOf: (home: string) => string): boolean {
  if (typeof homeTagOfReading !== "string" || !accounts) return false;
  return Object.values(accounts).some(declared => isClaudeKind(declared.kind) && tagOf(declared.home) === homeTagOfReading);
}

/**
 * #1810 AC3: every `instances.<id>.account` names a declared account of the instance's own kind. Run at configuration load (so a start with an undeclared account or one of another
 * kind is refused before the daemon exists). The message names the instance and the label, never a home.
 */
export function checkInstanceAccounts(instances: Readonly<Record<string, { kind: string; account?: string }>> | undefined, accounts: Accounts | undefined): void {
  for (const [id, instance] of Object.entries(instances ?? {})) {
    if (instance.account === undefined) continue;
    const declared = accounts?.[instance.account];
    if (!declared) throw new Error(`instances.${id}.account: "${instance.account}" is not a declared account; the person adds it under accounts in .agenthub/config.local.json`);
    if (declared.kind !== instance.kind) throw new Error(`instances.${id}.account: "${instance.account}" is an account of another kind than ${instance.kind}`);
  }
}

/** #1810 AC3: the one variable an instance's declared account sets in its child's environment, or nothing. `key` is the kind's own home variable (`session.configDirEnv`). */
export function instanceAccountEnv(account: string | undefined, accounts: Accounts | undefined, key: string | undefined): NodeJS.ProcessEnv | undefined {
  const home = account === undefined ? undefined : accounts?.[account]?.home;
  return home !== undefined && key !== undefined ? { [key]: home } : undefined;
}

/**
 * #1810 AC6: the peers a paused peer's work must not go to. With `budget.cross_account_handoff` on it is nobody extra (peers of one account are paused together, and two labels
 * of one kind are different accounts). Off, every other peer on the same kind is a sibling whatever its label. `keyOf` is the daemon's `accountOf`.
 */
export function handoffSiblings(peer: string, ids: readonly string[], keyOf: (id: string) => string, crossAccount: boolean): string[] {
  if (crossAccount) return [];
  const mine = baseAccount(keyOf(peer));
  return ids.filter(id => id !== peer && baseAccount(keyOf(id)) === mine);
}

interface HandoffMove { to: string | null; role: "owner" | "reviewer" }
/** The `budget_handoff` events for moves that crossed accounts: peer ids and labels only. A move within one account never produces one. */
export function handoffEvents(peer: string, moves: readonly HandoffMove[], labelOf: (id: string) => string | undefined, keyOf: (id: string) => string) {
  const events: { type: "budget_handoff"; from: string; to: string; fromLabel: string; toLabel: string; role: "owner" | "reviewer" }[] = [];
  const fromLabel = labelOf(peer) ?? DEFAULT_ACCOUNT_LABEL;
  for (const move of moves) {
    if (!move.to || keyOf(move.to) === keyOf(peer)) continue;
    const toLabel = labelOf(move.to) ?? DEFAULT_ACCOUNT_LABEL;
    if (fromLabel === DEFAULT_ACCOUNT_LABEL && toLabel === DEFAULT_ACCOUNT_LABEL) continue;
    events.push({ type: "budget_handoff", from: peer, to: move.to, fromLabel, toLabel, role: move.role });
  }
  return events;
}

/**
 * #1810: the budget key of a peer, the daemon's one resolver. `definitionAccount` is the registry's budget account for the peer id (absent for an instance id), `declaredKind` the
 * kind an instance declares, and `label` the session or instance account label. An omitted or default label uses `<kind>:default` when `defaultNamed` recognizes the kind,
 * or the bare key otherwise. An account key resolves to itself.
 */
export function accountKeyFor(peer: string, definitionAccount: string | undefined, declaredKind: string | undefined, label: string | undefined,
  defaultNamed?: (account: string) => boolean): string {
  if (peer.includes(":")) return peer;
  const account = definitionAccount ?? (label === undefined ? undefined : declaredKind) ?? peer;
  // #1941: once a kind has a declared account, its undeclared (default) account is `<kind>:default`, never the bare kind, which is also the base peer's id. A kind with no declared account keeps the bare key.
  if ((label === undefined || label === DEFAULT_ACCOUNT_LABEL) && defaultNamed?.(account)) return `${account}:${DEFAULT_ACCOUNT_LABEL}`;
  return accountKey(account, label);
}
