import { expect, test } from "bun:test";
import { once } from "node:events";
import { createConnection } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlClient, readControl } from "../src/hub/control-client.ts";
import { realPath } from "../src/hub/project.ts";
import { processLiveness, processSignature } from "../src/pi/process-signature.ts";
import { untilThrowLoopSleepIntervalAsyncP1 as until } from "./helpers/until.ts";

async function withReceipt(
  mode: "delay" | "chunked" | "fetch" | "control-ws" | "mcp",
  action: (root: string, state: (id: string) => string) => Promise<void>,
) {
  const root = realPath(mkdtempSync(mode === "mcp" ? "/tmp/ahr-" : join(tmpdir(), "ahub-host-receipt-")));
  const home = join(root, "home");
  mkdirSync(home);
  const env = { PATH: process.env.PATH, HOME: home, TMPDIR: root, AGENTHUB_HOME: join(home, "hub"),
    AMEM_HOME: join(home, "amem"), CLAUDE_CONFIG_DIR: join(home, "claude"), CODEX_HOME: join(home, "codex"),
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "fakes/host-receipt.ts"), mode, root, "2"], {
    env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const stderr = new Response(child.stderr).text();
  let signature = processSignature(child.pid);
  try {
    await until(() => Bun.file(join(root, "ready.json")).exists(), `${mode} host ready`, 1500);
    signature = processSignature(child.pid) ?? signature;
    await action(root, id => join(root, id, ".agenthub", "state"));
  } finally {
    if (signature && processLiveness(child.pid, signature) === "live") child.kill("SIGTERM");
    const exited = child.exited.then(() => true);
    const stopped = await Promise.race([exited, Bun.sleep(16_000).then(() => false)]);
    if (!stopped && signature && processLiveness(child.pid, signature) === "live") child.kill("SIGKILL");
    if (stopped || await Promise.race([exited, Bun.sleep(2000).then(() => false)])) {
      rmSync(root, { recursive: true, force: true });
    }
    expect(stopped, stopped ? await stderr : "fixture host failed to stop gracefully").toBe(true);
  }
}

for (const mode of ["delay", "chunked"] as const) {
  test(`#1779 AC7 B answers while A is in the ${mode} startup probe`, () => withReceipt(mode, async (root, state) => {
    const b = await ControlClient.connect(state("B"), { role: "console" });
    try {
      const before = (await b.request({ t: "status" })).status;
      writeFileSync(join(root, "go"), "");
      await until(() => Bun.file(join(root, "phase-start.json")).exists(), "A startup probe began", 800);
      const queried = Date.now(), start = performance.now();
      const during = (await b.request({ t: "status" })).status;
      const elapsedMs = performance.now() - start, answered = Date.now();
      await until(() => Bun.file(join(root, "phase-end.json")).exists(), "A startup probe ended", 1200);
      const began = (await Bun.file(join(root, "phase-start.json")).json()).at;
      const ended = (await Bun.file(join(root, "phase-end.json")).json()).at;
      console.log(JSON.stringify({ mode, elapsedMs, phaseMs: ended - began, queriedAfterStartMs: queried - began, answeredBeforeEndMs: ended - answered }));
      expect(during.instanceId).toBe(before.instanceId);
      expect(during.hostId).toBe(before.hostId);
      expect(queried).toBeGreaterThanOrEqual(began);
      expect(answered).toBeLessThan(ended);
      expect(ended - began).toBeGreaterThanOrEqual(4900);
      expect(elapsedMs).toBeLessThanOrEqual(250);
    } finally { b.close(); }
  }), 30_000);
}

for (const mode of ["fetch", "control-ws", "mcp"] as const) {
  test(`#1779 AC4 contains a throw in A's ${mode} callback`, () => withReceipt(mode, async (root, state) => {
    const a = readControl(state("A"));
    if (!a) throw new Error("fixture A did not publish its control endpoint");
    let http: number | string | undefined;
    if (mode === "fetch") {
      try {
        const response = await fetch(`${a.url.replace(/^ws:/, "http:")}/host-receipt-fault`, { signal: AbortSignal.timeout(1500) });
        http = response.status;
        await response.text();
      } catch (error) { http = error instanceof Error ? error.name : "unknown"; }
    } else if (mode === "mcp") {
      const { mcpSocket, mcpServing } = await Bun.file(join(state("A"), "status.json")).json();
      expect(mcpServing).toBe(true);
      const socket = createConnection(mcpSocket);
      try {
        await once(socket, "connect", { signal: AbortSignal.timeout(2_000) });
        const closed = once(socket, "close", { signal: AbortSignal.timeout(3_000) });
        socket.write(`${JSON.stringify({ v: 1, mode: "tools", peer: "codex", pid: process.pid, ppid: process.ppid,
          cwd: join(root, "A"), token: a.token })}\n`);
        // tools/list makes the authenticated in-process client ask the shared control handler for status.
        socket.write('{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n');
        await closed;
      } finally { socket.destroy(); }
    } else {
      const connection = await ControlClient.connect(state("A"), { role: "console" });
      try { await connection.request({ t: "host-receipt-fault" }, 150).catch(() => undefined); }
      finally { connection.close(); }
    }
    writeFileSync(join(root, "go"), "");
    await until(() => Bun.file(join(root, "outcome.json")).exists(), "host processed callback");
    const outcome = await Bun.file(join(root, "outcome.json")).json();
    console.log(JSON.stringify({ mode, http, ...outcome }));
    if (mode !== "fetch") {
      expect(outcome).toEqual({
        running: ["B"],
        logs: [`uncaught exception in project A; stopping that project only: host receipt ${mode} fault in A`],
      });
      const b = await ControlClient.connect(state("B"), { role: "console" });
      try { expect((await b.request({ t: "status" })).status.projectId).toBe("B"); }
      finally { b.close(); }
    } else {
      expect(http).toBe(500);
      expect(outcome).toEqual({ running: ["A", "B"], logs: [] });
    }
  }), 30_000);
}
