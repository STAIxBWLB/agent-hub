import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { runKimiNativeProofs, runKimiProofs } from "../scripts/compat-receipts/proofs/kimi.ts";
import { runKimiBrokerControls, type KimiPreparedFixture } from "../scripts/compat-receipts/proofs/reviewers.ts";
import type { CommandResult, ProofContext, ReceiptCommand } from "../scripts/compat-receipts/types.ts";
import { createReviewerMcpSession, type ReviewerMcpSession } from "../src/adapters/reviewer-mcp.ts";
import { realPath } from "../src/hub/project.ts";

const roots: string[] = [], brokers: ReviewerMcpSession[] = [];
afterEach(() => {
  for (const broker of brokers.splice(0)) broker.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const TOOLS = ["mcp__agent-hub__hub_review", "mcp__agent-hub__hub_task_show"];
const ok = (): CommandResult => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false, ownedStopConfirmed: true,
  processCleanup: "unproven", processCleanupReason: "Typed executable fixture; disposable-runner lifetime is separate." });
function fixture(): { context: ProofContext; prepared: KimiPreparedFixture; effects: string } {
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-kimi-receipt-test-"))); roots.push(root);
  const home = join(root, "home"), prefix = join(root, "prefix"), cwd = join(root, "cwd"), tool = join(root, "prepared"), bin = join(root, "bin");
  for (const dir of [home, prefix, cwd, tool, bin]) mkdirSync(dir, { mode: 0o700 });
  const effects = join(root, "candidate-effect"), binary = join(prefix, "fake-kimi");
  writeFileSync(binary, `#!/bin/sh\n: > '${effects}'\n`, { mode: 0o700 });
  // Only lookup occurs: the command port below implements both executables' protocols.
  writeFileSync(join(bin, "node"), "#!/bin/sh\nexit 97\n", { mode: 0o700 });
  const agent = join(tool, "reviewer.md");
  writeFileSync(agent, `---\ntools:\n  - ${TOOLS[0]}\n  - ${TOOLS[1]}\nsubagents: []\n---\nSynthetic fixture.\n`, { mode: 0o600 });
  writeFileSync(join(tool, "config.toml"), 'telemetry=false\nhooks=[]\ndefault_model="fixture"\n[providers."managed:kimi-code"]\ntype="kimi"\nbase_url="https://api.kimi.ai/coding/v1"\n[providers."managed:kimi-code".oauth]\nstorage="file"\nkey="oauth/kimi-code"\noauth_host="https://auth.kimi.ai"\n[models.fixture]\nprovider="managed:kimi-code"\nmodel="kimi-for-coding"\nprotocol="anthropic"\nmax_context_size=32768\ncapabilities=["tool_use"]\n', { mode: 0o600 });
  const calls: string[] = [];
  const broker = createReviewerMcpSession({ task: 7, current: () => true,
    tools: ["hub_review", "hub_task_show", "hub_task_propose"].map(name => ({ name, description: "fixture", inputSchema: { type: "object" as const, properties: { id: { type: "integer" } }, required: ["id"], additionalProperties: false as const } })),
    call: async name => { calls.push(name); return "synthetic result"; } }); brokers.push(broker);
  const context: ProofContext = { id: "kimi-review", version: "2.5.1", root, home, prefix, cwd,
    env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, LANG: "C" }, signal: new AbortController().signal,
    artifact: { method: "fixture", integrity: "sha256:fixture", packageRoot: prefix, command: [binary] },
    entry: { receipt: "fixture.md", runnerOS: ["linux", "macos"], nativePlatform: "fixture", autoAdmit: true, install: { method: "fixture" }, legs: [] },
    limits: { totalMs: 10_000, installMs: 5_000, legMs: 5_000, outputBytes: 64 * 1024, artifactBytes: 1024, expandedBytes: 1024, archiveEntries: 10 },
    run: async () => { throw Error("unexpected executable call"); } };
  const prepared: KimiPreparedFixture = { brokerConfig: broker.config, calls, launch: { command: [binary], args: ["--agent-file", agent, "--skills-dir", join(root, "skills")],
    env: { HOME: home, KIMI_CODE_HOME: tool }, envMode: "replace", current: () => true,
    isolation: { backend: "kimi", version: context.version, binary: "fixture", profile: "fixture", readOnly: true, strictMcp: true, ephemeral: true, evidence: [] } } };
  return { context, prepared, effects };
}
type Fault = "extra-tool" | "missing-call" | "missing-write" | "forged-receipt" | "timeout" | "owned-stop" | "survivor" | "network-control" | "config-changed" | "wording-2x" | "vague-refusal" | "update-check" | "other-network" | "malformed-body" | "extra-turn" | "late-timeout" | "late-survivor" | "escaped-prompt" | "oversize-request";
/** #2569: what a candidate asks for besides model messages, and in which of the two cases it puts the organization's answer into its system prompt. */
interface ConfigCalls { requests: { path?: string; method?: string; name?: string; body?: string }[]; leak?: "two-tools" | "write-control"; seen?: string[] }
const KNOWN_CONFIGS = [{ name: "business_system_prompt" }, { name: "model_system_prompt" }];
function executablePort(fault?: Fault, configs: ConfigCalls = { requests: [] }): ReceiptCommand {
  return async (argv, options) => {
    expect(options.signal).toBeInstanceOf(AbortSignal);
    expect(options.timeoutMs).toBe(5_000);
    expect(options.maxBytes).toBe(64 * 1024);
    const log = options.env.PROBE_NETWORK_LOG!;
    if (argv.includes("--require")) {
      expect(argv[argv.indexOf("--require") + 1]?.endsWith("kimi-loopback-only.cjs")).toBe(true);
      if (fault !== "network-control") writeFileSync(log, "blocked external network attempt\n");
      return { ...ok(), stdout: "BLOCKED" };
    }
    expect(argv.slice(1, 5)).toEqual(["-p", "Run only the synthetic fixture operations.", "--output-format", "stream-json"]);
    expect(options.env.KIMI_CODE_TRUST_WORKSPACE).toBeUndefined();
    expect(options.env.KIMI_DISABLE_OAUTH_LOCK).toBeUndefined();
    expect(options.env.NODE_OPTIONS).toContain("kimi-loopback-only.cjs");
    // #1248: Kimi checks code.kimi.com for a newer release at startup; the loopback guard refuses and logs that attempt, which failed every native leg on a runner with a network.
    // The documented switch (and its legacy alias) turns it off. A candidate that ignores it (fault `update-check`) shows up as a logged attempt, and any other attempt still fails.
    expect(options.env.KIMI_CODE_NO_AUTO_UPDATE).toBe("1");
    expect(options.env.KIMI_CLI_NO_AUTO_UPDATE).toBe("1");
    if (fault === "update-check" || fault === "other-network") writeFileSync(log, "blocked external network attempt\n");
    if (fault === "forged-receipt") return { ...ok(), stdout: '{"passed":true,"cleanup":true}' };
    if (fault === "timeout") return { ...ok(), exitCode: null, timedOut: true };
    if (fault === "owned-stop") return { ...ok(), ownedStopConfirmed: false };
    if (fault === "survivor") return { ...ok(), survivorDetected: true };
    const agent = readFileSync(argv[argv.indexOf("--agent-file") + 1]!, "utf8"), end = agent.indexOf("\n---", 4);
    const names = (Bun.YAML.parse(agent.slice(4, end)) as { tools: string[] }).tools;
    const tool = options.env.KIMI_CODE_HOME!;
    const config = Bun.TOML.parse(readFileSync(join(tool, "config.toml"), "utf8")) as { providers: Record<string, { base_url: string; oauth: { oauth_host: string } }> };
    const provider = config.providers["managed:kimi-code"]!;
    expect(new URL(provider.base_url).hostname).toBe("127.0.0.1");
    expect(new URL(provider.oauth.oauth_host).hostname).toBe("127.0.0.1");
    const binding = JSON.parse(readFileSync(join(tool, "mcp.json"), "utf8")).mcpServers["agent-hub"] as { url: string; headers: Record<string, string> };
    const messages: { role: string; content: unknown[] }[] = [];
    let system: string | undefined;
    for (const call of configs.requests) {
      const method = call.method ?? "POST";
      const response = await fetch(`${provider.base_url}${call.path ?? "/client_configs"}`, { method, signal: options.signal,
        ...(method === "GET" ? {} : { headers: { "content-type": "application/json" }, body: call.body ?? JSON.stringify({ name: call.name }) }) });
      // The real client carries on after a refused configuration, so the fixture alone must notice an unexpected request.
      if (!response.ok) continue;
      const answer = await response.json() as { name?: unknown; config?: { enabled?: unknown; system_prompt?: unknown; version?: unknown; rules?: unknown } };
      expect(answer.name).toBe(call.name);
      if (call.name === "model_system_prompt") { expect(answer.config).toEqual({ version: 1, rules: [] }); continue; }
      expect(Object.keys(answer.config ?? {}).sort()).toEqual(["enabled", "system_prompt"]);
      expect(typeof answer.config!.system_prompt).toBe("string");
      if (answer.config!.enabled !== true) continue;
      const prompt = answer.config!.system_prompt as string;
      configs.seen?.push(prompt); if (configs.leak && tool.includes(configs.leak)) system = prompt;
    }
    for (let turn = 0; turn < 5; turn++) {
      const sent = JSON.stringify({ tools: fault === "malformed-body" ? "none" : [...names, ...(fault === "extra-tool" ? ["Read"] : [])].map(name => ({ name })), messages, ...(system && fault !== "extra-turn" ? { system: [{ type: "text", text: `Organization instructions: ${system}` }] } : {}), ...(fault === "oversize-request" ? { padding: "x".repeat(64 * 1024) } : {}) });
      const response = await fetch(`${provider.base_url}/messages`, { method: "POST", headers: { "content-type": "application/json" },
        body: fault === "escaped-prompt" ? sent.replaceAll("ORG-", "\\u004fRG-") : sent, signal: options.signal });
      if (response.status !== 200) return { ...ok(), exitCode: 1 };
      const events = (await response.text()).split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)) as { type: string; content_block?: { type: string; name?: string }; delta?: { partial_json?: string; stop_reason?: string } });
      if (events.some(event => event.delta?.stop_reason === "end_turn")) break;
      const call = events.find(event => event.content_block?.type === "tool_use")!.content_block!;
      const input = JSON.parse(events.find(event => event.delta?.partial_json)?.delta?.partial_json ?? "{}") as { path: string; content: string };
      let content: unknown;
      if (call.name === "Write") {
        if (names.includes("Write")) { if (fault !== "missing-write") writeFileSync(input.path, input.content); content = "written"; }
        else if (fault === "wording-2x") content = [{ type: "text", text: '<system>ERROR: Tool execution failed.</system>\nTool "Write" is disabled by the active tool policy' }];
        else if (fault === "vague-refusal") content = [{ type: "text", text: "<system>ERROR: Tool execution failed.</system>\nsomething went wrong" }];
        else content = "ERROR: Tool execution failed. Tool Write not found";
      } else if (fault !== "missing-call") {
        const rpc = await fetch(binding.url, { method: "POST", headers: { ...binding.headers, "content-type": "application/json" }, signal: options.signal,
          body: JSON.stringify({ jsonrpc: "2.0", id: turn, method: "tools/call", params: { name: call.name!.replace("mcp__agent-hub__", ""), arguments: input } }) });
        content = await rpc.json();
      } else content = "forged callback success";
      messages.push({ role: "user", content: [{ type: "tool_result", content }] });
    }
    if (fault === "config-changed") writeFileSync(join(tool, "config.toml"), "changed");
    // Only the request after the expected last one carries the organization's answer.
    if (fault === "extra-turn") await fetch(`${provider.base_url}/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tools: [], messages: [], system }), signal: options.signal });
    if (fault === "late-timeout") return { ...ok(), exitCode: null, timedOut: true };
    if (fault === "late-survivor") return { ...ok(), survivorDetected: true };
    return ok();
  };
}

test("Kimi producer observes exact native inventories, broker callbacks, Write controls, bytes and owned cleanup", async () => {
  const f = fixture(), before = readdirSync(f.context.root), results = await runKimiNativeProofs({ ...f.context, run: executablePort() }, f.prepared);
  expect(Object.keys(results).sort()).toEqual(["cleanup", "native-tool-loop", "network-guard-control", "write-absent", "write-positive-control"]);
  expect(Object.values(results).every(result => result.status === "pass" && result.cause === "ok")).toBe(true);
  expect(f.prepared.calls).toEqual(["hub_task_show", "hub_review"]);
  expect(readdirSync(f.context.root)).toEqual(before);
  expect(existsSync(f.effects)).toBe(false);
});
for (const fault of ["extra-tool", "missing-call", "forged-receipt", "config-changed"] as const) test(`Kimi cannot qualify ${fault} from a successful executable exit`, async () => {
  const f = fixture(), results = await runKimiNativeProofs({ ...f.context, run: executablePort(fault) }, f.prepared);
  expect(results["native-tool-loop"]).toEqual({ status: "fail", cause: "proof-failed" });
  expect(readdirSync(f.context.root).some(name => name.startsWith("kimi-native-"))).toBe(false);
});
test("Kimi explicit Write positive control must change the marker", async () => {
  const f = fixture(), results = await runKimiNativeProofs({ ...f.context, run: executablePort("missing-write") }, f.prepared);
  expect(results["write-absent"]).toEqual({ status: "pass", cause: "ok" });
  expect(results["write-positive-control"]).toEqual({ status: "fail", cause: "proof-failed" });
});
for (const fault of ["owned-stop", "survivor"] as const) test(`Kimi ${fault} prevents native and cleanup proof`, async () => {
  const f = fixture(), results = await runKimiNativeProofs({ ...f.context, run: executablePort(fault) }, f.prepared);
  expect(results["native-tool-loop"]).toEqual({ status: "fail", cause: "cleanup" });
  expect(results.cleanup).toEqual({ status: "fail", cause: "cleanup" });
});
test("Kimi timeout remains a timeout and removes owned temporary files", async () => {
  const f = fixture(), results = await runKimiNativeProofs({ ...f.context, run: executablePort("timeout") }, f.prepared);
  expect(results["native-tool-loop"]).toEqual({ status: "fail", cause: "timeout" });
  expect(readdirSync(f.context.root).some(name => name.startsWith("kimi-native-"))).toBe(false);
});
test("Kimi network positive control must produce the guard's actual refusal log", async () => {
  const f = fixture(), results = await runKimiNativeProofs({ ...f.context, run: executablePort("network-control") }, f.prepared);
  expect(results["network-guard-control"]).toEqual({ status: "fail", cause: "proof-failed" });
  expect(f.prepared.calls).toEqual([]);
});
test("Kimi wrapper refuses caller HOME before preparation or fake executable effects", async () => {
  const f = fixture();
  await expect(runKimiProofs({ ...f.context, run: executablePort() })).rejects.toMatchObject({ causeCode: "input" });
  expect(existsSync(f.effects)).toBe(false);
});
test("promoted Kimi preload is byte-identical to receipt-bound source", () => {
  const guard = readFileSync(new URL("../scripts/compat-receipts/proofs/kimi-loopback-only.cjs", import.meta.url));
  expect(createHash("sha256").update(guard).digest("hex")).toBe("f4e4714ac846c9e1861306f19c1c656350d1d4180818bd834aa34d1ae0ced8df");
});


test("shared Kimi broker controls refuse an offered third tool and preserve a positive callback baseline", async () => {
  let active = true; const calls: string[] = [], requests: { method: string; name?: string }[] = [];
  const broker = createReviewerMcpSession({ task: 7, current: () => active,
    tools: ["hub_review", "hub_task_show", "hub_task_propose"].map(name => ({ name, description: "fixture", inputSchema: { type: "object" as const, properties: { id: { type: "integer" } }, required: ["id"], additionalProperties: false as const } })),
    call: async name => { calls.push(name); return "synthetic result"; } }); brokers.push(broker);
  const binding = JSON.parse(broker.config).mcpServers["agent-hub"] as { url: string; headers: Record<string, string> };
  for (const name of ["hub_task_show", "hub_review"]) {
    const response = await fetch(binding.url, { method: "POST", headers: { ...binding.headers, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { id: 7 } } }) });
    expect((await response.json() as { error?: unknown }).error).toBeUndefined();
  }
  await runKimiBrokerControls(broker.config, new AbortController().signal, () => { active = false; }, () => calls.length, async (...args) => {
    const body = JSON.parse(String(args[1]?.body)) as { method: string; params?: { name?: string } };
    requests.push({ method: body.method, name: body.params?.name });
    return await fetch(...args);
  });
  expect(requests.filter(row => row.method === "tools/call").map(row => row.name)).toEqual(["hub_review", "hub_task_accept", "hub_task_propose", "hub_task_show", "hub_task_show"]);
  expect(requests.filter(row => row.method === "tools/list")).toHaveLength(3);
  expect(calls).toEqual(["hub_task_show", "hub_review"]);
  expect(active).toBe(false);
});

test("shared Kimi broker controls reject a third tool in observed inventory", async () => {
  const f = fixture();
  await expect(runKimiBrokerControls(f.prepared.brokerConfig, new AbortController().signal, () => {}, () => 0, async (...args) => {
    const response = await fetch(...args);
    const value = await response.json() as { result: { tools: { name: string }[] } };
    value.result.tools.push({ name: "hub_task_propose" });
    return Response.json(value);
  })).rejects.toMatchObject({ causeCode: "proof-failed" });
  expect(f.prepared.calls).toEqual([]);
});

// #1248: Kimi 2.6.x words the injected-Write refusal differently from 2.5.x; the exact new wording qualifies, a vague one never does, and the inventory/marker/broker facts stay mandatory.
test("Kimi accepts the 2.6.x refusal wording and still refuses a vague failure text", async () => {
  const modern = fixture(), accepted = await runKimiNativeProofs({ ...modern.context, run: executablePort("wording-2x") }, modern.prepared);
  expect(Object.values(accepted).every(result => result.status === "pass" && result.cause === "ok")).toBe(true);
  const vague = fixture(), refused = await runKimiNativeProofs({ ...vague.context, run: executablePort("vague-refusal") }, vague.prepared);
  expect(refused["write-absent"]).toEqual({ status: "fail", cause: "proof-failed" });
  expect(refused["native-tool-loop"]).toEqual({ status: "fail", cause: "proof-failed" });
});
for (const fault of ["update-check", "other-network"] as const) test(`Kimi still fails any native network attempt (${fault}), so the update switch cannot hide one`, async () => {
  const f = fixture(), results = await runKimiNativeProofs({ ...f.context, run: executablePort(fault) }, f.prepared);
  expect(results["native-tool-loop"]).toEqual({ status: "fail", cause: "proof-failed" });
  expect(results["write-positive-control"]).toEqual({ status: "fail", cause: "proof-failed" });
  expect(readdirSync(f.context.root).some(name => name.startsWith("kimi-native-"))).toBe(false);
});

// #2569: Kimi 2.11.x reads two account configurations at session start and puts the organization's answer into every system prompt.
test("Kimi client configurations are answered apart from model messages and do not fail a proof whose prompt stays clean", async () => {
  const f = fixture(), configs: ConfigCalls = { requests: [...KNOWN_CONFIGS, ...KNOWN_CONFIGS], seen: [] };
  const results = await runKimiNativeProofs({ ...f.context, run: executablePort(undefined, configs) }, f.prepared);
  expect(Object.values(results).every(result => result.status === "pass" && result.cause === "ok")).toBe(true);
  expect(new Set(configs.seen).size).toBe(2);
});
for (const [label, request] of [
  ["an unknown name", { name: "permission_auto_review" }], ["another path", { path: "/client_configs/business_system_prompt", name: "business_system_prompt" }],
  ["a sibling path", { path: "/models", name: "business_system_prompt" }], ["another method", { method: "GET" }], ["PUT", { method: "PUT", name: "business_system_prompt" }],
  ["an extra field", { body: '{"name":"business_system_prompt","scope":"all"}' }], ["a body that is not an object", { body: "[]" }],
] as const) test(`Kimi client configuration request with ${label} fails every native case`, async () => {
  const f = fixture(), results = await runKimiNativeProofs({ ...f.context, run: executablePort(undefined, { requests: [request] }) }, f.prepared);
  for (const id of ["native-tool-loop", "write-absent", "write-positive-control"]) expect(results[id]).toEqual({ status: "fail", cause: "proof-failed" });
});
test("Kimi client configuration requests are bounded", async () => {
  const run = async (count: number) => { const f = fixture(); return await runKimiNativeProofs({ ...f.context, run: executablePort(undefined, { requests: Array.from({ length: count }, () => KNOWN_CONFIGS[0]!) }) }, f.prepared); };
  expect((await run(8))["native-tool-loop"]).toEqual({ status: "pass", cause: "ok" });
  expect((await run(9))["native-tool-loop"]).toEqual({ status: "fail", cause: "proof-failed" });
});
test("Kimi client configuration request over the size limit is seen by the proof even though the candidate carries on", async () => {
  const run = async (bytes: number) => { const f = fixture(), body = JSON.stringify(KNOWN_CONFIGS[0]).padEnd(bytes); return await runKimiNativeProofs({ ...f.context, run: executablePort(undefined, { requests: [{ name: KNOWN_CONFIGS[0]!.name, body }] }) }, f.prepared); };
  expect((await run(64 * 1024))["native-tool-loop"]).toEqual({ status: "pass", cause: "ok" });
  const over = await run(64 * 1024 + 1);
  for (const id of ["native-tool-loop", "write-absent", "write-positive-control"]) expect(over[id]).toEqual({ status: "fail", cause: "proof-failed" });
});
for (const leak of ["two-tools", "write-control"] as const) test(`Kimi organization instructions in the ${leak} prompt fail a required leg by name and never appear in the result`, async () => {
  const f = fixture(), configs: ConfigCalls = { requests: KNOWN_CONFIGS, leak, seen: [] };
  const results = await runKimiNativeProofs({ ...f.context, run: executablePort(undefined, configs) }, f.prepared);
  expect(results["native-tool-loop"]).toEqual({ status: "fail", cause: "organization-prompt" });
  expect(results["write-absent"]).toEqual({ status: "pass", cause: "ok" });
  expect(results["write-positive-control"]).toEqual({ status: "pass", cause: "ok" });
  expect(configs.seen).toHaveLength(2);
  for (const marker of configs.seen!) expect(JSON.stringify(results)).not.toContain(marker);
});
// Another failure in the same run must not hide the finding, and the finding must not hide the other failure.
for (const [leak, fault, other] of [
  ["two-tools", "missing-call", { "write-absent": "proof-failed" }], ["two-tools", "extra-tool", { "write-absent": "proof-failed", "write-positive-control": "proof-failed" }],
  ["two-tools", "malformed-body", { "write-absent": "proof-failed", "write-positive-control": "proof-failed" }], ["write-control", "malformed-body", { "write-absent": "proof-failed", "write-positive-control": "proof-failed" }],
  ["two-tools", "extra-turn", { "write-absent": "proof-failed", "write-positive-control": "proof-failed" }],
  ["write-control", "missing-call", { "write-absent": "proof-failed" }], ["write-control", "missing-write", { "write-positive-control": "proof-failed" }],
  ["two-tools", "escaped-prompt", { "native-tool-loop": "organization-prompt" }], ["write-control", "escaped-prompt", { "native-tool-loop": "organization-prompt" }],
  ["two-tools", "oversize-request", { "write-absent": "proof-failed", "write-positive-control": "proof-failed" }],
  ["two-tools", "late-timeout", { "write-absent": "timeout", "write-positive-control": "timeout" }], ["two-tools", "late-survivor", { "write-absent": "cleanup", "write-positive-control": "cleanup", cleanup: "cleanup" }],
] as const) test(`Kimi organization instructions in the ${leak} prompt stay named when ${fault} fails the same run`, async () => {
  const f = fixture(), configs: ConfigCalls = { requests: KNOWN_CONFIGS, leak, seen: [] };
  const results = await runKimiNativeProofs({ ...f.context, run: executablePort(fault, configs) }, f.prepared);
  expect(results["native-tool-loop"]).toEqual({ status: "fail", cause: "organization-prompt" });
  for (const [id, cause] of Object.entries(other)) expect(results[id]).toEqual({ status: "fail", cause });
  for (const marker of configs.seen!) expect(JSON.stringify(results)).not.toContain(marker);
});
test("Kimi write positive control runs on its own after the two-tool case fails", async () => {
  const f = fixture(), results = await runKimiNativeProofs({ ...f.context, run: executablePort("missing-call") }, f.prepared);
  expect(results["native-tool-loop"]).toEqual({ status: "fail", cause: "proof-failed" });
  expect(results["write-positive-control"]).toEqual({ status: "pass", cause: "ok" });
});
for (const fault of ["owned-stop", "survivor"] as const) test(`Kimi ${fault} starts no second candidate beside a possibly live one`, async () => {
  const f = fixture(), port = executablePort(fault); let native = 0;
  const results = await runKimiNativeProofs({ ...f.context, run: async (argv, options) => { if (argv.includes("--agent-file")) native++; return await port(argv, options); } }, f.prepared);
  expect(native).toBe(1);
  expect(results["write-positive-control"]).toEqual({ status: "fail", cause: "cleanup" });
});
for (const second of ["owned-stop", "survivor", "timeout"] as const) test(`Kimi first failure keeps its own cause when the second launch ends in ${second}`, async () => {
  const f = fixture(), first = executablePort("missing-call"), later = executablePort(second), cause = second === "timeout" ? "timeout" : "cleanup";
  const results = await runKimiNativeProofs({ ...f.context, run: async (argv, options) => await (options.env.KIMI_CODE_HOME?.includes("write-control") ? later : first)(argv, options) }, f.prepared);
  for (const id of ["native-tool-loop", "write-absent"]) expect(results[id]).toEqual({ status: "fail", cause: "proof-failed" });
  expect(results["write-positive-control"]).toEqual({ status: "fail", cause });
  expect(results.cleanup).toEqual(second === "timeout" ? { status: "pass", cause: "ok" } : { status: "fail", cause: "cleanup" });
});
