import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { Budget, DEFAULT_BUDGET } from "../src/hub/budget.ts";
import { accountKeyFor } from "../src/hub/accounts.ts";

// #1941 (option A): once a kind has a declared account, its undeclared default account budgets as `<kind>:default`, never as the bare kind that is also the base peer's id.
const declaredKinds = new Set(["claude"]);
const named = (account: string) => declaredKinds.has(account);
type Peer = { definition?: string; kind?: string; label?: string };
const peers: Record<string, Peer> = {
  claude: { definition: "claude", label: "lab" },            // the base session under a declared home
  "claude-2": { definition: "claude", kind: "claude" },       // an unaccounted Claude-family peer (the issue's reproduction)
  "claude-3": { definition: "claude", kind: "claude", label: "lab" },
  codex: { definition: "codex" },                             // a kind with no declared account keeps its bare key
};
const keyFor = (peer: string): string => accountKeyFor(peer, peers[peer]?.definition, peers[peer]?.kind, peers[peer]?.label, named);

test("#1941 AC2 the resolver is idempotent for base, declared and default peers and their account ids", () => {
  for (const peer of [...Object.keys(peers), "claude:lab", "claude:default", "codex:work"]) expect(keyFor(keyFor(peer))).toBe(keyFor(peer));
  expect(keyFor("claude")).toBe("claude:lab");
  expect(keyFor("claude-2")).toBe("claude:default"); // not "claude", which the base peer's id would otherwise spell
  expect(keyFor("claude-3")).toBe("claude:lab");
  expect(keyFor("codex")).toBe("codex");
});

test("a project without accounts, and a kind without a declared account, keep the bare key", () => {
  expect(accountKeyFor("claude-2", "claude", "claude", undefined)).toBe("claude");
  expect(accountKeyFor("claude", "claude", undefined, undefined, () => false)).toBe("claude");
  expect(accountKeyFor("codex", "codex", undefined, undefined, named)).toBe("codex");
});

test("#1941 AC1 the reproduction budgets: two accounts, no throw, and a pause row stored under the bare id survives under claude:default", () => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-accounts-1941-"));
  const path = join(dir, "hub.db");
  try {
    // A row written before the change: the default Claude account was the bare id.
    const old = new Database(path, { create: true });
    old.run(`CREATE TABLE budget_pauses (peer TEXT PRIMARY KEY, since INTEGER NOT NULL, resets_at INTEGER NOT NULL, reason TEXT NOT NULL, summary TEXT, handed_off INTEGER NOT NULL DEFAULT 0, moved TEXT NOT NULL DEFAULT '[]')`);
    old.query("INSERT INTO budget_pauses (peer, since, resets_at, reason) VALUES ('claude', ?, ?, 'old default pause')").run(Date.now() - 1000, Date.now() + 600_000);
    old.close();
    // The base peer's pre-change label is not known at startup, so it resolves to the default account there.
    const startup = (peer: string): string => accountKeyFor(peer, peers[peer]?.definition, peers[peer]?.kind, peer === "claude" ? undefined : peers[peer]?.label, named);
    const budget = new Budget(path, DEFAULT_BUDGET, { pause() {}, resume() {}, requestCheckpoint: async () => undefined, platformContext: async () => undefined,
      attached: () => false, canHandOff: () => false, handoff: async () => [], resumed() {}, notify() {}, account: startup });
    try {
      expect(budget.record("claude-2")?.reason).toBe("old default pause"); // the default account's pause reaches the unaccounted peer
      expect(budget.record("claude")?.reason).toBe("old default pause");    // startup label unknown: default account
      expect(() => budget.record("claude-2")).not.toThrow();
    } finally { budget.close(); }
    const raw = new Database(path);
    expect((raw.query("SELECT peer FROM budget_pauses").all() as { peer: string }[]).map(row => row.peer)).toEqual(["claude:default"]);
    raw.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
