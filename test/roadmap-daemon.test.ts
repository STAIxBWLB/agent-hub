import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { roadmapDaemonRig } from "./helpers/roadmap-daemon-rig.ts";
const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const roadmapFixture = roadmapDaemonRig(cleanup);
const fixture = () => roadmapFixture({ prefix: "ahub-roadmap-daemon-", projectId: "roadmap-fixture", opTimeoutMs: 2000, columns: "80", cliTimeoutMs: 10_000 });
const fields = { title: "Roadmap acceptance", outcome: "Coherent roadmap", horizon: "now", order: 0 };

test("real roadmap control ops preserve caller authority, CAS, reply unknown ops and hide private tasks", async () => {
  const f = await fixture();
  const created = await f.op(f.planner, "hub_roadmap_edit", { op: "new", fields });
  expect(created.ok).toBe(true);
  const milestone = JSON.parse(created.text);
  const second = await f.op(f.conductor, "hub_roadmap_edit", { op: "new", fields: { ...fields, title: "Conductor outcome" } });
  expect(second.ok).toBe(true);
  const denied = await f.op(f.ordinary, "hub_roadmap_edit", { op: "new", fields });
  expect(denied.ok).toBe(false); expect(String(denied.error)).toMatch(/planner|conductor|person/);
  const edited = await f.op(f.planner, "hub_roadmap_edit", { op: "edit", id: milestone.id, revision: milestone.revision, fields: { title: "Edited milestone" } });
  expect(edited.ok).toBe(true);
  const stale = await f.op(f.planner, "hub_roadmap_edit", { op: "edit", id: milestone.id, revision: milestone.revision, fields: { title: "Stale mutation" } });
  expect(stale.ok).toBe(false); expect(String(stale.error)).toContain("revision");
  for (const args of [{ op: "future", id: milestone.id }, { op: "order", id: milestone.id, order: 1, unknown: true }]) {
    const reply = await f.op(f.person, "hub_roadmap_edit", args);
    expect(reply.ok).toBe(false); expect(String(reply.error)).toMatch(/unknown|invalid/); expect(String(reply.error)).toMatch(/roadmap|console/);
  }
  const unknown = await f.op(f.person, "hub_roadmap_future", {});
  expect(unknown.ok).toBe(false);
  expect(unknown.rid).toBeGreaterThan(0); expect(String(unknown.error)).toContain("unknown roadmap operation");
  const imported = f.board.propose("user", { title: "Inherited task", class: "plan", external: { provider: "github", repo: "example/repo", issue: 42, url: "https://github.com/example/repo/issues/42" } });
  const privateTask = f.board.propose("user", { title: "ROADMAP_DAEMON_PRIVATE_CANARY", detail: "ROADMAP_DAEMON_SECRET_DETAIL", class: "plan", signals: ["pii_path"] });
  expect((await f.op(f.planner, "hub_roadmap_edit", { op: "link", id: milestone.id, kind: "issue", ref: "example/repo#42" })).ok).toBe(true);
  expect((await f.op(f.person, "hub_roadmap_edit", { op: "link", id: milestone.id, kind: "task", ref: String(privateTask.id) })).ok).toBe(true);
  const shown = await f.op(f.ordinary, "hub_roadmap_show", { id: milestone.id });
  expect(shown.ok).toBe(true);
  const view = JSON.parse(shown.text);
  expect(view.title).toBe("Edited milestone");
  expect(view.tasks.map((task: { id: number }) => task.id)).toEqual([imported.id]);
  expect(view.tasks[0].placement).toEqual({ rule: "source-issue", issue: "example/repo#42" });
  expect(view.withheld).toBe(1);
  expect(view.links.some((link: { kind: string }) => link.kind === "task")).toBe(false);
  expect(shown.text).not.toContain("ROADMAP_DAEMON_PRIVATE_CANARY");
  const listed = await f.op(f.ordinary, "hub_roadmap_list", {});
  expect(listed.ok).toBe(true); expect(JSON.parse(listed.text).milestones).toHaveLength(2);
  expect(listed.text).not.toContain("ROADMAP_DAEMON_");
  for (const file of ["hub.log", "events.jsonl"]) if (existsSync(join(f.stateDir, file))) {
    expect(readFileSync(join(f.stateDir, file), "utf8")).not.toContain("ROADMAP_DAEMON_");
  }
}, 20_000);

test("real CLI defaults to human output, offers explicit JSON and blocks agent/delegated final-state writes", async () => {
  const f = await fixture();
  const created = await f.cli(["roadmap", "new", "--title", "CLI milestone", "--outcome", "Ready for review"]);
  expect(created.code, created.err).toBe(0);
  expect(created.out).toContain("CLI milestone"); expect(() => JSON.parse(created.out)).toThrow();
  const initial = await f.op(f.person, "hub_roadmap_list", {}), list = JSON.parse(initial.text).milestones;
  expect(list).toHaveLength(1); const id = String(list[0].id);
  const human = await f.cli(["roadmap", "show", id]);
  expect(human.code, human.err).toBe(0); expect(human.out).toContain("Milestone"); expect(human.out).toContain("CLI milestone");
  const machine = await f.cli(["roadmap", "show", id, "--json"]);
  expect(machine.code, machine.err).toBe(0); expect(JSON.parse(machine.out).title).toBe("CLI milestone");
  const agent = await f.cli(["roadmap", "list", "--json"], { AGENTHUB_PEER_ID: "codex" });
  expect(agent.code, agent.err).toBe(0); expect(JSON.parse(agent.out).milestones).toHaveLength(1);
  const final = await f.cli(["roadmap", "state", id, "done"], { AGENTHUB_PEER_ID: "codex" });
  expect(final.code).not.toBe(0); expect(final.err).toMatch(/person|console/);
  const delegated = await f.cli(["--live-test", "roadmap", "state", id, "done"], { AGENTHUB_PEER_ID: "codex" });
  expect(delegated.code).not.toBe(0); expect(delegated.err).toMatch(/person|console/);
  expect(f.board.milestone(Number(id))?.state).toBe("proposed");
  const invalid = await f.cli(["roadmap", "edit", id, "--revision", "0", "--title", "Must not save", "--unknown"]);
  expect(invalid.code).not.toBe(0); expect(f.board.milestone(Number(id))?.title).toBe("CLI milestone");
  for (const operands of [["future"], ["edit", id, "--revision", "0"], ["link", id, "unknown", "ref"]]) {
    const refused = await f.cli(["roadmap", ...operands], { AGENTHUB_PEER_ID: "codex" });
    expect(refused.code).not.toBe(0); expect(refused.err).toContain("see ahub help roadmap");
  }
}, 20_000);
