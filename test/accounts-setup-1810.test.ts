import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverClaudeHomes } from "../src/cli/claude-homes.ts";
import { setupClaudeHomes } from "../src/cli/setup-homes.ts";

test("#1810 AC7 setup discovery adds every declared Claude home with its label, once, and scans no directory", async () => {
  const root = mkdtempSync(join(tmpdir(), "ahub-accounts-setup-"));
  const home = join(root, "user"), team = join(root, "team"), later = join(root, "not-yet"), stray = join(root, "stray-profile");
  mkdirSync(home); mkdirSync(team); mkdirSync(stray);
  try {
    const found = await discoverClaudeHomes({ home, env: {}, declared: [{ label: "team", home: team }, { label: "later", home: later }] });
    const byLabel = Object.fromEntries(found.homes.filter(entry => entry.label).map(entry => [entry.label!, entry]));
    expect(Object.keys(byLabel).sort()).toEqual(["later", "team"]);
    expect(byLabel.team).toMatchObject({ exists: true, sources: ["declared"] });
    expect(byLabel.later).toMatchObject({ exists: false, sources: ["declared"] });
    // A directory that is neither declared nor discovered is never selected.
    expect(found.homes.some(entry => entry.path.endsWith("stray-profile"))).toBe(false);
    // A home that is also the environment's keeps both sources and takes the label.
    const both = await discoverClaudeHomes({ home, env: { CLAUDE_CONFIG_DIR: team }, declared: [{ label: "team", home: team }] });
    expect(both.homes).toHaveLength(1);
    expect(both.homes[0]).toMatchObject({ label: "team", sources: expect.arrayContaining(["environment", "declared"]) });
    // Without declarations the result is today's.
    expect((await discoverClaudeHomes({ home, env: {} })).homes.every(entry => entry.label === undefined)).toBe(true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("#1810 AC7 setup lists each declared home with its label", async () => {
  const root = mkdtempSync(join(tmpdir(), "ahub-accounts-setup-print-"));
  const team = join(root, "team"); mkdirSync(team);
  const lines: string[] = [];
  try {
    const found = await discoverClaudeHomes({ home: root, env: {}, declared: [{ label: "team", home: team }] });
    await setupClaudeHomes({ homes: found.homes, env: { HOME: root }, packageRoot: root, yes: false, interactive: false, print: line => lines.push(line),
      probe: () => ({ status: 1, stdout: "" }), run: async () => 1, ask: async () => null }).catch(() => undefined);
    expect(lines.some(line => line.includes("(account team)"))).toBe(true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
