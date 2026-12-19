import { COMPAT } from "../src/adapters/compat.ts";
import { QWEN_DEFINITION } from "../src/adapters/definitions/qwen.ts";
import { createProjectAdapterCatalog as builtinProjectCatalog } from "../src/adapters/registry.ts";
import type { StartForm } from "../src/adapters/registry-types.ts";
import { crashPlan, writeSessions } from "../src/hub/crash.ts";
import { afterEach, expect, test, spyOn } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AcpPeer } from "../src/adapters/acp.ts";
import { newEnvelope } from "../src/hub/envelope.ts";
import { QWEN_MODE_IDS, permissionBoundary, permissionGrant } from "../src/hub/permission-mode.ts";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";
import { ControlClient } from "../src/hub/control-client.ts";
import { launcherPreview } from "../src/cli/preview.ts";
import { roleContract, DEFAULT_ROLES } from "../src/hub/hub-tools.ts";
import { classifyPeerCommand } from "../src/cli/identity.ts";
import { peerRosterConfig, rosterAllows } from "../src/hub/roster.ts";
import { BasePeer } from "../src/hub/peers.ts";
import { renderStatus, renderStatusDefault } from "../src/cli/output.ts";
import { untilExpectDiagnosticTries300Sleep10P1 as until } from "./helpers/until.ts";

const FAKE = [process.execPath, join(import.meta.dir, "fakes/acp-server.ts"), "--agent-name", "qwen-code", "--agent-version", "0.25.0", "--modes", "default,auto-edit,yolo"];
const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

for (const version of ["0.25.0", "0.26.0"]) for (const mode of ["ask", "ask-when-needed", "never-ask"] as const) test(`Qwen ${version} uses its own ${mode} table and exact hub-tool binding (#256)`, async () => {
  const root = mkdtempSync(join(tmpdir(), "qwen-mode-")); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const record = join(root, "modes"), calls: string[] = [], answers: string[] = [];
  const cmd = [...FAKE]; cmd[cmd.indexOf("--agent-version") + 1] = version;
  const peer = new AcpPeer("qwen", { cmd: [...cmd, "--mode-ack-record", record, "--new-mode", "yolo"], cwd: root, qwen025: true, permissionMode: mode,
    mcpServers: [{ name: "agent-hub", command: "unused", args: [], env: [] }],
    autoApprove: title => { calls.push(title); return title === "mcp__agent-hub__hub_send"; } }); cleanups.push(() => peer.stop());
  peer.onMessage = body => answers.push(body);
  await peer.start(); expect(peer.permissionModeState).toBe(mode);
  expect(readFileSync(record, "utf8").trim()).toBe(QWEN_MODE_IDS[mode]);
  await peer.deliver([newEnvelope("user", "PERMISSION QWEN", { to: ["qwen"] })]);
  await until(() => answers.length === 1);
  expect(answers[0]).toContain("permission=yes"); expect(calls).toContain("mcp__agent-hub__hub_send");
  await peer.setPermissionMode("ask"); expect(readFileSync(record, "utf8").trim().split("\n").at(-1)).toBe("default");
});

test("production Qwen refuses wrong native identity/version while legacy benchmark ACP stays unmanaged (#256)", async () => {
  const root = mkdtempSync(join(tmpdir(), "qwen-native-")); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  for (const version of ["0.24.7", "0.24.1", "0.27.2", "0.28.0"]) {
    const cmd = [...FAKE]; cmd[cmd.indexOf("--agent-version") + 1] = version;
    const peer = new AcpPeer("qwen", { cmd, cwd: root, qwen025: true }); cleanups.push(() => peer.stop());
    await expect(peer.start()).rejects.toThrow("native identity is not verified"); expect(peer.state).toBe("offline");
  }
  const record = join(root, "unmanaged");
  const peer = new AcpPeer("qwen", { cmd: [...FAKE, "--mode-ack-record", record, "--new-mode", "auto-edit"], cwd: root }); cleanups.push(() => peer.stop());
  await peer.start(); expect(peer.permissionModeState).toBe("unmanaged"); expect(existsSync(record)).toBe(false);
  await expect(peer.setPermissionMode("never-ask")).rejects.toThrow("no verified mode mapping");
});

