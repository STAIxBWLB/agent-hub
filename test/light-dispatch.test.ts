import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { findForbiddenChains } from "../scripts/check-import-graph.ts";
import { detectCliIdentity } from "../src/cli/identity.ts";
import { isLightInvocation } from "../src/cli/light-dispatch.ts";
import { VERSION } from "../src/version.ts";

// #1778 T7: version and the person's instruction-hook reach their module without main.ts.
const root = join(import.meta.dir, "..");
const lightPath = ["src/cli/light-dispatch.ts", "src/cli/commands/version.ts", "src/cli/commands/instruction-hook.ts"];
const shared = ["src/cli/main.ts", "src/hub/config.ts"];

test("the light dispatch path reaches neither main.ts nor config.ts statically", () => {
  expect(findForbiddenChains(root, lightPath, shared).map(item => item.chain.join(" -> "))).toEqual([]);
});

test("the import-graph check names the path when main.ts becomes reachable from the light dispatch", () => {
  const temp = mkdtempSync(join(tmpdir(), "ahub-light-"));
  try {
    const write = (file: string, text: string) => { const path = join(temp, file); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
    write("src/cli/light-dispatch.ts", 'import "./shared.ts";');
    write("src/cli/shared.ts", 'export { main } from "./main.ts";');
    write("src/cli/main.ts", "export const main = 1;");
    write("src/hub/config.ts", "export {};");
    expect(findForbiddenChains(temp, ["src/cli/light-dispatch.ts"], shared).map(item => item.chain.join(" -> "))).toEqual(["src/cli/light-dispatch.ts -> src/cli/shared.ts -> src/cli/main.ts"]);
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

test("the light gate holds exactly when detectCliIdentity says the caller is the person's own shell", () => {
  const markers = ["AGENTHUB_PEER_ID", "CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID"] as const;
  const values: Record<string, string[]> = { AGENTHUB_PEER_ID: ["codex", "claude", "BAD ID"], CLAUDECODE: ["1", "0"], CLAUDE_CODE_SESSION_ID: ["abc", ""], CODEX_THREAD_ID: ["t", ""] };
  const cases: Record<string, string>[] = [{}];
  for (const marker of markers) for (const value of values[marker]!) cases.push({ [marker]: value });
  cases.push({ CLAUDECODE: "1", CODEX_THREAD_ID: "t" }, { AGENTHUB_PEER_ID: "codex", CODEX_THREAD_ID: "t" }, { AGENTHUB_HOME: "/x", PATH: "/bin" });
  for (const env of cases) {
    const person = detectCliIdentity(env).role === "console";
    expect(isLightInvocation(["version"], env), JSON.stringify(env)).toBe(person);
  }
  for (const extra of ["AGENTHUB_RECOVERY_CONDUCTOR", "AGENTHUB_RECOVERY_OPERATION", "AGENTHUB_INSTRUCTED_IPC", "AGENTHUB_PROJECT_DIR"]) expect(isLightInvocation(["version"], { [extra]: "1" })).toBe(false);
});

test("only a bare light command is light; flags, operands and other commands are not", () => {
  expect(isLightInvocation(["version"], {})).toBe(true);
  expect(isLightInvocation(["--version"], {})).toBe(true);
  expect(isLightInvocation(["instruction-hook"], {})).toBe(true);
  for (const argv of [["version", "--json"], ["--project", "x", "version"], ["--live-test", "instruction-hook"], ["help"], ["status"], []]) expect(isLightInvocation(argv, {})).toBe(false);
});

const run = (args: string[], env: Record<string, string>) => Bun.spawnSync([process.execPath, join(root, "src/cli/main.js"), ...args], { env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env }, stdin: "ignore", cwd: root });

test("the light path prints the same version and the hook is a silent no-op for the person", () => {
  for (const arg of ["version", "--version"]) {
    const result = run([arg], {});
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toBe(`${VERSION}\n`);
  }
  const hook = run(["instruction-hook"], {});
  expect(hook.exitCode).toBe(0);
  expect(hook.stdout.toString() + hook.stderr.toString()).toBe("");
});

test("an agent-marked caller still takes the shared path with the same answer", () => {
  const result = run(["version"], { CLAUDECODE: "1" });
  expect(result.stdout.toString()).toBe(`${VERSION}\n`);
});

test("main.js and light-dispatch.ts carry the same marker pattern and light command list", () => {
  const { readFileSync } = require("node:fs") as typeof import("node:fs");
  const js = readFileSync(join(root, "src/cli/main.js"), "utf8"), ts = readFileSync(join(root, "src/cli/light-dispatch.ts"), "utf8");
  const pattern = (text: string) => /\/\^\(\?:AGENTHUB_[^/]*\//.exec(text)?.[0];
  expect(pattern(js)).toBeDefined();
  expect(pattern(js)).toBe(pattern(ts));
  expect(/\["version", "--version", "instruction-hook"\]/.test(js)).toBe(true);
  expect(/new Set\(\["version", "--version", "instruction-hook"\]\)/.test(ts)).toBe(true);
});

test("a copy of main.js without its siblings still runs the fenced main.ts for an instructed child", () => {
  const temp = mkdtempSync(join(tmpdir(), "ahub-light-fence-"));
  try {
    const { copyFileSync } = require("node:fs") as typeof import("node:fs");
    copyFileSync(join(root, "src/cli/main.js"), join(temp, "main.js"));
    writeFileSync(join(temp, "main.ts"), 'console.log("shared");');
    const result = Bun.spawnSync([process.execPath, join(temp, "main.js"), "version"], { env: { PATH: process.env.PATH ?? "", AGENTHUB_INSTRUCTED_IPC: "1" }, stdin: "ignore" });
    expect(result.stdout.toString().trim()).toBe("shared");
  } finally { rmSync(temp, { recursive: true, force: true }); }
});
