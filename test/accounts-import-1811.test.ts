import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { readAccounts } from "../src/hub/accounts.ts";

const ORCA = {
  claude: { accounts: [
    { id: "ID-SECRET-1", email: "person@example.test", organizationName: "Org Secret", organizationUuid: "ORG-SECRET", home: "" },
    { id: "ID-SECRET-2", email: "other@example.test", organizationName: "Org Two", organizationUuid: "ORG-TWO" },
  ] },
  codex: { accounts: [{ id: "ID-SECRET-3", email: "third@example.test", providerAccountId: "PROV-SECRET", workspaceAccountId: "WS-SECRET", workspaceLabel: "Team Lab" }] },
  opencode: { accounts: [{ id: "x", email: "x@example.test" }] },
};

test("#1811 AC6 the command prints the block, writes nothing and fails plainly when orca is missing", () => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-import-cli-"));
  const bin = join(dir, "bin"), project = join(dir, "project");
  mkdirSync(bin); mkdirSync(project);
  writeFileSync(join(bin, "orca"), `#!/bin/sh\necho '${JSON.stringify({ ok: true, result: ORCA })}'\n`);
  chmodSync(join(bin, "orca"), 0o755);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(AGENTHUB_|CLAUDE|ORCA_|CODEX_|JCODE)/.test(key)));
  const main = join(import.meta.dir, "../src/cli/main.ts");
  const run = (path: string) => spawnSync(process.execPath, [main, "accounts", "import", "--from", "orca"], { cwd: project, encoding: "utf8", timeout: 20_000, env: { ...env, PATH: path } });
  try {
    const ok = run(`${bin}:${process.env.PATH}`);
    expect(ok.status).toBe(0);
    expect(Object.keys(JSON.parse(ok.stdout).accounts).sort()).toEqual(["claude-1", "claude-2", "codex-1"]);
    expect(ok.stdout + ok.stderr).not.toContain("example.test");
    expect(readdirSync(project)).toEqual([]);
    const block = JSON.parse(ok.stdout).accounts as Record<string, { kind: string; home: string }>;
    expect(block["codex-1"]).toEqual({ kind: "codex", home: "/REPLACE/WITH/THE/ABSOLUTE/HOME" });
    for (const secret of ["SECRET", "example.test", "Org Two", "WS-", "PROV"]) expect(ok.stdout + ok.stderr).not.toContain(secret);
    expect(Object.values(block).some(account => account.kind === "opencode")).toBe(false);
    expect(ok.stderr).toContain("replace");
    expect(ok.stderr).toContain("wrote nothing");
    // The placeholder is refused until the person fills it in; filled-in homes pass.
    expect(() => readAccounts(block)).toThrow();
    const filled: Record<string, { kind: string; home: string }> = {};
    for (const [label, account] of Object.entries(block)) { const home = join(dir, `home-${label}`); mkdirSync(home); filled[label] = { kind: account.kind, home }; }
    expect(Object.keys(readAccounts(filled)).sort()).toEqual(["claude-1", "claude-2", "codex-1"]);
    const missing = run("/usr/bin:/bin");
    expect(missing.status).not.toBe(0);
    expect(missing.stderr).toContain("orca command is not on the PATH");
    expect(block["codex-1"]).toBeDefined();
    expect(Object.keys(block).some(label => label.includes("team"))).toBe(false);
    writeFileSync(join(bin, "orca"), "#!/bin/sh\nexit 1\n");
    const failed = run(`${bin}:${process.env.PATH}`);
    expect(failed.status).not.toBe(0);
    expect(failed.stderr).toContain("exited with status 1");
    expect(failed.stderr).toContain("orca account list --json");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

import { classifyPeerCommand, liveTestRefusal } from "../src/cli/identity.ts";
test("#1811 AC6 an agent shell and a live-test delegation are refused for accounts", () => {
  expect(classifyPeerCommand("accounts", ["import", "--from", "orca"])).toBe("console");
  expect(liveTestRefusal("accounts", ["import", "--from", "orca"])).toBe(true);
});