test("Qwen is optional on the roster, role-guided, previewed without execution and stopped as an owned ACP (#256)", async () => {
  const root = mkdtempSync(join(tmpdir(), "qwen-hub-")); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state"); mkdirSync(join(root, ".agenthub")); writeFileSync(join(root, ".agenthub/config.json"), JSON.stringify({ memory: { enabled: false } }));
  expect(rosterAllows(peerRosterConfig(undefined), "qwen", false, undefined, builtinProjectCatalog())).toBe(false);
  expect(DEFAULT_ROLES.qwen).toEqual(["implementer", "verifier"]); expect(roleContract("qwen", DEFAULT_ROLES)).toContain("qwen");
  expect(classifyPeerCommand("qwen", [])).toBe("conductor"); expect(permissionBoundary("qwen", undefined, builtinProjectCatalog())).toContain("NO hub sandbox");
  expect(permissionGrant("qwen", "never-ask")).toContain("every tool");
  const preview = launcherPreview("qwen", ["--print-command"], root, stateDir, false);
  expect(preview.cmd).toBe("qwen"); expect(preview.args).toEqual(["--acp"]);
  expect(() => launcherPreview("qwen", ["--mode", "bogus"], root, stateDir, false)).toThrow("unknown Qwen mode");
  const tui = launcherPreview("qwen", ["--mode", "tui", "--print-command"], root, stateDir, false);   // #286 Part 3: previewed without creating a file
  expect(tui.cmd).toBe("qwen"); expect(tui.args).toContain("--input-file"); expect(tui.args).toContain("--json-file"); expect(tui.args).not.toContain("--acp");
  expect(tui.args[tui.args.indexOf("--approval-mode") + 1]).toBe("default"); expect(existsSync(join(stateDir, "qwen"))).toBe(false);
  const daemon = await startDaemon({ cwd: root, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
    config: { ...DEFAULT_CONFIG, qwen_cmd: FAKE, batch_ms: 0, memory: { ...DEFAULT_CONFIG.memory, enabled: false }, inference: { ...DEFAULT_CONFIG.inference, enabled: false } } }); cleanups.push(() => daemon.stop());
  const client = await ControlClient.connect(stateDir, { role: "console" }); cleanups.push(() => client.close());
  expect((await client.request({ t: "start", peer: "qwen" })).error).toContain("ahub roster add qwen");
  expect((await client.request({ t: "settings_set", key: "roster.qwen", value: true })).ok).toBe(true);
  // #286 Part 3: a TUI start is admitted only for a Qwen the dual-output compat entry verifies (0.26.1). This stand-in prints no version, so it is refused with the version reason.
  expect((await client.request({ t: "start", peer: "qwen", args: { mode: "tui" } })).error).toContain("Version not verified");
  expect((await client.request({ t: "start", peer: "qwen" })).ok).toBe(true);
  const replies: string[] = []; daemon.bus.tap(event => { if (event.t === "envelope" && event.env.from === "qwen") replies.push(event.env.body); });
  daemon.bus.publish(newEnvelope("user", "qwen ping", { to: ["qwen"] })); await until(() => replies.length === 1);
  expect(replies[0]).toContain("qwen ping");
  expect((await client.request({ t: "permission", peer: "qwen", mode: "ask-when-needed" })).permissionMode).toBe("ask-when-needed");
  expect((await client.request({ t: "peer_stop", peer: "qwen" })).ok).toBe(true); expect(daemon.bus.peers.get("qwen")!.state).toBe("offline");
});


