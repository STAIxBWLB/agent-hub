import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ADAPTERS } from "../src/adapters/registry.ts";
import { ControlClient } from "../src/hub/control-client.ts";
import { ControlWriteTelemetry } from "../src/hub/control-write-trace.ts";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";
import { realPath } from "../src/hub/project.ts";
import { isolatedRoot, observeProject, offlineDaemon } from "../scripts/benchmarks/loop-stalls-background.ts";
import * as replay from "../scripts/benchmarks/loop-stalls-2287.ts";
import { accepted, loggedStalls, MissedControl, missingControls, missingLeaseControls, outcome, type Drive, type LeasePass } from "../scripts/benchmarks/loop-stalls-roadmap.ts";
import { gitProject } from "./fakes/git-project.ts";

const drives = (rows: [label: string, calls: number][], fresh = 0): Drive[] =>
  rows.map(([label, n]) => ({ label, wallMs: 1, calls: n, spanMs: Array<number>(n).fill(1), fresh: Array<number>(n).fill(fresh) }));
const specDrives: [string, number][] = [["other-view-poll", 0], ["roadmap-poll", 1], ["roadmap-poll", 1], ["roadmap-poll", 1],
  ["roadmap-edit", 1], ["sweep-first", 1], ["sweep-after-commit", 1], ["sweep-unchanged", 0], ["roadmap-unplaced", 2]];
const cell = (rows = drives(specDrives, 13), shown = [13, 13, 13]) => ({ drives: rows, shown });

test("#2287 a spec cell counts only when every caller ran the check as often as expected", () => {
  expect(missingControls(13, cell())).toEqual([]);
  for (const [at, [label, n]] of specDrives.entries()) {
    const changed = specDrives.map((row, i): [string, number] => i === at ? [label, n ? n - 1 : 1] : row);
    expect(missingControls(13, cell(drives(changed, 13)))).toHaveLength(1);
    expect(missingControls(13, cell(drives(specDrives.filter((_, i) => i !== at), 13))).length).toBeGreaterThan(0);
  }
  expect(missingControls(13, cell([...drives(specDrives, 13), ...drives([["roadmap-poll", 1]], 13)]))).toHaveLength(1);
});

test("#2287 one check that failed or read fewer specs refuses the cell, whichever caller ran it", () => {
  for (const [at, [label, n]] of specDrives.entries()) if (n) {
    const rows = drives(specDrives, 13).map((row, i) => i === at ? { ...row, fresh: [0, ...row.fresh.slice(1)] } : row);
    const good = Array<number>(n).fill(13);
    expect(missingControls(13, cell(rows))).toEqual([`drive ${at + 1}: expected ${label} ${n} reads, fresh ${good.join(",")}; got ${label} ${n} reads, fresh ${[0, ...good.slice(1)].join(",")}`]);
  }
  // An early poll that showed no fresh specs is not hidden by a later good one.
  for (const shown of [[0, 13, 13], [13, 0, 13], [13, 13, 0], [13, 13], []]) expect(missingControls(13, cell(undefined, shown))).toHaveLength(1);
});

test("#2287 every ready renewal moves the leases and every unavailable one leaves them", () => {
  const ready: LeasePass = { state: "ready", before: 0, after: 8 }, unavailable: LeasePass = { state: "unavailable", before: 0, after: 0 };
  const passes = [ready, ready, ready, unavailable, unavailable, unavailable];
  const good = { drives: drives(passes.map(() => ["renew", 1])), passes };
  expect(missingLeaseControls(good)).toEqual([]);
  expect(missingLeaseControls({ ...good, drives: good.drives.slice(1) })).toHaveLength(1);
  const bad = [{ ...ready, after: 7 }, { ...ready, before: 8 }, { ...ready, state: "unavailable" }, { ...unavailable, state: "ready" }, { ...unavailable, after: 8 },
    { ...unavailable, state: "undefined" }, { ...unavailable, state: "no status reply" }, { ...unavailable, state: "disabled" }];
  for (const at of passes.keys()) for (const pass of bad)
    expect(missingLeaseControls({ ...good, passes: passes.map((row, i) => i === at ? pass : row) })).toHaveLength(1);
});

