import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realPath } from "../src/hub/project.ts";
import { ControlClient, PROTOCOL } from "../src/hub/control-client.ts";
import { drainCliAudits, recordCliAudit } from "../src/cli/identity-audit.ts";
import { drainCliAudits as legacyDrain } from "./fakes/legacy-cli-audit.ts";
import { createOperation, planFingerprint, type UpgradePlan } from "../src/cli/upgrade.ts";
import { runCompanionCli } from "./helpers/cli-rig.ts";

test("#410 real legacy consumer deletes an unknown delegated outcome", () => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-old-audit-"));
  try {
    recordCliAudit(dir, "codex", "permission", "delegated");
    expect(readdirSync(join(dir, "cli-audit"))).toHaveLength(1);
    expect(legacyDrain(dir)).toEqual([]);
    expect(readdirSync(join(dir, "cli-audit"))).toEqual([]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("#410 helper-module connections cannot bypass an invocation's authenticated instance pin", async () => {
  const state = mkdtempSync(join(tmpdir(), "ahub-instance-pin-"));
  let instanceId = "original";
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0,
    fetch(req, server) { if (server.upgrade(req)) return; return new Response("no"); },
    websocket: { message(ws, raw) { const msg = JSON.parse(String(raw)); ws.send(JSON.stringify({ rid: msg.rid, t: "welcome", instanceId })); } },
  });
  const manifest = () => writeFileSync(join(state, "status.json"), JSON.stringify({ controlPort: server.port, protocol: PROTOCOL, instanceId }));
  manifest(); writeFileSync(join(state, "control-token"), "fixture-token");
  const original = await ControlClient.connect(state, { role: "console" });
  const release = ControlClient.pinInstance(state, original.instanceId!);
  try {
    instanceId = "replacement"; manifest();
    await expect(ControlClient.connect(state, { role: "console" })).rejects.toThrow("audit consumer changed");
    await expect(ControlClient.connect(state, { role: "console", instanceId: "replacement" })).rejects.toThrow("audit consumer changed");
    release();
    const replacement = await ControlClient.connect(state, { role: "console" });
    expect(replacement.instanceId).toBe("replacement");
    replacement.close();
  } finally { release(); original.close(); server.stop(true); rmSync(state, { recursive: true, force: true }); }
});

for (const mode of ["legacy", "retained", "unacknowledged"] as const) test(`#410 authenticated audit consumer ${mode} gates effects`, async () => {
  const supported = mode !== "legacy", retained: ReturnType<typeof drainCliAudits> = [];
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-audit-compat-")));
  const state = join(root, ".agenthub/state");
  mkdirSync(state, { recursive: true });
  writeFileSync(join(root, ".agenthub/config.json"), JSON.stringify({ memory: { enabled: false }, inference: { enabled: false } }));
  let effects = 0;
  const hellos: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0,
    fetch(req, server) { if (req.headers.has("origin")) return new Response("refused", { status: 403 }); if (server.upgrade(req)) return; return new Response("no", { status: 404 }); },
    websocket: { message(ws, raw) {
      const msg = JSON.parse(String(raw));
      if (msg.t === "hello") {
        if (msg.token !== "fixture-token") return ws.close(4401, "bad token");
        hellos.push(msg.role);
        ws.send(JSON.stringify({ t: "welcome", rid: msg.rid, cwd: root, instanceId: "fixture-instance", features: supported ? ["cli_audit_delegated"] : [] }));
      } else if (msg.t === "permission") {
        effects++;
        ws.send(JSON.stringify({ rid: msg.rid, ok: true }));
      } else if (msg.t === "cli_audit_ack") {
        if (mode === "retained") retained.push(...drainCliAudits(state));
        ws.send(JSON.stringify({ rid: msg.rid, ok: retained.some(row => row.id === msg.auditId), auditId: msg.auditId, instanceId: "fixture-instance" }));
      }
    } },
  });
  // Disk advertisement is deliberately misleading; only authenticated welcome counts.
  writeFileSync(join(state, "status.json"), JSON.stringify({ controlPort: server.port, protocol: PROTOCOL, cwd: root, instanceId: "fixture-instance", features: ["cli_audit_delegated"] }));
  writeFileSync(join(state, "control-token"), "fixture-token");
  const cli = join(import.meta.dir, "../src/cli/main.ts");
  const wrapper = join(root, "invoke.ts");
  writeFileSync(wrapper, `for (const key of ["CLAUDECODE","CLAUDE_CODE_SESSION_ID","CODEX_THREAD_ID","AGENTHUB_PROJECT_DIR","AGENTHUB_STATE_DIR","AGENTHUB_INSTANCE_ID","AGENTHUB_RECOVERY_OPERATION"]) delete process.env[key];\nObject.assign(process.env,{AGENTHUB_PEER_ID:"codex",AGENTHUB_HOME:${JSON.stringify(join(root, "home"))}});\nprocess.argv=[process.execPath,${JSON.stringify(cli)},"--project",${JSON.stringify(root)},"--live-test","permission","pi","ask"];\nawait import(${JSON.stringify(cli)});`);
  const child = Bun.spawn([process.execPath, wrapper], { cwd: root, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => child.kill("SIGKILL"), 8000);
  try {
    const [code, , stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    if (mode === "retained") {
      expect(code, stderr).toBe(0);
      expect(effects).toBe(1);
      expect(hellos).toEqual(["console"]);
      expect(retained).toMatchObject([{ peer: "codex", command: "permission", outcome: "delegated" }]);
    } else {
      expect(code, stderr).toBe(1);
      expect(effects).toBe(0);
      expect(stderr).toContain("upgrade");
      expect(hellos).toEqual(["console"]);
      expect(legacyDrain(state)).toMatchObject([{ peer: "codex", command: "permission", outcome: "refused" }]);
    }
  } finally { clearTimeout(timer); child.kill(); server.stop(true); rmSync(root, { recursive: true, force: true }); }
}, 15_000);

test("#410 a replacement after the audit handshake cannot receive delegated effects", async () => {
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-audit-replace-"))), state = join(root, ".agenthub/state");
  mkdirSync(state, { recursive: true });
  writeFileSync(join(root, ".agenthub/config.json"), "{}");
  let current = "audit-capable", effects = 0;
  const descriptor = () => ({ controlPort: server.port, protocol: PROTOCOL, cwd: root, instanceId: current });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0,
    fetch(req, server) { if (server.upgrade(req)) return; return new Response("no"); },
    websocket: { message(ws, raw) {
      const msg = JSON.parse(String(raw));
      if (msg.t === "hello") {
        ws.send(JSON.stringify({ t: "welcome", rid: msg.rid, cwd: root, instanceId: current, features: current === "audit-capable" ? ["cli_audit_delegated"] : [] }));
        current = "legacy-replacement";
        writeFileSync(join(state, "status.json"), JSON.stringify(descriptor()));
      } else if (msg.t === "permission") { effects++; ws.send(JSON.stringify({ rid: msg.rid, ok: true })); }
    } },
  });
  writeFileSync(join(state, "status.json"), JSON.stringify(descriptor()));
  writeFileSync(join(state, "control-token"), "fixture-token");
  const cli = join(import.meta.dir, "../src/cli/main.ts"), wrapper = join(root, "invoke.ts");
  writeFileSync(wrapper, `for(const key of ["CLAUDECODE","CLAUDE_CODE_SESSION_ID","CODEX_THREAD_ID","AGENTHUB_PROJECT_DIR","AGENTHUB_STATE_DIR","AGENTHUB_INSTANCE_ID","AGENTHUB_RECOVERY_OPERATION"])delete process.env[key]; Object.assign(process.env,{AGENTHUB_PEER_ID:"codex",AGENTHUB_HOME:${JSON.stringify(join(root, "home"))}}); process.argv=[process.execPath,${JSON.stringify(cli)},"--project",${JSON.stringify(root)},"--live-test","permission","pi","ask"]; await import(${JSON.stringify(cli)});`);
  const child = Bun.spawn([process.execPath, wrapper], { cwd: root, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => child.kill("SIGKILL"), 8000);
  try {
    const [code, , stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(code, stderr).toBe(1);
    expect(effects).toBe(0);
    expect(stderr).toContain("changed");
    expect(legacyDrain(state)).toMatchObject([{ peer: "codex", command: "permission", outcome: "refused" }]);
  } finally { clearTimeout(timer); child.kill(); server.stop(true); rmSync(root, { recursive: true, force: true }); }
}, 15_000);

test("#410 parsed resume action audits before a retained old coordinator, including presentation-first flags", async () => {
  for (const prefix of [["resume"], ["--json", "resume"], ["--color=never", "--verbose", "resume"]]) {
    const root = realPath(mkdtempSync(join(tmpdir(), "ahub-old-handoff-")));
    const home = join(root, "home"), source = join(root, "old-source"), seen = join(root, "seen.json");
    mkdirSync(join(root, ".agenthub"), { recursive: true });
    writeFileSync(join(root, ".agenthub/config.json"), "{}");
    mkdirSync(join(source, "src/cli"), { recursive: true });
    // No new audit logic: the retained coordinator observes what the caller durably wrote before spawn.
    writeFileSync(join(source, "src/cli/main.js"), `import {readFileSync,writeFileSync} from "node:fs"; import {join} from "node:path"; const id=process.argv.at(-1); const path=join(process.env.AGENTHUB_HOME,"recovery",id+".json"); const op=JSON.parse(readFileSync(path,"utf8")); writeFileSync(${JSON.stringify(seen)},JSON.stringify(op.delegatedAudits??[])); op.step="old-save"; writeFileSync(path,JSON.stringify(op));`);
    const body: Omit<UpgradePlan, "fingerprint"> = { schema: 1, kind: "upgrade", version: "0.12.28", sourceRoot: source, sourceDigest: "fixture", blockers: [], projects: [{ project: { id: "fixture", root, stateDir: join(root, ".agenthub/state"), pid: 123, instanceId: "old", basePort: 4600 }, source: { state: "running", instanceId: "old", version: "0.12.28", protocol: PROTOCOL, peers: [], blockers: [] }, terminals: [], blockers: [] }] };
    const op = createOperation({ ...body, fingerprint: planFingerprint(body) }, source, home);
    const cli = join(import.meta.dir, "../src/cli/main.ts"), wrapper = join(root, "invoke.ts");
    writeFileSync(wrapper, `for(const key of ["CLAUDECODE","CLAUDE_CODE_SESSION_ID","CODEX_THREAD_ID","AGENTHUB_PROJECT_DIR","AGENTHUB_STATE_DIR","AGENTHUB_INSTANCE_ID","AGENTHUB_RECOVERY_OPERATION"])delete process.env[key]; Object.assign(process.env,{AGENTHUB_PEER_ID:"codex",AGENTHUB_HOME:${JSON.stringify(home)}}); process.argv=[process.execPath,${JSON.stringify(cli)},"--project",${JSON.stringify(root)},"--live-test","recovery",...${JSON.stringify(prefix)},${JSON.stringify(op.id)}]; await import(${JSON.stringify(cli)});`);
    const child = Bun.spawn([process.execPath, wrapper], { cwd: root, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const timer = setTimeout(() => child.kill("SIGKILL"), 8000);
    try {
      const [code, , stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect(code, stderr).toBe(0);
      const deadline = Date.now() + 5000;
      while ((!existsSync(seen) || !readFileSync(join(home, "recovery", `${op.id}.json`), "utf8").includes("old-save")) && Date.now() < deadline) await Bun.sleep(10);
      expect(existsSync(seen)).toBe(true);
      const expected = [{ at: expect.any(Number), peer: "codex", command: "recovery resume", operationId: op.id }];
      expect(JSON.parse(readFileSync(seen, "utf8"))).toEqual(expected);
      expect(JSON.parse(readFileSync(join(home, "recovery", `${op.id}.json`), "utf8")).delegatedAudits).toEqual(expected);
    } finally { clearTimeout(timer); child.kill(); rmSync(root, { recursive: true, force: true }); }
  }
}, 20_000);

test("named security-audit owners require an advertised daemon feature", async () => {
  for (const supportsNamedAuditor of [false, true]) {
    const root = realPath(mkdtempSync(join(tmpdir(), "ahub-audit-owner-compat-")));
    const state = join(root, ".agenthub/state"), requests: Record<string, unknown>[] = [];
    mkdirSync(state, { recursive: true });
    writeFileSync(join(root, ".agenthub/config.json"), "{}");
    const features = supportsNamedAuditor ? ["security_audit_named_auditor"] : [];
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0,
      fetch(request, server) { if (server.upgrade(request)) return; return new Response("no"); },
      websocket: { message(socket, raw) {
        const message = JSON.parse(String(raw));
        if (message.t === "hello") {
          socket.send(JSON.stringify({ t: "welcome", rid: message.rid, ok: true, cwd: root, instanceId: "fixture", protocol: PROTOCOL, features }));
        } else if (message.t === "sdlc") {
          requests.push(message);
          socket.send(JSON.stringify({ rid: message.rid, ok: false, error: "fixture audit refusal" }));
        } else socket.send(JSON.stringify({ rid: message.rid, ok: false, error: "unexpected request" }));
      } },
    });
    writeFileSync(join(state, "control-token"), "fixture-token");
    writeFileSync(join(state, "status.json"), JSON.stringify({ cwd: root, instanceId: "fixture", controlPort: server.port, protocol: PROTOCOL, features }));
    try {
      const result = await runCompanionCli(join(root, "home"), root, ["--project", root, "sdlc", "audit", "start", "--auditor", "codex"]);
      expect(result.code).toBe(1);
      if (!supportsNamedAuditor) {
        expect(result.stderr).toContain("upgrade agent-hub and run ahub restart");
        expect(requests).toEqual([]);
      } else {
        expect(result.stderr).toContain("fixture audit refusal");
        expect(requests).toMatchObject([{ t: "sdlc", op: "audit-start", auditor: "codex" }]);
      }
    } finally { server.stop(true); rmSync(root, { recursive: true, force: true }); }
  }
}, 20_000);