test("a crashed owned Qwen resumes its recorded ACP session instead of claiming self-reconnect (#256)", async () => {
  const root = mkdtempSync(join(tmpdir(), "qwen-crash-")); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state"), record = join(root, "loaded"); mkdirSync(stateDir);
  expect(crashPlan([{ peer: "qwen", meta: { sessionId: "qwen-saved", launch: { model: "qwen-model" } } }])[0]?.resume).toEqual({ sessionId: "qwen-saved", model: "qwen-model" });
  expect(crashPlan([{ peer: "qwen", meta: {} }])[0]?.how).toContain("identity unavailable");
  writeSessions(stateDir, { instanceId: "crashed", at: Date.now(), peers: [{ peer: "qwen", meta: { sessionId: "qwen-saved", launch: { model: "qwen-model" } } }] });
  const daemon = await startDaemon({ cwd: root, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
    config: { ...DEFAULT_CONFIG, qwen_cmd: [...FAKE, "--record-load", record], roster: { qwen: true },
      recovery: { ...DEFAULT_CONFIG.recovery, auto_resume_after_crash: true },
      memory: { ...DEFAULT_CONFIG.memory, enabled: false }, inference: { ...DEFAULT_CONFIG.inference, enabled: false } } }); cleanups.push(() => daemon.stop());
  await until(() => daemon.bus.peers.get("qwen")?.state === "idle" && existsSync(record), () => readFileSync(join(stateDir, "hub.log"), "utf8"));
  expect(readFileSync(record, "utf8")).toBe("qwen-saved");
  expect(daemon.bus.peers.get("qwen")?.recoveryMetadata?.().sessionId).toBe("qwen-saved");
  const preview = launcherPreview("qwen", ["--session-id", "private-session"], root, stateDir, false);
  expect(JSON.stringify(preview)).not.toContain("private-session");
});


// Captured from the published 0.26.0 permission callback in #373; no model-generated tool turn is claimed.
test("Qwen 0.26.0 native permission shape maps offered once, cancellation and unknown choices (#373)", async () => {
  const root = mkdtempSync(join(tmpdir(), "qwen-native-shape-")); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const cmd = [...FAKE]; cmd[cmd.indexOf("--agent-version") + 1] = "0.26.0";
  let choice: string | undefined = "proceed_once";
  const asked: { title: string; options: { optionId: string; kind: string }[] }[] = [], sent: any[] = [];
  const peer = new AcpPeer("qwen", { cmd, cwd: root, qwen025: true,
    onPermission: async request => { asked.push(request); return choice; } }); cleanups.push(() => peer.stop());
  await peer.start();
  const writer = spyOn(peer as any, "send").mockImplementation((message: any) => { sent.push(message); });
  try {
    const params = { sessionId: "s1", toolCall: { toolCallId: "fixture-call", status: "pending", title: 'hub_task_show (agent-hub MCP Server): {"task":373}',
      content: [], locations: [], kind: "other", rawInput: { task: 373 }, _meta: { toolName: "mcp__agent-hub__hub_task_show" } },
      options: [{ optionId: "proceed_always_project", name: "Always Allow in project", kind: "allow_always" },
        { optionId: "proceed_always_user", name: "Always Allow for user", kind: "allow_always" },
        { optionId: "proceed_once", name: "Allow", kind: "allow_once" }, { optionId: "cancel", name: "Reject", kind: "reject_once" }] };
    for (const [id, picked] of [[90,"proceed_once"],[91,undefined],[92,"not-offered"]] as const) {
      choice = picked;
      (peer as any).onLine(JSON.stringify({ jsonrpc: "2.0", id, method: "session/request_permission", params }));
      await until(() => sent.some(reply => reply.id === id));
      expect(sent.find(reply => reply.id === id).result.outcome).toEqual(id === 90 ? { outcome: "selected", optionId: "proceed_once" } : { outcome: "cancelled" });
    }
    expect(asked).toHaveLength(3);
    expect(asked[0]!.title).toContain('{"task":373}');
    expect(asked[0]!.options.find(option => option.kind === "allow_once")?.optionId).toBe("proceed_once");
  } finally { writer.mockRestore(); }
});


