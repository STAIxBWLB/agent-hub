import { spawnSync } from "node:child_process";
import { accountKinds, MAX_ACCOUNTS_PER_KIND } from "../hub/accounts.ts";
import { childEnv } from "../hub/child-process.ts";
import { withoutOrcaEnv } from "../hub/orca-env.ts";

/**
 * #1811 T4: `ahub accounts import --from orca` (person only, src/cli/identity.ts). One read of `orca account list --json`, then a printed `accounts` block for the accounts spec
 * (#1810) in `.agenthub/config.local.json`. It writes nothing, and it prints no email, no account id, no organization and no workspace id: a label is Orca's workspace label
 * when that is a plain word, else `<kind>-<n>`. A home is printed only when Orca's own output carries one; otherwise a placeholder the person must replace, which
 * `readAccounts` refuses until they do.
 */
const LABEL = /^[a-z][a-z0-9-]{0,31}$/;
const HOME_PLACEHOLDER = "/REPLACE/WITH/THE/ABSOLUTE/HOME";

interface ImportedAccounts { readonly accounts: Record<string, { kind: string; home: string }>; readonly notes: string[] }

const slug = (value: unknown): string | undefined => {
  if (typeof value !== "string" || value.includes("@")) return undefined;
  const text = value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return LABEL.test(text) && text !== "default" ? text : undefined;
};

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
      let label = slug(row.workspaceLabel) ?? `${kind}-${counter}`;
      for (let n = 2; accounts[label]; n++) label = `${kind}-${counter}-${n}`;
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
  if (run.error) return { ok: false, reason: (run.error as NodeJS.ErrnoException).code === "ENOENT" ? "the orca command is not on the PATH" : "the orca command did not answer in time" };
  if (run.status !== 0) return { ok: false, reason: "the orca command failed" };
  try {
    const parsed = JSON.parse(run.stdout) as { ok?: unknown; result?: unknown };
    return parsed && parsed.ok !== false && parsed.result !== undefined ? { ok: true, result: parsed.result } : { ok: false, reason: "orca answered without a result" };
  } catch { return { ok: false, reason: "orca answered with something that is not JSON" }; }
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
  for (const note of imported.notes) console.error(`note: ${note}`);
  console.error("Nothing was written. Paste the block into .agenthub/config.local.json (it is never read from the tracked config.json).");
}
