import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { realPath } from "../src/hub/project.ts";

for (const code of [4426, 4401, 4403, 4404, 4405, 4409, 4430]) test(code === 4426
  ? "the same MCP transport refuses tools on 4426 and reconnects on the five-minute retry"
  : `bridge close ${code} remains terminal`, async () => {
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-bridge-reconnect-")));
  const scheduled = join(root, "scheduled"), release = join(root, "release");
  const deadline = performance.now() + 7000;
  let compatible = false, hellos = 0, sends = 0, connected = false;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request, owner) {
      if (request.headers.has("origin")) return new Response("forbidden", { status: 403 });
      return owner.upgrade(request) ? undefined : new Response("WebSocket required", { status: 400 });
    },
    websocket: { message(socket, data) {
      const msg = JSON.parse(String(data));
      if (msg.t === "hello") {
        if (msg.token !== "fixture-token") return socket.close(4401, "bad token");
        hellos++;
        if (!compatible) return socket.close(code, "fixture refusal");
        socket.send(JSON.stringify({ rid: msg.rid, t: "welcome", projectId: "fixture", instanceId: "fixture", cwd: root, protocol: msg.v, features: [] }));
        connected = true;
      } else if (msg.t === "send") {
        sends++;
        socket.send(JSON.stringify({ rid: msg.rid, ok: true, targets: ["fixture"] }));
      } else socket.send(JSON.stringify({ rid: msg.rid, ok: false }));
    } },
  });
  const client = new Client({ name: "bridge-mismatch-fixture", version: "0" });
  try {
    writeFileSync(join(root, "status.json"), JSON.stringify({ cwd: root, controlPort: server.port, protocol: 17, projectId: "fixture", instanceId: "fixture" }));
    writeFileSync(join(root, "control-token"), "fixture-token");
    const wrapper = join(root, "bridge.ts");
    writeFileSync(wrapper, `
      import { existsSync, writeFileSync } from "node:fs";
      const sleep = Bun.sleep;
      Bun.sleep = async (ms) => {
        if (ms !== 300000) return sleep(ms);
        writeFileSync(${JSON.stringify(scheduled)}, String(ms));
        while (!existsSync(${JSON.stringify(release)})) await sleep(10);
      };
      await import(${JSON.stringify(join(import.meta.dir, "../src/adapters/claude-channel.ts"))});
    `);
    const transport = new StdioClientTransport({
      command: process.execPath, args: [wrapper], cwd: root,
      env: {
        PATH: process.env.PATH ?? "", HOME: root, TMPDIR: root, AGENTHUB_HOME: root, AGENTHUB_STATE_DIR: root,
        AGENTHUB_PROJECT_DIR: root, AGENTHUB_MODE: "tools", AGENTHUB_PEER_ID: "codex",
      },
      stderr: "pipe",
    });
    let stderr = "";
    transport.stderr?.on("data", chunk => { stderr += chunk.toString(); });
    const until = async (condition: () => boolean, label: string) => {
      while (!condition() && performance.now() < deadline) await Bun.sleep(10);
      if (!condition()) throw new Error(`bridge fixture timed out waiting for ${label}`);
    };
    await client.connect(transport, { timeout: 2000 });
    if (code !== 4426) {
      await until(() => stderr.includes("stopped reconnecting:"), "the terminal refusal");
      expect(hellos).toBe(1);
      expect(existsSync(scheduled)).toBe(false);
      return;
    }
    await until(() => existsSync(scheduled) && readFileSync(scheduled, "utf8") === "300000", "the mismatch retry timer");
    expect(readFileSync(scheduled, "utf8")).toBe("300000");
    expect(hellos).toBe(1);
    const send = () => client.callTool({ name: "hub_send", arguments: { text: "fixture" } }, undefined, { timeout: 2000 });
    expect((await send()).content).toEqual([{ type: "text", text: expect.stringContaining("wire version mismatch") }]);
    expect(sends).toBe(0);

    compatible = true;
    writeFileSync(release, "");
    await until(() => connected && stderr.includes('connected to hub as "codex"'), "the compatible welcome");
    expect((await send()).content).toEqual([{ type: "text", text: "sent to: fixture" }]);
    expect(hellos).toBe(2);
    expect(sends).toBe(1);
  } finally {
    await client.close();
    void server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}, 10_000);

test("tools call on mismatch names the setup and session restart remedy", async () => {
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-bridge-remedy-")));
  const client = new Client({ name: "bridge-remedy-fixture", version: "0" });
  try {
    writeFileSync(join(root, "status.json"), JSON.stringify({ cwd: root, controlPort: 1, protocol: 15, projectId: "fixture", instanceId: "fixture" }));
    writeFileSync(join(root, "control-token"), "fixture-token");
    const transport = new StdioClientTransport({
      command: process.execPath, args: [join(import.meta.dir, "../src/adapters/claude-channel.ts")], cwd: root,
      env: {
        PATH: process.env.PATH ?? "", HOME: root, TMPDIR: root, AGENTHUB_HOME: root, AGENTHUB_STATE_DIR: root,
        AGENTHUB_PROJECT_DIR: root, AGENTHUB_MODE: "tools", AGENTHUB_PEER_ID: "codex",
      },
      stderr: "pipe",
    });
    const detached = Promise.withResolvers<void>();
    let stderr = "";
    transport.stderr?.on("data", chunk => {
      stderr += chunk.toString();
      if (stderr.includes("this session retries every 5 minutes")) detached.resolve();
    });
    await client.connect(transport, { timeout: 2000 });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([detached.promise, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("fixture did not reach the mismatch retry")), 2000);
      })]);
    } finally { clearTimeout(timer); }
    const result = await client.callTool({ name: "hub_send", arguments: { text: "fixture" } }, undefined, { timeout: 2000 });
    expect(result.content).toEqual([{ type: "text", text: expect.stringContaining("run ahub setup and restart this session") }]);
  } finally {
    await client.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 8000);
