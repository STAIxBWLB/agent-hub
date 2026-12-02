import { spawnSync } from "node:child_process";
import { accountKinds, MAX_ACCOUNTS_PER_KIND } from "../hub/accounts.ts";
import { childEnv } from "../hub/child-process.ts";
import { warnLine } from "./warn-line.ts";
import { withoutOrcaEnv } from "../hub/orca-env.ts";

/**
 * #1811 T4: `ahub accounts import --from orca` (person only, src/cli/identity.ts). One read of `orca account list --json`, then a printed `accounts` block for the accounts spec
 * (#1810) in `.agenthub/config.local.json`. It writes nothing, and it prints no email, no account id, no organization and no workspace id: a label is `<kind>-<n>` only: Orca's workspace
 * label can be a team or organization name, and the label is shown in status. A home is printed only when Orca's own output carries one; otherwise a placeholder the person must replace, which
 * `readAccounts` refuses until they do.
 */
const HOME_PLACEHOLDER = "/REPLACE/WITH/THE/ABSOLUTE/HOME";

interface ImportedAccounts { readonly accounts: Record<string, { kind: string; home: string }>; readonly notes: string[] }

/** Pure: Orca's `result` object (kind to `{ accounts: [...] }`) to a declaration. Only a kind the hub can bind to a home is read; the rest is ignored. */
function importOrcaAccounts(result: unknown): ImportedAccounts {
  const accounts: Record<string, { kind: string; home: string }> = {};
  const notes: string[] = [];
  if (!result || typeof result !== "object" || Array.isArray(result)) return { accounts, notes: ["Orca returned no account list"] };
  for (const kind of accountKinds()) {
    const list = (result as Record<string, { accounts?: unknown }>)[kind]?.accounts;
    if (!Array.isArray(list)) continue;
    let counter = 0;
    for (const entry of list) {
      if (!entry || typeof entry !== "object") continue;
      if (counter >= MAX_ACCOUNTS_PER_KIND) { notes.push(`${kind}: only the first ${MAX_ACCOUNTS_PER_KIND} accounts are listed (the limit per kind)`); break; }
      counter++;
      const row = entry as Record<string, unknown>;
      const label = `${kind}-${counter}`;
      const home = typeof row.home === "string" && row.home.startsWith("/") ? row.home : HOME_PLACEHOLDER;
      accounts[label] = { kind, home };
    }
  }
  if (Object.values(accounts).some(account => account.home === HOME_PLACEHOLDER)) notes.push(`replace ${HOME_PLACEHOLDER} with each account's absolute home before saving; the hub refuses the block until then`);
  if (Object.keys(accounts).length === 0) notes.push("Orca lists no account for a kind the hub can bind");
  return { accounts, notes };
}

function readOrcaAccounts(timeoutMs = 5_000): { ok: true; result: unknown } | { ok: false; reason: string } {
  const run = spawnSync("orca", ["account", "list", "--json"], { encoding: "utf8", timeout: timeoutMs, maxBuffer: 1024 * 1024, env: withoutOrcaEnv(childEnv(process.env)) });
  const NEXT = "run `orca account list --json` to see Orca's own answer";
  if (run.error) {
    const code = (run.error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { ok: false, reason: "the orca command is not on the PATH; install Orca or add its command to the PATH" };
    if (code === "ETIMEDOUT" || run.signal) return { ok: false, reason: `the orca command did not answer within ${Math.round(timeoutMs / 1000)} seconds; ${NEXT}` };
    return { ok: false, reason: `the orca command could not be started (${code ?? "unknown error"}); ${NEXT}` };
  }
  if (run.status !== 0) return { ok: false, reason: `the orca command exited with status ${run.status}; ${NEXT}` };
  try {
    const parsed = JSON.parse(run.stdout) as { ok?: unknown; result?: unknown };
    return parsed && parsed.ok !== false && parsed.result !== undefined ? { ok: true, result: parsed.result } : { ok: false, reason: "orca answered without a result; run `orca account list --json` and check that it prints { ok: true, result }" };
  } catch { return { ok: false, reason: "orca answered with something that is not JSON; run `orca account list --json` and check that it prints { ok: true, result }" }; }
}

/** The block as pretty JSON text, built here so the print is plain text for the person to paste, not a data reply. */
function renderBlock(accounts: ImportedAccounts["accounts"]): string {
  const entries = Object.entries(accounts).map(([label, { kind, home }]) => `    ${JSON.stringify(label)}: { "kind": ${JSON.stringify(kind)}, "home": ${JSON.stringify(home)} }`);
  return `{\n  "accounts": {\n${entries.join(",\n")}\n  }\n}`;
}

export function runAccountsImport(args: string[], fail: (message: string) => never): void {
  const from = args[0] === "--from" ? args[1] : args[0]?.startsWith("--from=") ? args[0].slice("--from=".length) : undefined;
  if (from !== "orca" || args.length !== (args[0] === "--from" ? 2 : 1)) fail("usage: ahub accounts import --from orca");
  const read = readOrcaAccounts();
  if (!read.ok) return fail(`accounts import: ${read.reason}; nothing was read and nothing was written`);
  const imported = importOrcaAccounts(read.result);
  console.log(renderBlock(imported.accounts));
  for (const note of imported.notes) warnLine("accounts import", note);
  warnLine("accounts import wrote nothing", "paste the block into .agenthub/config.local.json (it is never read from the tracked config.json)");
}