test("Qwen help, preview and startup failure name every receipt-verified version (#373)", async () => {
  const root = mkdtempSync(join(tmpdir(), "qwen-guidance-")); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  const preview = launcherPreview("qwen", ["--print-command"], root, stateDir, false);
  const help = JSON.stringify(QWEN_DEFINITION.cli?.usage);
  const identity = preview.unresolved.find(row => row.field === "nativeIdentity")?.reason;
  const daemon = await startDaemon({ cwd: root, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
    config: { ...DEFAULT_CONFIG, qwen_cmd: [join(root, "missing-qwen")], roster: { qwen: true },
      memory: { ...DEFAULT_CONFIG.memory, enabled: false }, inference: { ...DEFAULT_CONFIG.inference, enabled: false } } }); cleanups.push(() => daemon.stop());
  const client = await ControlClient.connect(stateDir, { role: "console" }); cleanups.push(() => client.close());
  const result = await client.request({ t: "start", peer: "qwen" });
  expect(result.ok).toBe(false); expect(result.error).toContain("startup handshake");
  expect(result.error).toContain("details withheld"); expect(result.error).not.toContain(root);
  for (const version of COMPAT.qwen.verified) {
    expect(help).toContain(version); expect(identity).toContain(version); expect(result.error).toContain(version);
  }
});


const statusText = (resources: Parameters<typeof renderStatus>[0]) => [renderStatusDefault, renderStatus]
  .map(render => render(resources).flat().map(span => span.text).join("\n").replace(/\s+/g, " "));
class UnmappedPeer extends BasePeer {
  constructor(id: string, readonly permissionModeState: "unmanaged" = "unmanaged") { super(id); }
  async start() { this.setState("idle"); }
  async stop() { this.setState("offline"); }
  async deliver() { this.setState("busy"); }
}

// #2274 AC3: what a mode lets Qwen do without asking, read beside the boundary the hub cannot see past, before a long turn is left unattended.
test("Qwen status names each mode's native grant and the missing hub sandbox without approving or changing anything (#2274)", async () => {
  const root = mkdtempSync(join(tmpdir(), "qwen-permission-")); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state"), record = join(root, "modes"); mkdirSync(join(root, ".agenthub")); mkdirSync(stateDir);
  writeFileSync(join(root, ".agenthub/config.json"), JSON.stringify({ memory: { enabled: false } }));
  const daemon = await startDaemon({ cwd: root, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
    config: { ...DEFAULT_CONFIG, qwen_cmd: [...FAKE, "--mode-ack-record", record],
      memory: { ...DEFAULT_CONFIG.memory, enabled: false }, inference: { ...DEFAULT_CONFIG.inference, enabled: false } } }); cleanups.push(() => daemon.stop());
  const client = await ControlClient.connect(stateDir, { role: "console" }); cleanups.push(() => client.close());
  expect((await client.request({ t: "settings_set", key: "roster.qwen", value: true })).ok).toBe(true);
  expect((await client.request({ t: "start", peer: "qwen" })).ok).toBe(true);
  await until(() => daemon.bus.peers.get("qwen")?.state === "idle", () => readFileSync(join(stateDir, "hub.log"), "utf8"));
  const acked = () => existsSync(record) ? readFileSync(record, "utf8") : "";
  const modes = [["ask", "every write, edit and shell command asks"], ["ask-when-needed", "Qwen auto-edit approves file edits; shell commands ask"],
    ["never-ask", "Qwen yolo approves every tool"]] as const;
  for (const [mode, grant] of modes) {
    // never-ask is the one mode the console applies only on the person's confirmation.
    expect((await client.request({ t: "permission", peer: "qwen", mode, confirmed: true })).permissionMode).toBe(mode);
    const before = acked(), queued = daemon.bus.queued("qwen");
    const status = (await client.request({ t: "status" })).status, row = status.peers.qwen;
    // Inspection alone: no native mode change, no delivery, no process change.
    expect(acked()).toBe(before); expect(daemon.bus.queued("qwen")).toBe(queued);
    expect(daemon.bus.peers.get("qwen")!.state).toBe("idle");
    expect(row.permissionMode ?? "ask").toBe(mode);
    expect(row.permissionContext).toStartWith(`${mode}: ${grant}`);
    expect(row.permissionContext).toContain("qwen: runs its own tools; NO hub sandbox");
    for (const text of statusText(status)) {
      expect(text).toContain("permission boundary");
      expect(text).toContain(`${mode}: ${grant}`);
      expect(text).toContain("NO hub sandbox");
    }
  }
  expect((await client.request({ t: "peer_stop", peer: "qwen" })).ok).toBe(true);
});

