import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeImplementerPeer } from "../src/adapters/claude-implementer.ts";
import { LocalPeer } from "../src/adapters/local-worker.ts";
import { PiPeer } from "../src/adapters/pi.ts";
import { ReviewerPrintPeer } from "../src/adapters/reviewer-print.ts";
import { recordCliAudit } from "../src/cli/identity-audit.ts";
import { attribute } from "../src/hub/attribution.ts";
import type { Task } from "../src/hub/board.ts";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";
import { profileEventValid } from "../src/hub/dogfood-profile.ts";
import { HUB, newEnvelope, USER, type Envelope } from "../src/hub/envelope.ts";
import { readEvents } from "../src/hub/events.ts";
import { operationalView } from "../src/hub/operational-view.ts";
import type { PeerAdapter } from "../src/hub/peers.ts";
import { personTask } from "../src/hub/person-figures.ts";
import { buildResearchQuality } from "../src/hub/research-quality.ts";
import { launchHintTask, turnAttribution } from "../src/hub/turn-attribution.ts";
import { OmniRoute } from "../src/omniroute/client.ts";
import { startFakeModelServer } from "./fakes/model-server.ts";
import { untilExpectTries500Sleep10P1 as until } from "./helpers/until.ts";

const chat = () => newEnvelope(USER, "fixture");
const review = (task: string) => newEnvelope(HUB, "review", { kind: "review", refs: { task, commit: "a".repeat(40), reviewRevision: "7" } });

