import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import type { Envelope, PeerState } from "../src/hub/envelope.ts";
import { BasePeer } from "../src/hub/peers.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { Tasks } from "../src/hub/tasks.ts";
import { Briefs } from "../src/memory/brief.ts";
import { FakeMemoryClient as MemoryClient, startFakeMemWorker } from "./fakes/mem-worker.ts";
import { DEFAULT_BUDGET } from "../src/hub/budget.ts";
import { validateRawConfig } from "../src/hub/config-apply.ts";

class FakePeer extends BasePeer {
  got: Envelope[] = [];
  async deliver(envs: Envelope[]) { this.got.push(...envs); }
  async start() { this.setState("idle"); }
  async stop() {}
  set(s: PeerState) { this.setState(s); }
}
const cleanup: (() => unknown)[] = [];
afterEach(() => { for (const fn of cleanup.splice(0)) fn(); });

async function rig() {
  const dir = mkdtempSync(join(tmpdir(), "ahub-accounts-handoff-"));
  const bus = new Bus({ batchMs: 0 });
  const peers = Object.fromEntries(["claude", "codex", "kimi"].map(id => [id, new FakePeer(id)]));
  for (const peer of Object.values(peers)) { bus.add(peer); await peer.start(); }
  const mem = startFakeMemWorker(); cleanup.push(mem.stop);
  const memory = new MemoryClient(mem.url);
  const board = new Board(join(dir, "hub.db"));
  const tasks = new Tasks({ wipLimit: () => 8, board, bus, routing: () => loadRouting(dir), cwd: dir, project: "agent-hub", memory, briefs: new Briefs(memory, "agent-hub"), notify: () => {},
    triage: { classify: async () => "implement", onCampus: async () => true } });
  return { bus, tasks, board };
}

test("#1810 AC6 a paused owner's work goes to another peer by default and never to a peer named as a sibling", async () => {
  const open = await rig();
  const one = await open.tasks.propose("claude", { title: "implement the exporter", class: "implement", owner: "codex" });
  open.tasks.accept("codex", one.id);
  open.bus.pause("codex");
  const [moved] = await open.tasks.reassignForPause("codex", undefined);
  expect(moved?.to).toBeTruthy();
  expect(moved?.to).not.toBe("codex");

  // With every other peer a sibling (budget.cross_account_handoff off), nobody is a target.
  const closed = await rig();
  const two = await closed.tasks.propose("claude", { title: "implement the exporter", class: "implement", owner: "codex" });
  closed.tasks.accept("codex", two.id);
  closed.bus.pause("codex");
  const [stays] = await closed.tasks.reassignForPause("codex", undefined, false, ["claude", "kimi"]);
  expect(stays?.to ?? null).toBeNull();
});

test("#1810 AC6 budget.cross_account_handoff defaults on and is a closed boolean setting", () => {
  expect(DEFAULT_BUDGET.cross_account_handoff).toBe(true);
  expect(() => validateRawConfig({ budget: { cross_account_handoff: false } })).not.toThrow();
  expect(() => validateRawConfig({ budget: { cross_account_handoff: "no" } })).toThrow(/boolean/);
});

import { handoffEvents, handoffSiblings, instanceAccountEnv } from "../src/hub/accounts.ts";
import { definitionOf } from "../src/adapters/registry.ts";
import { Budget } from "../src/hub/budget.ts";

// The daemon's resolver shape: a labelled peer is `<kind>:<label>`, an unlabelled one its bare kind.
const LABELS: Record<string, string | undefined> = { claude: "a", "claude-b": "b", "claude-c": "a", codex: undefined };
const keyOf = (id: string): string => id.includes(":") ? id : LABELS[id] ? `claude:${LABELS[id]}` : id;
const labelOf = (id: string): string | undefined => LABELS[id];
const ALL = ["claude", "claude-b", "claude-c", "codex"];

test("#1810 AC6 with the setting on, a pause on label a hands work to label b and the event names both labels and no path", () => {
  expect(handoffSiblings("claude", ALL, keyOf, true)).toEqual([]);
  const events = handoffEvents("claude", [{ to: "claude-b", role: "owner" }, { to: "codex", role: "reviewer" }], labelOf, keyOf);
  expect(events).toEqual([
    { type: "budget_handoff", from: "claude", to: "claude-b", fromLabel: "a", toLabel: "b", role: "owner" },
    { type: "budget_handoff", from: "claude", to: "codex", fromLabel: "a", toLabel: "default", role: "reviewer" },
  ]);
  expect(JSON.stringify(events)).not.toMatch(/\/|home/i);
});