// #2274 AC3: a mode the hub cannot map claims no grant, and a peer outside Qwen is the control.
test("an unmapped native mode and a non-Qwen unmanaged policy claim no grant, and an undeclared peer gets no line (#2274)", async () => {
  const root = mkdtempSync(join(tmpdir(), "qwen-unmapped-")); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  const daemon = await startDaemon({ cwd: root, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
    config: { ...DEFAULT_CONFIG, memory: { ...DEFAULT_CONFIG.memory, enabled: false },
      inference: { ...DEFAULT_CONFIG.inference, enabled: false } } }); cleanups.push(() => daemon.stop());
  const client = await ControlClient.connect(stateDir, { role: "console" }); cleanups.push(() => client.close());
  const peers = ["qwen", "jcode", "agy", "fixture-stranger"].map(id => { const peer = new UnmappedPeer(id); daemon.bus.add(peer); cleanups.push(() => peer.stop()); return peer; });
  for (const peer of peers) await peer.start();
  const status = (await client.request({ t: "status" })).status, rows = status.peers;
  expect(rows.qwen.permissionContext).toBe("native mode unmanaged; qwen: runs its own tools; NO hub sandbox");
  // The declaration's own reason stays the row's first clause, and the boundary adds the sandbox it does not state.
  expect(rows.jcode.permissionContext).toBe("Jcode native policy is unmanaged; no hub mode mapping; " + permissionBoundary("jcode", undefined, builtinProjectCatalog()));
  // agy's declaration excludes its TUI from hub approval, so that form's note is the reason the row carries.
  expect(rows.agy.permissionContext).toBe("Antigravity approves tools in its own TUI; no hub permission mode; " + permissionBoundary("agy", undefined, builtinProjectCatalog()));
  // An id no declaration covers gets no line, never a guess.
  expect("permissionContext" in rows["fixture-stranger"]).toBe(false);
  for (const id of ["qwen", "jcode", "agy", "fixture-stranger"]) expect(rows[id].permissionContext ?? "").not.toMatch(/^(ask|ask-when-needed|never-ask): |every tool runs|write, edit and proven/);
  expect(daemon.bus.peers.get("qwen")!.state).toBe("idle"); expect(daemon.bus.queued("qwen")).toBe(0);
});

// #2274 AC3: Kimi's default TUI is a form its declaration excludes from hub approval, so the configured mode is not in force there and the row
// repeats the declaration's own note. The headless form is a turn the hub does start, so it keeps the configured mode's grant.
test("a form the declaration excludes from hub approval names its own policy instead of a hub grant (#2274)", async () => {
  class FormPeer extends BasePeer {
    form: StartForm | undefined = "tui";
    readonly pullOnly = true;
    async start() { this.setState("idle"); }
    async stop() { this.setState("offline"); }
    async deliver() { this.setState("busy"); }
  }
  const root = mkdtempSync(join(tmpdir(), "kimi-form-")); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  const daemon = await startDaemon({ cwd: root, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
    config: { ...DEFAULT_CONFIG, memory: { ...DEFAULT_CONFIG.memory, enabled: false },
      inference: { ...DEFAULT_CONFIG.inference, enabled: false } } }); cleanups.push(() => daemon.stop());
  const client = await ControlClient.connect(stateDir, { role: "console" }); cleanups.push(() => client.close());
  const peer = new FormPeer("kimi"); daemon.bus.add(peer); cleanups.push(() => peer.stop());
  await peer.start();
  const boundary = permissionBoundary("kimi", undefined, builtinProjectCatalog());
  const status = async () => (await client.request({ t: "status" })).status;
  const tui = (await status()).peers.kimi;
  expect(tui.permissionContext).toBe("Kimi approves tools and selects its permission mode in its own TUI; no hub permission mode; " + boundary);
  // The configured mode's grant would read as hub approval of a surface that approves on its own, so it is absent from both the row and its rendering.
  expect(tui.permissionContext).not.toContain("ask");
  for (const text of statusText(await status())) {
    expect(text).toContain("no hub permission mode");
    expect(text).not.toContain("Kimi asks as it does on its own");
  }
  peer.form = "headless";
  const headless = (await status()).peers.kimi;
  expect(headless.permissionContext).toBe(`ask: ${permissionGrant("kimi", "ask", undefined, builtinProjectCatalog())}; ${boundary}`);
  // Inspection changed no native mode, no delivery and no process state.
  expect(peer.state).toBe("idle"); expect(daemon.bus.queued("kimi")).toBe(0);
});