test("#1732 a validated launch beats open-board guesses and yields to delivery", () => {
  expect(attribute(9, [3], 7)).toEqual({ task: 9, attribution: "delivery" });
  for (const open of [[], [3], [3, 4]]) expect(attribute(undefined, open, 7)).toEqual({ task: 7, attribution: "launch_env" });
  for (const task of [0, -1, NaN, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    expect(attribute(undefined, [3], task)).toEqual({ task: 3, attribution: "single_open" });
    expect(launchHintTask({ task })).toBeUndefined();
  }
  expect(launchHintTask({ task: 7, private: true, cloud: true })).toBeUndefined();
  for (const envs of [[review("7"), review("8")], [review("7"), review("bad")], [review("8")]]) {
    expect(launchHintTask(turnAttribution(envs, { task: 7 }))).toBeUndefined();
  }
});

test("#1732 launch events count in task and quality reports and retain privacy checks", () => {
  const fields = { v: 1, at: "2026-01-02T12:00:00Z", peer: "local", task: 7, turn: "local#abc.1", attribution: "launch_env" as const };
  const tokens = { ...fields, type: "tokens" as const, n: 3 };
  expect(buildResearchQuality([], [tokens, { ...tokens, n: 1, task: 8, attribution: "delivery" }]).tokenAttribution.share.launch_env).toBe(0.75);
  expect(personTask({ ...fields, type: "question", set: "q", event: "asked" })).toBe(7);
  expect(profileEventValid(tokens)).toBe(true);
  expect(profileEventValid({ ...tokens, task: undefined })).toBe(false);
  const view = operationalView({ tasks: [{ id: 7, title: "fixture" } as Task], isPii: () => false, publicView: task => ({ title: task.title }), publicMetadataText: () => true, redact: value => value });
  expect(view.event(tokens)).toEqual(tokens);
  expect(view.event({ ...tokens, pii: true })).toEqual({ type: "withheld" });
});

async function atBusy(peer: PeerAdapter, envs: Envelope[]) {
  const seen: (number | undefined)[] = [];
  peer.onState = state => { if (state === "busy") seen.push(peer.launchHintTask); };
  await peer.deliver(envs);
  await until(() => peer.state === "idle");
  expect(peer.launchHintTask).toBeUndefined();
  return seen;
}

test("#1732 Claude chat, print review and local policy expose only a unique hint at busy", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "ahub-hint-")), log = join(cwd, "calls.jsonl");
  const fake = (name: string) => join(import.meta.dir, "fakes", name);
  let allowed = true;
  const worker = new ClaudeImplementerPeer("claude-worker", {
    cwd, stateDir: cwd, projectRoot: cwd, instanceId: "fixture", server: join(cwd, "server.js"), factsHook: join(cwd, "hook.ts"),
    systemPrompt: "fixture", watchdogMs: 5000, command: [process.execPath, fake("fake-claude-implementer.ts"), log, "success"],
    admit: () => true, chatTask: () => 7, taskHintAllowed: () => allowed, prove: async () => () => true,
  });
  const reviewer = new ReviewerPrintPeer("fixture-review", {
    cwd, mcpConfig: "{}", systemPrompt: "role", watchdogMs: 5000, verdictSince: () => true,
    backend: { id: "fixture", prepare: async ctx => ({
      command: [process.execPath, fake("fake-reviewer-print.ts"), log], args: ["--fresh", ctx.sessionId, "--mcp", ctx.mcpConfig],
      isolation: { backend: "fixture", version: "test", binary: process.execPath, profile: "fixture", readOnly: true, strictMcp: true, ephemeral: true, evidence: ["fixture only"] },
    }) },
  });
  const key = join(cwd, "key");
  writeFileSync(key, "fake-test-key");
  const model = startFakeModelServer({ script: () => ({ content: "done" }) });
  const local = new LocalPeer("local", { cwd, omni: new OmniRoute({ urls: [model.url], access_hosts: [], api_key_file: key }, () => {}),
    fixedModel: "vllm/fixed", tools: { deny: [], permit: async () => false }, turnPolicy: () => ({ task: "7", pii: false }) });
  try {
    await worker.start();
    expect(await atBusy(worker, [chat()])).toEqual([7]);
    allowed = false;
    expect(await atBusy(worker, [chat()])).toEqual([undefined]);
    await reviewer.start();
    expect(await atBusy(reviewer, [review("7")])).toEqual([7]);
    expect(await atBusy(reviewer, [review("7"), review("8")])).toEqual([undefined]);
    await local.start();
    expect(await atBusy(local, [chat()])).toEqual([7]);
    expect(await atBusy(local, [review("7"), review("8")])).toEqual([undefined]);
  } finally {
    await worker.stop(); await reviewer.stop(); await local.stop(); model.stop();
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("#1732 local policy failure reports failed_safe before accepting input or calling a model", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "ahub-policy-")), key = join(cwd, "key");
  writeFileSync(key, "fake-test-key");
  const model = startFakeModelServer({ script: () => ({ content: "done" }) });
  const receipts: string[] = [];
  let fail = true, inputs = 0;
  const local = new LocalPeer("local", { cwd, omni: new OmniRoute({ urls: [model.url], access_hosts: [], api_key_file: key }, () => {}),
    fixedModel: "vllm/fixed", tools: { deny: [], permit: async () => false }, beforeInput: () => { inputs++; },
    turnPolicy: () => { if (fail) throw new Error("private board detail"); return { task: "7", pii: false }; } });
  local.onDelivery = receipt => receipts.push(receipt.state);
  try {
    await local.start();
    await expect(local.deliver([review("7")], "first")).rejects.toThrow("turn policy unavailable");
    expect(receipts).toEqual(["failed_safe"]);
    expect(local.state).toBe("idle");
    expect(local.launchHintTask).toBeUndefined();
    expect(model.requests).toHaveLength(0);
    expect(inputs).toBe(0);
    fail = false;
    await local.deliver([chat()], "next");
    await until(() => local.state === "idle");
    expect(inputs).toBe(1);
    expect(receipts).toEqual(["failed_safe", "accepted", "completed"]);
  } finally { await local.stop(); model.stop(); rmSync(cwd, { recursive: true, force: true }); }
});

