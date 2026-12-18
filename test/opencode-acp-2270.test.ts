import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { AcpPeer } from "../src/adapters/acp.ts";
import { configuredAcpDefinitions } from "../src/adapters/configured-acp.ts";
import { loadPresets, presetDeclaration } from "../src/adapters/presets.ts";
import { shellQuote } from "../src/cli/shell-quote.ts";
import { newEnvelope } from "../src/hub/envelope.ts";
import type { DeliveryReceipt } from "../src/hub/peers.ts";
import { realPath } from "../src/hub/project.ts";
import { gitProject } from "./fakes/git-project.ts";
import { until8000MsAt20MsWithLabel as until } from "./helpers/until.ts";

const native = process.env.AHUB_TEST_OPENCODE_2270;
const preset = loadPresets().find(row => row.id === "opencode")!;
type Proof = "missing" | "empty" | "mismatch" | "exact";

function model(token: string) {
  let calls = 0, returns = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== "/v1/chat/completions") return new Response(null, { status: 404 });
      const body = await request.json() as {
        tools?: { function: { name: string } }[];
        messages: { role: string; content: unknown }[];
        stream?: boolean;
      };
      const name = body.tools?.find(tool => /(^|_)lookup$/.test(tool.function.name))?.function.name;
      const received = body.messages.some(m => m.role === "tool" && JSON.stringify(m.content).includes(token));
      // Ancillary requests (title, summary) do not participate in the synthetic turn.
      const turn = body.messages.some(m => m.role === "user" && JSON.stringify(m.content).includes("fixture-question"));
      const invoke = turn && name && !received;
      if (invoke) calls++;
      if (turn && received) returns++;
      const message = { role: "assistant", ...(invoke
        ? { tool_calls: [{ index: 0, id: "call_probe", type: "function", function: { name, arguments: '{"key":"fixture"}' } }] }
        : { content: turn && received ? token : "fixture" }) };
      const base = { id: "chatcmpl-probe", model: "mini", created: Math.floor(Date.now() / 1000) };
      const finish = invoke ? "tool_calls" : "stop";
      if (!body.stream) return Response.json({ ...base, object: "chat.completion", choices: [{ index: 0, message, finish_reason: finish }] });
      const chunk = (delta: object, finish_reason: string | null) => "data: " + JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] }) + "\n\n";
      return new Response(chunk(message, null) + chunk({}, finish) + "data: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  return { server, counts: () => ({ calls, returns }) };
}

// Observe the requests and only the keys and equality of the reply. Do not emulate
// a successful load or retain any native session identifier in diagnostics.
function observe(peer: AcpPeer, saved?: string) {
  const wire = peer as unknown as { request(method: string, params: unknown, timeout?: number): Promise<Record<string, unknown>> };
  const request = wire.request.bind(wire);
  const trace = { methods: [] as string[], keys: [] as string[], matches: false };
  wire.request = async (...args) => {
    trace.methods.push(args[0]);
    const result = await request(...args);
    if (args[0] === "session/load") {
      trace.keys = Object.keys(result).sort();
      trace.matches = result.sessionId === saved;
    }
    return result;
  };
  return trace;
}