test("#1810 AC6 peers on one label are one account: never a target for each other, never an event", () => {
  expect(keyOf("claude")).toBe(keyOf("claude-c"));
  expect(handoffEvents("claude", [{ to: "claude-c", role: "owner" }, { to: null, role: "owner" }], labelOf, keyOf)).toEqual([]);
  const dir = mkdtempSync(join(tmpdir(), "ahub-accounts-samelabel-"));
  const paused: string[] = [];
  const budget = new Budget(join(dir, "hub.db"), DEFAULT_BUDGET, { pause: peer => { paused.push(peer); }, resume() {}, requestCheckpoint: async () => undefined, platformContext: async () => undefined,
    attached: () => false, canHandOff: () => false, handoff: async () => [], resumed() {}, notify() {}, account: keyOf });
  try {
    budget.report("claude:a", [{ id: "5h", used: 1, source: "fixture", resetsAt: Date.now() + 600_000 }], true);
    expect(budget.record("claude")).toBeDefined();
    expect(budget.record("claude-c")).toBeDefined(); // paused together, so neither can receive the other's work
    expect(budget.record("claude-b")).toBeUndefined();
  } finally { budget.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("#1810 AC6 with the setting off, every same-kind peer on another label is a sibling, and no owner or review work moves to it", async () => {
  expect(handoffSiblings("claude", ALL, keyOf, false).sort()).toEqual(["claude-b", "claude-c"]);
  expect(handoffSiblings("codex", ALL, keyOf, false)).toEqual([]);
  const r = await rig();
  const owned = await r.tasks.propose("claude", { title: "implement the exporter", class: "implement", owner: "codex" });
  r.tasks.accept("codex", owned.id);
  const reviewed = await r.tasks.propose("claude", { title: "implement the parser", class: "implement", owner: "kimi" });
  r.tasks.accept("kimi", reviewed.id);
  await r.tasks.assignTo(reviewed.id, "codex", "user", true, "reviewer");
  await r.tasks.done("kimi", reviewed.id, "done");
  r.board.update(reviewed.id, "hub", "reviewer set", { reviewer: "codex" }, "fixture");
  r.bus.pause("codex");
  const moves = await r.tasks.reassignForPause("codex", undefined, false, ["claude", "kimi"]);
  expect(moves.map(move => move.role).sort()).toEqual(["owner", "reviewer"]);
  for (const move of moves) expect(["claude", "kimi"]).not.toContain(move.to);
});

test("#1810 AC3 two instances of one kind get their own home in the one variable their kind reads, and an instance with no account gets nothing", () => {
  const accounts = { alpha: { kind: "codex", home: "/x/codex-alpha" }, beta: { kind: "codex", home: "/x/codex-beta" }, team: { kind: "claude", home: "/x/claude-team" }, solo: { kind: "claude", home: "/x/claude-solo" } };
  const codexVar = definitionOf("codex")!.session.configDirEnv, claudeVar = definitionOf("claude")!.session.configDirEnv;
  expect(codexVar).toBe("CODEX_HOME");
  expect(claudeVar).toBe("CLAUDE_CONFIG_DIR");
  expect(instanceAccountEnv("alpha", accounts, codexVar)).toEqual({ CODEX_HOME: "/x/codex-alpha" });
  expect(instanceAccountEnv("beta", accounts, codexVar)).toEqual({ CODEX_HOME: "/x/codex-beta" });
  expect(instanceAccountEnv("team", accounts, claudeVar)).toEqual({ CLAUDE_CONFIG_DIR: "/x/claude-team" });
  expect(instanceAccountEnv("solo", accounts, claudeVar)).toEqual({ CLAUDE_CONFIG_DIR: "/x/claude-solo" });
  expect(instanceAccountEnv(undefined, accounts, codexVar)).toBeUndefined();
  expect(instanceAccountEnv("ghost", accounts, codexVar)).toBeUndefined();
  expect(instanceAccountEnv("alpha", accounts, undefined)).toBeUndefined();
});

import { accountKeyFor } from "../src/hub/accounts.ts";
test("#1810 AC3 a headless instance with account work is keyed <kind>:work and a pause of the default key never reaches it", () => {
  // The daemon's accountOf: the registry's budget account for a builtin id, the declared kind for an instance id, the label from the session home or the instance's `account`.
  const declared: Record<string, { kind: string; account?: string }> = { "codex-2": { kind: "codex", account: "work" }, "codex-3": { kind: "codex" } };
  const keyFor = (peer: string): string => accountKeyFor(peer, peer === "codex" ? "codex" : undefined, declared[peer]?.kind, declared[peer]?.account);
  expect(keyFor("codex")).toBe("codex");          // today's key: AC1
  expect(keyFor("codex-2")).toBe("codex:work");
  expect(keyFor("codex-3")).toBe("codex-3");      // an instance with no account keeps its own id: AC1
  expect(keyFor("codex:work")).toBe("codex:work"); // a key resolves to itself
  const dir = mkdtempSync(join(tmpdir(), "ahub-accounts-instance-key-"));
  const budget = new Budget(join(dir, "hub.db"), DEFAULT_BUDGET, { pause() {}, resume() {}, requestCheckpoint: async () => undefined, platformContext: async () => undefined,
    attached: () => false, canHandOff: () => false, handoff: async () => [], resumed() {}, notify() {}, account: keyFor });
  try {
    budget.report("codex", [{ id: "5h", used: 1, source: "fixture", resetsAt: Date.now() + 600_000 }], true);
    expect(budget.record("codex")).toBeDefined();
    expect(budget.record("codex-2")).toBeUndefined();   // the default account's pause does not reach the work account's instance
    budget.report("codex:work", [{ id: "5h", used: 1, source: "fixture", resetsAt: Date.now() + 600_000 }], true);
    expect(budget.record("codex-2")).toBeDefined();
  } finally { budget.close(); rmSync(dir, { recursive: true, force: true }); }
});
