import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { specsBlock, upsertBlock } from "../src/cli/init.ts";

const read = (path: string) => readFileSync(join(import.meta.dir, "..", path), "utf8");
const instructions = read("AGENTS.md");
const index = read("docs/agent-notes/paths.md");
const rootBytes = 12_000;

test("the complete repository instructions fit the byte budget after init", () => {
  const refreshed = specsBlock(upsertBlock(instructions, read("templates/AGENTS.block.md")), true);
  expect(refreshed).toBe(instructions);
  expect(instructions.match(/<!-- AGENT_HUB:BEGIN/g)).toHaveLength(1);
  expect(Buffer.byteLength(refreshed)).toBeLessThanOrEqual(rootBytes);
});

test("Kimi startup fits with a synthetic 12 KiB personal file, paths and separator", () => {
  // Kimi Code 2.10.0 measures the joined UTF-8 text. Never consult a developer's home.
  const part = (path: string, body: string) => `<!-- From: ${path} -->\n${body.trim()}`;
  const personal = part("/home/example/.kimi-code/AGENTS.md", "가".repeat(4096));
  const bytes = (body: string) => Buffer.byteLength(personal + "\n\n" + part("/workspace/agent-hub/AGENTS.md", body));
  expect(bytes(instructions)).toBeLessThanOrEqual(32 * 1024);
  expect(bytes("x".repeat(20 * 1024))).toBeGreaterThan(32 * 1024);
});

const required: Record<string, string[]> = {
  benchmarks: ["scripts/benchmarks/", "running a benchmark"],
  adapters: ["src/adapters/", "adding a native peer"],
  bus: ["src/hub/inference.ts", "src/hub/bus.ts", "src/hub/envelope.ts", "reply addressing and priority"],
  "local-worker": ["src/adapters/local-worker.ts", "src/local/"],
  models: ["src/hub/inference.ts", "src/models/"],
  tasks: ["src/hub/tasks.ts"],
  budget: ["src/hub/bus.ts"],
  daemon: ["src/cli/upgrade*.ts", "adding a native peer"],
  "security-review": ["src/hub/envelope.ts", "security pass of any review"],
  tests: ["test/", "src/adapters/conformance/"],
};

function missingTriggers(text: string): string[] {
  const rows = text.split("\n");
  return Object.entries(required).flatMap(([area, triggers]) => {
    const row = rows.find(line => line.includes("`docs/agent-notes/" + area + ".md`"));
    return triggers.filter(t => !row?.includes(t.includes("/") ? "`" + t + "`" : t)).map(t => area + ": " + t);
  });
}

test("short pointers lead to the path index and all applicable area notes", () => {
  expect(instructions).toContain("`docs/agent-notes/paths.md`");
  for (const area of [...Object.keys(required), "dependencies", "workflow"]) {
    expect(instructions).toContain("`" + area + ".md`");
    expect(read("docs/agent-notes/" + area + ".md").trim()).not.toBe("");
  }
  expect(missingTriggers(index)).toEqual([]);
  // The inference path still appears under models if its bus trigger is lost.
  const damaged = index.replace(/(bus\.md`\).*?)`src\/hub\/inference\.ts`/, "$1");
  expect(missingTriggers(damaged)).toEqual(["bus: src/hub/inference.ts"]);
});

test("the root requires all notes for each wiring entry even without an index match", () => {
  const rule = instructions.split("\n").find(line => line.includes("read every note in `docs/agent-notes/`"));
  for (const entry of ["src/hub/daemon.ts", "src/cli/main.ts", "src/cli/command-table.ts", "src/cli/commands", "src/cli/launch.ts"]) {
    expect(rule).toContain("`" + entry + "`");
  }
});