async function exercise(binary?: string) {
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-opencode-")));
  const home = join(root, "home"), cwd = join(root, "repo"), marker = join(root, "calls");
  const token = "receipt-" + crypto.randomUUID();
  const { server, counts } = model(token);
  try {
    mkdirSync(home); mkdirSync(cwd); mkdirSync(join(root, "bin")); gitProject(cwd);
    const endpoint = "http://127.0.0.1:" + server.port + "/v1";
    writeFileSync(join(cwd, "opencode.json"), JSON.stringify({
      model: "fixture/mini", small_model: "fixture/mini", enabled_providers: ["fixture"], share: "disabled", autoupdate: false,
      provider: { fixture: { npm: "@ai-sdk/openai-compatible", name: "Fixture", options: { baseURL: endpoint, apiKey: "offline" }, models: { mini: { name: "mini", tool_call: true } } } },
    }));
    const mcpServers = [{ name: "probe", command: process.execPath, args: [join(import.meta.dir, "fakes/opencode-mcp-2270.ts"), marker, token], env: [] }];
    function create(proof: Proof, resumeSessionId?: string) {
      const command = join(root, "bin", "opencode");
      // OpenCode also binds a private loopback listener during ACP startup.
      const profile = '(version 1)(allow default)(deny network*)(allow network-bind network-inbound (local ip "localhost:*"))(allow network-outbound (remote ip "localhost:' + server.port + '"))';
      const launch = binary ? ["/usr/bin/sandbox-exec", "-p", profile, binary]
        : [process.execPath, join(import.meta.dir, "fakes/opencode-acp-2270.ts"), endpoint, proof];
      const argv = ["/usr/bin/env", "-i", "HOME=" + home, "TMPDIR=" + root, "PATH=/usr/bin:/bin", "OPENCODE_DISABLE_AUTOUPDATE=1",
        "OPENCODE_DISABLE_MODELS_FETCH=1", "OPENCODE_DISABLE_DEFAULT_PLUGINS=1", "OPENCODE_DISABLE_CLAUDE_CODE=1", "OPENCODE_DISABLE_LSP_DOWNLOAD=1", ...launch];
      writeFileSync(command, "#!/bin/sh\nexec " + argv.map(shellQuote).join(" ") + ' "$@"\n', { mode: 0o700 });
      const declaration = presetDeclaration(preset, command, binary ? "1.19.6" : "0.0.0-fixture");
      const [definition] = configuredAcpDefinitions({ [preset.id]: declaration }, []);
      return definition!.start.create!({ instance: preset.id, projectRoot: cwd, stateDir: join(root, "state"), kindConfig: {}, permission: "ask",
        mcpServers, daemon: { acp: { cwd, cmd: [], resumeSessionId } } }) as AcpPeer;
    }

    const peer = create("missing");
    const trace = observe(peer);
    const receipts: DeliveryReceipt[] = [], replies: unknown[] = [];
    peer.onDelivery = receipt => { receipts.push(receipt); };
    peer.onFinalAnswer = (body, opts, complete) => { replies.push({ body, to: opts?.to, parent: opts?.inReplyTo?.id, complete }); };
    const question = newEnvelope("sender", "fixture-question", { to: [preset.id] });
    let saved: string;
    try {
      await peer.start();
      expect(peer.pendingOwnedProcess).toBe(true);
      saved = peer.nativeSession!;
      expect(!!saved).toBe(true);
      await peer.deliver([question], "delivery");
      await until(() => peer.state === "idle" && receipts.length >= 2, "one synthetic ACP turn");
      expect(counts()).toEqual({ calls: 1, returns: 1 });
      expect(readFileSync(marker, "utf8")).toBe("lookup\n");
      expect(replies).toEqual([{ body: token, to: ["sender"], parent: question.id, complete: true }]);
      expect(receipts).toEqual([{ id: "delivery", state: "accepted" }, { id: "delivery", state: "completed" }]);
      expect(trace.methods).toEqual(["initialize", "session/new", "session/prompt"]);
    } finally { await peer.stop(); }
    expect(peer.state).toBe("offline");
    expect(peer.pendingOwnedProcess).toBe(false);

    const cases: Proof[] = binary ? ["missing"] : ["exact", "missing", "empty", "mismatch"];
    for (const proof of cases) {
      const next = create(proof, saved);
      const load = observe(next, saved);
      try {
        if (proof === "exact") {
          await next.start();
          expect(next.state).toBe("idle");
          expect(next.nativeSession === saved).toBe(true);
        } else {
          const start = next.start();
          await expect(start).rejects.toThrow(/session\/load.*exact.*sessionId.*without --session-id/);
          await expect(start).rejects.toThrow(proof === "mismatch" ? /different ID/ : /no usable ID/);
          expect(next.state).toBe("offline");
          expect(next.nativeSession === undefined).toBe(true);
          expect(next.pendingOwnedProcess).toBe(false);
        }
        expect(load.matches).toBe(proof === "exact");
        expect(load.keys).toEqual(proof === "missing" ? ["configOptions"] : ["configOptions", "sessionId"]);
        expect(load.methods).toEqual(["initialize", "session/load"]);
      } finally { await next.stop(); }
      expect(next.pendingOwnedProcess).toBe(false);
    }
  } finally { server.stop(true); rmSync(root, { recursive: true, force: true }); }
}

test("#2270 OpenCode declaration delivers via stdio MCP and requires exact identity on restart (portable control)", () => exercise(), 20_000);
test.skipIf(!native)("#2270 OpenCode 1.19.6 offline native fresh session and refused load", async () => {
  if (process.platform !== "darwin" || !native || !isAbsolute(native)) throw new Error("native probe requires macOS and an absolute OpenCode path");
  await exercise(native);
}, 20_000);