// #2274 AC3: the mode says how often the hub asks, not what happens when nothing can. An unattended hub run answers the requests it would raise
// without a person, so the row names that beside the mode it overrides instead of reporting only the mode's grant.
test("an unattended hub run says so beside the mode it overrides (#2274)", async () => {
  class HeadlessPeer extends BasePeer {
    readonly form: StartForm = "headless";
    readonly pullOnly = true;
    async start() { this.setState("idle"); }
    async stop() { this.setState("offline"); }
    async deliver() { this.setState("busy"); }
  }
  const root = mkdtempSync(join(tmpdir(), "kimi-unattended-")); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  const daemon = await startDaemon({ cwd: root, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, unattended: true,
    config: { ...DEFAULT_CONFIG, memory: { ...DEFAULT_CONFIG.memory, enabled: false },
      inference: { ...DEFAULT_CONFIG.inference, enabled: false } } }); cleanups.push(() => daemon.stop());
  const client = await ControlClient.connect(stateDir, { role: "console" }); cleanups.push(() => client.close());
  const peer = new HeadlessPeer("kimi"); daemon.bus.add(peer); cleanups.push(() => peer.stop());
  await peer.start();
  const boundary = permissionBoundary("kimi", undefined, builtinProjectCatalog());
  const grant = `ask: ${permissionGrant("kimi", "ask", undefined, builtinProjectCatalog())}`;
  expect((await client.request({ t: "status" })).status.peers.kimi.permissionContext)
    .toBe(`${grant}; this hub run is unattended, so approval requests it would raise are answered automatically; ${boundary}`);
});

// #2274 AC3: the automatic answer is a fact about the hub, so a policy the hub cannot map names it too. A form that approves in its own surface
// raises no request for the hub to answer, so there the declaration's note stays the whole line.
test("an unattended hub run names the automatic answer beside a policy the hub cannot map (#2274)", async () => {
  const root = mkdtempSync(join(tmpdir(), "unmanaged-unattended-")); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  const daemon = await startDaemon({ cwd: root, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, unattended: true,
    config: { ...DEFAULT_CONFIG, memory: { ...DEFAULT_CONFIG.memory, enabled: false },
      inference: { ...DEFAULT_CONFIG.inference, enabled: false } } }); cleanups.push(() => daemon.stop());
  const client = await ControlClient.connect(stateDir, { role: "console" }); cleanups.push(() => client.close());
  const peers = ["jcode", "agy"].map(id => { const peer = new UnmappedPeer(id); daemon.bus.add(peer); cleanups.push(() => peer.stop()); return peer; });
  for (const peer of peers) await peer.start();
  const rows = (await client.request({ t: "status" })).status.peers;
  expect(rows.jcode.permissionContext).toBe("Jcode native policy is unmanaged; no hub mode mapping; this hub run is unattended, so approval requests it would raise are answered automatically; " + permissionBoundary("jcode", undefined, builtinProjectCatalog()));
  expect(rows.agy.permissionContext).toBe("Antigravity approves tools in its own TUI; no hub permission mode; " + permissionBoundary("agy", undefined, builtinProjectCatalog()));
});