test("#1732 Pi dispatch snapshots the hint before its first tool and keeps the same basis to turn_end", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "ahub-hint-pi-")), stateDir = join(cwd, "state");
  const daemon = await startDaemon({ cwd, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, configWatch: false,
    config: { ...DEFAULT_CONFIG, batch_ms: 0, memory: { ...DEFAULT_CONFIG.memory, enabled: false, native: false },
      snapshots: { enabled: false, keep: 20 }, inference: { ...DEFAULT_CONFIG.inference, enabled: false },
      pi: { ...DEFAULT_CONFIG.pi, enabled: false, auto_start: false }, mlx: { ...DEFAULT_CONFIG.mlx, enabled: false } } });
  let hint: number | undefined = 7;
  let staleHint = false;
  const peer = new PiPeer("pi", { cwd, stateDir, mode: "headless", backend: "dgx", cmd: [process.execPath, join(import.meta.dir, "fakes/pi-rpc.ts")],
    relay: { url: "http://127.0.0.1:9/v1", token: "fixture", models: [{ id: "dgx/coding" }] }, tools: [], executeTool: async () => "ok",
    launchAttribution: envs => staleHint ? { task: 7 } : turnAttribution(envs, { task: hint }) });
  const events = () => readEvents(join(stateDir, "events.jsonl"));
  try {
    daemon.bus.add(peer); await peer.start();
    const finish = async () => {
      const env = peer.tuiLaunch!.env;
      for (const type of ["agent_end", "agent_settled"]) {
        const result = await fetch(env.AGENTHUB_PI_BRIDGE_URL + "/event", { method: "POST", body: JSON.stringify({ type, text: "done" }),
          headers: { authorization: "Bearer " + env.AGENTHUB_PI_BRIDGE_TOKEN, "content-type": "application/json" } });
        expect(result.ok).toBe(true);
      }
      await until(() => peer.state === "idle");
    };
    const dispatch = async () => {
      daemon.bus.publish(newEnvelope(USER, "fixture", { to: ["pi"] }));
      await until(() => peer.state === "busy");
    };
    const beforeLaunch = Date.now() - 1;
    await dispatch();
    expect(peer.launchHintTask).toBe(7);
    hint = undefined;
    const start = events().find(e => e.type === "turn_start" && e.peer === "pi");
    if (start?.type !== "turn_start") throw new Error("missing turn_start");
    recordCliAudit(stateDir, "pi", "status", "run");
    // Still inside the audit freshness bound, but written before this launch.
    const id = crypto.randomUUID();
    writeFileSync(join(stateDir, "cli-audit", id + ".json"), JSON.stringify({
      v: 1, id, at: beforeLaunch, peer: "pi", command: "status", outcome: "refused",
    }));
    const audits = () => events().filter(e => e.type === "agent_cli" && e.peer === "pi");
    await until(() => audits().length === 2);
    const expected = { peer: "pi", turn: start.turn, task: 7, attribution: "launch_env" };
    expect(audits().find(e => e.type === "agent_cli" && !e.refused)).toMatchObject(expected);
    const stale = audits().find(e => e.type === "agent_cli" && e.refused);
    expect(stale).toMatchObject({ attribution: "unattributed" });
    expect(stale).not.toHaveProperty("task");
    expect(stale).not.toHaveProperty("turn");
    await finish();
    expect(events().find(e => e.type === "turn_end" && e.peer === "pi")).toMatchObject(expected);
    await dispatch(); await finish();
    expect(events().findLast(e => e.type === "turn_end" && e.peer === "pi")).toMatchObject({ attribution: "unattributed" });
    // Even an adapter that offers a hint for malformed originals cannot bypass the daemon fence.
    staleHint = true;
    daemon.bus.publish(newEnvelope(USER, "fixture", { to: ["pi"], refs: { task: "malformed" } }));
    await until(() => peer.state === "busy");
    expect(peer.launchHintTask).toBe(7);
    await finish();
    expect(events().findLast(e => e.type === "turn_end" && e.peer === "pi")).toMatchObject({ attribution: "unattributed" });
  } finally {
    await peer.stop(); await daemon.stop(); rmSync(cwd, { recursive: true, force: true });
  }
}, 15_000);
