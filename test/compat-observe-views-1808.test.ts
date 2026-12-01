import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realPath } from "../src/hub/project.ts";

// #1808 AC3 (views half): an `observe` entry never refuses, and `ahub agents` and `ahub doctor` still show the drift. No real COMPAT entry is observe yet (T3 adds them),
// so each child process swaps one entry's gate before it loads the CLI. The CLI is a fixture on PATH that prints a version nothing verifies. No native binary or home is read.
const FIXTURE_VERSION = "99.0.0";
async function run(command: "agents" | "doctor", observe: boolean) {
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-observe-views-")));
  try {
    mkdirSync(join(root, ".agenthub")); mkdirSync(join(root, "bin"));
    writeFileSync(join(root, ".agenthub/config.json"), "{}");
    writeFileSync(join(root, ".agenthub/config.local.json"), JSON.stringify({ memory: { enabled: false }, mlx: { enabled: false }, omniroute: { urls: [], access_hosts: [] } }));
    for (const name of ["bun", "claude", "codex", "kimi", "jcode", "qwen", "agy", "dot"]) writeFileSync(join(root, "bin", name), '#!/bin/sh\ncase "$1" in --version) echo "fixture 1.0";; plugin) echo "[]";; esac\n', { mode: 0o755 });
    writeFileSync(join(root, "bin", "pi"), `#!/bin/sh\ncase "$1" in --version) echo "${FIXTURE_VERSION}";; esac\n`, { mode: 0o755 });
    const wrapper = join(root, "observe.ts"), cli = join(import.meta.dir, "../src/cli/main.ts"), compat = join(import.meta.dir, "../src/adapters/compat.ts");
    writeFileSync(wrapper, `import { COMPAT } from ${JSON.stringify(compat)};
${observe ? 'Object.defineProperty(COMPAT, "pi", { value: { ...COMPAT.pi, gate: "observe" }, configurable: true, enumerable: true, writable: true });' : ""}
await import(${JSON.stringify(cli)});`);
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: root, AGENTHUB_HOME: join(root, "home"), AMEM_HOME: join(root, "mem"), PATH: `${join(root, "bin")}:${process.env.PATH}` };
    for (const marker of ["AGENTHUB_PEER_ID", "AGENTHUB_CHANNEL", "AGENTHUB_DELIVERY_ONLY", "CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "AGENTHUB_PROJECT_DIR", "AGENTHUB_STATE_DIR", "AGENTHUB_INSTANCE_ID", "AGENTHUB_LAUNCH_ID", "AGENTHUB_OMNIROUTE_URL"]) delete env[marker];
    const child = Bun.spawn([process.execPath, wrapper, command, "--json"], { cwd: root, env, stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, stdout, stderr };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test("ahub agents shows an observed row as ok and an unobserved one as refused", async () => {
  const watched = await run("agents", true), gated = await run("agents", false);
  expect(watched.stderr).toBe(""); expect(gated.stderr).toBe("");
  const row = (text: string) => (JSON.parse(text) as { id: string; ok: boolean; state: string; version?: string; note?: string; reason?: string }[]).find(item => item.id === "pi")!;
  expect(row(watched.stdout)).toMatchObject({ id: "pi", ok: true, state: "observed", version: FIXTURE_VERSION });
  expect(row(watched.stdout).note).toContain("watched, not verified");
  expect(row(gated.stdout)).toMatchObject({ id: "pi", ok: false, state: "refused", version: FIXTURE_VERSION });
});

test("ahub doctor shows the observed drift as a row that does not fail, and the gated one as a failure", async () => {
  const watched = await run("doctor", true), gated = await run("doctor", false);
  const piRow = (text: string) => (JSON.parse(text) as { name: string; level: string; detail: string }[]).find(item => item.name === "pi version");
  expect(watched.stderr).toBe(""); expect(gated.stderr).toBe("");
  const seen = piRow(watched.stdout), refused = piRow(gated.stdout);
  expect(seen).toBeDefined();
  expect(seen!.level).not.toBe("fail");
  expect(seen!.detail).toContain("watched, not verified");
  expect(refused).toBeDefined();
  expect(refused!.level).toBe("fail");
  expect(refused!.detail).toContain("Version not verified");
});

test("the ahub agents table names an observed row's state and note, and never calls it verified", async () => {
  const { describe } = await import("../src/adapters/compat.ts");
  const { renderAgents } = await import("../src/cli/agents-output.ts");
  const { paint } = await import("../src/cli/console-state.ts");
  const text = renderAgents([
    { id: "pi", executable: "/bin/pi", verdict: { ok: true, state: "observed", version: "99.0.0", note: "Pi 99.0.0 is watched, not verified; nothing is refused" }, policy: describe("pi") },
    { id: "kimi-review", executable: "/bin/kimi", verdict: { ok: true, state: "verified", version: "2.8.1" }, policy: describe("kimi-review") },
  ]).map(line => paint(line, false)).join("\n");
  // Columns: AGENT VERSION STATE POLICY DETAIL. The POLICY column starts with the word "verified" for every row, so the state is read as the third cell.
  const cells = (id: string) => text.split("\n").find(line => line.startsWith(id + " "))!.trim().split(/\s{2,}/);
  expect(cells("pi").slice(0, 3)).toEqual(["pi", "99.0.0", "observed"]);
  expect(cells("kimi-review").slice(0, 3)).toEqual(["kimi-review", "2.8.1", "verified"]);
  expect(text).toContain("watched, not verified");
});
