import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { BasePeer } from "../src/hub/peers.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { Tasks } from "../src/hub/tasks.ts";
import type { Envelope } from "../src/hub/envelope.ts";

// #2002 S5: the overlap notice is for a real collision. The append-only changelog is not one, so two tasks that share only CHANGELOG.md send no
// notice to either owner, while a shared source path (or a shared symbol) still does.
class OverlapPeer extends BasePeer {
  async deliver(_envs: Envelope[]) {}
  async start() { this.setState("idle"); }
  async stop() { this.setState("offline"); }
}
const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

async function rig() {
  const dir = mkdtempSync(join(tmpdir(), "ahub-overlap-2002-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const bus = new Bus({ batchMs: 0 }), board = new Board(join(dir, "hub.db"));
  cleanup.push(() => { bus.closeJournal(); board.close(); });
  for (const id of ["claude", "codex", "kimi"]) { const peer = new OverlapPeer(id); bus.add(peer); await peer.start(); }
  const told: string[] = [], notices: string[] = [];
  const tasks = new Tasks({
    board, bus, cwd: dir, project: "agent-hub", routing: () => loadRouting(dir), wipLimit: () => 5,
    notify: line => notices.push(line), tell: (peer, line) => told.push(`${peer}|${line}`),
    capabilities: () => ({ claude: { tests: true, spec: true, network: true, worktree: true }, codex: { tests: true, spec: true, network: true, worktree: true }, kimi: { tests: true, spec: true, network: true, worktree: true } }),
  });
  return { tasks, told, notices };
}

test("#2002 S5 two tasks that share only CHANGELOG.md send no overlap notice", async () => {
  const { tasks, told, notices } = await rig();
  await tasks.propose("kimi", { title: "hub refactor", class: "implement", owner: "kimi", refs: { paths: ["CHANGELOG.md", "src/hub/bus.ts"] } });
  const second = await tasks.propose("codex", { title: "another change", class: "implement", owner: "codex", refs: { paths: ["CHANGELOG.md"] } });
  expect(tasks.overlaps(second, false)).toBe(""); // the newcomer's answer names nobody
  expect(told).toEqual([]); // and the earlier owner is not told
  expect(notices.filter(line => line.includes("overlaps"))).toEqual([]);
});

test("#2002 S5 a shared source path beside CHANGELOG.md still sends the notice, and so does a shared symbol", async () => {
  const { tasks, told } = await rig();
  await tasks.propose("kimi", { title: "hub refactor", class: "implement", owner: "kimi", refs: { paths: ["CHANGELOG.md", "src/hub/bus.ts"] } });
  const second = await tasks.propose("codex", { title: "bus change", class: "implement", owner: "codex", refs: { paths: ["CHANGELOG.md", "src/hub/bus.ts"] } });
  expect(tasks.overlaps(second, false)).toContain("src/hub/bus.ts");
  expect(told).toHaveLength(1);
  // A symbol collision alone is a collision too, whatever the paths say.
  await tasks.propose("kimi", { title: "symbols", class: "implement", owner: "kimi", plan: { paths: ["highway/road.ts"], symbols: ["Bus.publish"] } } as never);
  const fourth = await tasks.propose("codex", { title: "same symbol", class: "implement", owner: "codex", refs: { paths: ["CHANGELOG.md"] }, plan: { paths: ["highway/road2.ts"], symbols: ["Bus.publish"] } } as never);
  expect(tasks.overlaps(fourth, false)).toContain("symbol Bus.publish");
});
