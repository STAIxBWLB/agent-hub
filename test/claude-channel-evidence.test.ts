import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runClaudeEntry } from "../src/adapters/definitions/native-cli-entry-claude.ts";
import { buildLaunch, type ClaudeLaunchRecord } from "../src/cli/launch.ts";
import { isClaudeSessionUuid } from "../src/hub/claude-state.ts";
import { claudeChannelEvidence, classifyClaudeParentCommand } from "../src/adapters/claude-channel-evidence.ts";

const launch = "claude --dangerously-load-development-channels plugin:agent-hub@agent-hub";

test("Claude channel evidence requires the exact leading development-channel target", () => {
  expect(classifyClaudeParentCommand(launch)).toBe("development-channel-launch");
  expect(classifyClaudeParentCommand("/opt/bin/claude --dangerously-load-development-channels server:agent-hub --mcp-config config.json")).toBe("development-channel-launch");
  expect(classifyClaudeParentCommand(`${launch} --resume session-123`)).toBe("development-channel-launch");
  for (const command of [
    "claude bg-spare --dangerously-load-development-channels plugin:agent-hub@agent-hub",
    "claude daemon run --origin transient",
    "claude -p --dangerously-load-development-channels plugin:agent-hub@agent-hub",
    `${launch} --print`,
    'claude --append-system-prompt "please run --dangerously-load-development-channels plugin:agent-hub@agent-hub"',
    `${launch} --dangerously-load-development-channels other-server`,
    `${launch} --dangerously-load-development-channels=other-server`,
    `${launch} daemon run`,
    `${launch} --background`,
    `${launch} bg-spare`,
    `${launch}\n--print`,
    `${launch}\0--print`,
    "x".repeat(4097),
    `claude --dangerously-load-development-channels ${"x".repeat(4097)}`,
  ]) expect(classifyClaudeParentCommand(command)).toBe("launch-unverified");
});

test("inherited marker is insufficient and an unreadable parent fails closed", () => {
  const reads: number[] = [];
  expect(claudeChannelEvidence({}, process.ppid, pid => { reads.push(pid); return launch; })).toBe("unknown");
  expect(reads).toHaveLength(0);
  expect(claudeChannelEvidence({ AGENTHUB_CHANNEL: "1" }, process.ppid, pid => { reads.push(pid); return launch; })).toBe("development-channel-launch");
  expect(reads).toEqual([process.ppid]);
  expect(claudeChannelEvidence({ AGENTHUB_CHANNEL: "1" }, process.ppid, () => undefined)).toBe("unknown");
  expect(claudeChannelEvidence({ AGENTHUB_CHANNEL: "1" }, process.ppid, () => { throw new Error("private process text"); })).toBe("unknown");
  expect(claudeChannelEvidence({ AGENTHUB_CHANNEL: "1" }, 1, () => launch)).toBe("unknown");
});


async function observeManagedLaunch(args: string[], leadingArgs: string[] = []) {
  const root = mkdtempSync(join(tmpdir(), "ahub-claude-channel-argv-"));
  const previous = { HOME: process.env.HOME, AGENTHUB_INSTANCE_ID: process.env.AGENTHUB_INSTANCE_ID, AGENTHUB_LAUNCH_ID: process.env.AGENTHUB_LAUNCH_ID };
  const diagnostics: string[] = [];
  const stderr = spyOn(console, "error").mockImplementation((...parts: unknown[]) => { diagnostics.push(parts.join(" ")); });
  const stop = new Error("fixture launch boundary");
  try {
    process.env.HOME = root;
    let original: string[] = [];
    let recorded: string | undefined;
    let observed: ReturnType<typeof buildLaunch> | undefined;
    let beforeSpawn: string[] = [];
    const context = {
      args, cwd: root, stateDir: root, cliDir: import.meta.dir, unattendedEnv: false,
      projectConfig: () => ({}),
      fail: (reason: string) => { throw new Error(reason); },
      helpers: {
        readControl: () => ({ instanceId: "fixture" }),
        prepareTerminalLaunch: async () => undefined,
        claudeObservationHooks: () => undefined,
        buildLaunch: (...parameters: Parameters<typeof buildLaunch>) => {
          const launch = buildLaunch(...parameters);
          launch.args.unshift(...leadingArgs);
          original = [...launch.args];
          return launch;
        },
        processSignature: () => "fixture",
        recordClaudeLaunch: (_dir: string, record: ClaudeLaunchRecord) => { recorded = record.nativeSessionId; },
        cleanupStaleClaudeSettings: () => {},
        nativeLaunchEnv: () => ({}),
        childEnv: () => ({}),
        cleanupClaudeSettings: () => {},
        runClaudeLaunch: async (launch: ReturnType<typeof buildLaunch>) => { observed = launch; beforeSpawn = [...diagnostics]; throw stop; },
      },
    } as unknown as Parameters<typeof runClaudeEntry>[0];
    await expect(runClaudeEntry(context)).rejects.toThrow("fixture launch boundary");
    if (!observed) throw new Error("managed launch was not observed");
    return { original, recorded, observed, beforeSpawn };
  } finally {
    stderr.mockRestore();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
}

test("managed Claude keeps channel launch evidence and records the native session from argv", async () => {
  const selected = crypto.randomUUID();
  const cases = [
    { args: [], generated: true },
    { args: ["--model", "sonnet"], generated: true },
    { args: ["--model", "sonnet", "--", "prompt"], generated: true },
    { args: ["--session-id", selected], session: selected },
    { args: ["--resume", selected], session: selected },
    { args: ["--continue"] },
  ];
  for (const { args, generated, session } of cases) {
    const { original, recorded, observed, beforeSpawn } = await observeManagedLaunch(args);
    expect(classifyClaudeParentCommand([observed.cmd, ...observed.args].join(" "))).toBe("development-channel-launch");
    expect(beforeSpawn).toEqual([]);
    if (generated) {
      expect(isClaudeSessionUuid(recorded)).toBe(true);
      const separator = original.indexOf("--");
      const index = separator < 0 ? original.length : separator;
      expect(observed.args).toEqual([...original.slice(0, index), "--session-id", recorded!, ...original.slice(index)]);
    } else {
      expect(observed.args).toEqual(original);
      expect(recorded).toBe(session);
    }
  }
});

test("managed Claude warns before spawning when the development-channel flag is displaced", async () => {
  const { observed, beforeSpawn } = await observeManagedLaunch([], ["--model", "private-fixture-value"]);
  expect(classifyClaudeParentCommand([observed.cmd, ...observed.args].join(" "))).toBe("launch-unverified");
  expect(beforeSpawn).toHaveLength(1);
  expect(beforeSpawn[0]).toContain("launch-unverified at argv[1]");
  expect(beforeSpawn[0]).toContain(`ahub claude --session-id "$(uuidgen | tr 'A-Z' 'a-z')"`);
  expect(beforeSpawn[0]).toContain("report it on #1798");
  expect(beforeSpawn[0]).not.toContain("private-fixture-value");
});
