import { afterEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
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
