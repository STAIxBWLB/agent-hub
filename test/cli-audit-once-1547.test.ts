import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROTOCOL, DAEMON_FEATURES } from "../src/hub/control-client.ts";
import { processSignature } from "../src/pi/process-signature.ts";
import { realPath } from "../src/hub/project.ts";
import { drainCliAudits, recordCliAudit } from "../src/cli/identity-audit.ts";
import { createDaemonAuditRuntime } from "../src/hub/daemon-audit-runtime.ts";
import { runCliAsCodex10s as run } from "./helpers/cli-rig.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
function fixture(reply: Record<string, unknown>) {
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-audit-once-"))), stateDir = join(root, ".agenthub/state");
  mkdirSync(stateDir, { recursive: true }); mkdirSync(join(root, "home"));
  writeFileSync(join(root, ".agenthub/config.json"), "{}");
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request, server) => server.upgrade(request) ? undefined : new Response("fixture"), websocket: {
    message(socket, value) {
      const message = JSON.parse(String(value));
      const send = (r: Record<string, unknown>) => socket.send(JSON.stringify({ rid: message.rid, ...r }));
      if (message.t === "hello") { send({ t: "welcome", ok: true, cwd: root, projectId: "fixture", instanceId: "fixture", protocol: PROTOCOL, features: DAEMON_FEATURES }); return; }
      if (message.t === "task") { send(reply); return; }
      send({ ok: false, error: "unexpected fixture request" });
    },
  } });
  cleanup.push(() => server.stop(true));
  writeFileSync(join(stateDir, "control-token"), "fixture-token");
  writeFileSync(join(stateDir, "status.json"), JSON.stringify({ cwd: root, projectId: "fixture", instanceId: "fixture", controlPort: server.port, protocol: PROTOCOL, features: DAEMON_FEATURES, pid: process.pid, pidSignature: processSignature(process.pid) }));
  return { root, stateDir };
}
const outcomes = (stateDir: string) => drainCliAudits(stateDir).map((a) => a.outcome);

test("a domain error from the daemon leaves exactly one audit outcome, run, never refused (#1547)", async () => {
  const f = fixture({ ok: false, authorityRefused: false, error: "no task #99" });
  const result = await run(f.root, ["task", "show", "99"]);
  expect(result.code).not.toBe(0);
  expect(outcomes(f.stateDir)).toEqual(["run"]);
}, 20_000);

test("an authority refusal from the daemon is audited as refused; the up-front run record stays, so it is two records (#1547)", async () => {
  const f = fixture({ ok: false, authorityRefused: true, error: "planning requires a person or configured planner role" });
  const result = await run(f.root, ["task", "show", "99"]);
  expect(result.code).not.toBe(0);
  expect(outcomes(f.stateDir).sort()).toEqual(["refused", "run"]); // the up-front run audit is unchanged; drain order is by file name, not time
}, 20_000);

test("an agent_cli outbox row carries the open turn only when it began by the audit timestamp", () => {
  for (const startedBefore of [true, false]) {
    const f = fixture({});
    recordCliAudit(f.stateDir, "codex", "status", "run");
    const name = readdirSync(join(f.stateDir, "cli-audit"))[0]!;
    const row = JSON.parse(readFileSync(join(f.stateDir, "cli-audit", name), "utf8")) as { at: number };
    const events: import("../src/hub/events.ts").HubEvent[] = [];
    const runtime = createDaemonAuditRuntime({
      event: event => { events.push(event); return true; },
      notify: () => {},
      openTurn: () => ({ id: startedBefore ? "codex#prior.1" : "codex#later.1", startedAt: row.at + (startedBefore ? -1 : 1) }),
      opts: { stateDir: f.stateDir } as import("../src/hub/daemon.ts").DaemonOptions,
      taskAttribution: () => ({ task: 7, attribution: "single_open", turn: "wrong-drain-time-turn" }),
    });
    runtime.drainCliAuditsNow();
    const audit = events.find(event => event.type === "agent_cli");
    expect(audit?.type).toBe("agent_cli");
    if (audit?.type === "agent_cli") {
      if (startedBefore) expect(audit.turn).toBe("codex#prior.1");
      else expect(audit).not.toHaveProperty("turn");
      expect(audit.turn).not.toBe("wrong-drain-time-turn");
    }
  }
});

test("a lost person-step receipt names the failure and recovery without leaking paths or inviting a retry", () => {
  const { stateDir } = fixture({});
  writeFileSync(join(stateDir, "cli-audit"), "blocked");
  const child = Bun.spawnSync([process.execPath, "-e", 'import { recordPersonOpAudit } from "./src/cli/identity-audit.ts"; recordPersonOpAudit(process.env.AUDIT_FIXTURE, "restart", "user");'],
    { cwd: join(import.meta.dir, ".."), env: { ...process.env, AUDIT_FIXTURE: stateDir } });
  const warning = child.stderr.toString();
  expect(child.exitCode).toBe(0);
  expect(warning).toContain("EEXIST");
  expect(warning).toContain("cli-audit");
  expect(warning).toContain("do not repeat");
  expect(warning).not.toContain(stateDir);
});