test("#2287 a replay child refuses to run outside its own disposable home", () => {
  expect(() => isolatedRoot()).toThrow("child isolation");
});

test("#2287 a logged startup delay that no span covers fails the report", () => {
  let clock = 0;
  const telemetry = new ControlWriteTelemetry({ emit: () => {}, now: () => clock });
  const read = observeProject(telemetry, "A", replay);
  telemetry.sample();
  clock += 1_200;
  telemetry.sample();
  telemetry.observe("spec-check", () => true, () => { clock += 1_200; });
  telemetry.sample();
  telemetry.stop();
  const { events, lost } = loggedStalls(read());
  expect(events.map(event => event.names)).toEqual([[], ["background:spec-check"]]);
  const check = replay.checkReport({ schema: replay.REPORT_SCHEMA, case: "roadmap", events, lostEvents: lost });
  expect(check).toMatchObject({ status: "fail", failing: [{ id: events[0]!.id }] });
});

test("#2287 a control that fails inside a child reaches the person with the next step", async () => {
  const got = await outcome(async (): Promise<{ shown: number[] }> => { throw new MissedControl("the hub refused the roadmap edit"); });
  expect(JSON.parse(JSON.stringify(got))).toEqual({ missed: "the hub refused the roadmap edit" });
  expect(() => accepted("specs-small", got, () => [])).toThrow("specs-small missed a control, so its times are not reported: the hub refused the roadmap edit. Inspect that caller in src/hub");
  expect(() => accepted("specs-small", { shown: [] }, () => ["drive 1"])).toThrow("not reported: drive 1.");
  expect(accepted("specs-small", { shown: [1] }, () => [])).toEqual({ shown: [1] });
  await expect(outcome(async () => { throw new Error("private detail"); })).rejects.toThrow("private detail");
});

test("#2287 the unplaced list names both of its spec reads in the daemon log", async () => {
  const root = realPath(mkdtempSync(join(tmpdir(), "roadmap-spans-"))), stateDir = join(root, ".agenthub/state");
  gitProject(root);
  mkdirSync(stateDir, { recursive: true }); mkdirSync(join(root, "docs/specs"), { recursive: true });
  writeFileSync(join(root, "docs/specs/one.md"), "---\nid: one\ntype: module\ntitle: One\nstatus: active\n---\n\nSynthetic.\n");
  const seen: unknown[] = [], observe = ControlWriteTelemetry.prototype.observe;
  ControlWriteTelemetry.prototype.observe = function (phase, guard, work, visible) {
    const value = observe.call(this, phase, guard, work, visible);
    if (phase === "spec-check") seen.push(Object.keys(value as object));
    return value as never;
  };
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined, person: ControlClient | undefined;
  try {
    const { options, config } = offlineDaemon(DEFAULT_CONFIG, ADAPTERS.map(row => row.kind));
    daemon = await startDaemon({ ...options, cwd: root, stateDir, projectId: "roadmap-spans", agentDrift: false, roadmapGh: async () => ({ code: 0, stdout: "[]" }), mergeReadbackTrigger: () => () => {},
      config: { ...config, roles: {}, specs: { ...DEFAULT_CONFIG.specs, enabled: true }, memory: { ...DEFAULT_CONFIG.memory, native: false, enabled: false } } });
    person = await ControlClient.connect(stateDir, { role: "console", projectRoot: root });
    seen.length = 0;
    const reply = await person.request({ t: "task", op: "hub_roadmap_unplaced", args: { repo: "example/repo" } });
    expect(reply.ok, String(reply.error)).toBe(true);
    expect(reply.text).toContain('"one"');
    expect(seen).toEqual([expect.arrayContaining(["specs"]), expect.arrayContaining(["freshness"])]);
  } finally {
    ControlWriteTelemetry.prototype.observe = observe;
    person?.close(); await daemon?.stop(); rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
