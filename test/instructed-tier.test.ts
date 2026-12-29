import { expect, test } from "bun:test";
import { parseExactInstruction } from "../src/hub/instructed-exact.ts";

for (const [op, flags, tail] of [["assign", ["--role", "reviewer"], ["kimi"]], ["unassign", ["--revision", "4"], []]] as const) {
  test(`#2443 exact ${op} flags can precede the task id without relaxing operand checks`, async () => {
    const { exactForm, instructedTaskOperation } = await import("../src/hub/instructed-exact.ts");
    const argv = ["task", op, ...flags, "7", ...tail];
    expect(exactForm(argv)).toEqual({ argv, taskId: 7 });
    expect(instructedTaskOperation(argv)).toEqual(instructedTaskOperation(["task", op, "7", ...tail, ...flags]));
    for (const id of ["0", "07", "7x", "9007199254740992"]) expect(exactForm(["task", op, ...flags, id, ...tail])).toBeUndefined();
    expect(exactForm([...argv, ...flags])).toBeUndefined();
    expect(exactForm([...argv, "--unknown", "4"])).toBeUndefined();
    expect(instructedTaskOperation(["other", ...argv.slice(1)])).toBeUndefined();
  });
}

test("exact instructions require run and never interpret shell syntax", () => {
  expect(parseExactInstruction("run task assign 1055 jcode")).toEqual(["task", "assign", "1055", "jcode"]);
  expect(parseExactInstruction("  run   task assign 1055 jcode  ")).toEqual(["task", "assign", "1055", "jcode"]);
  for (const input of ["task assign 1055 jcode", "run", "run --as-user", "run task 'name'", "run task \"name\"", "run task \\name", "run task $HOME", "run task `id`", "run task a&b", "run task a<b", "run task a>b", "run task\nassign", "run task\tassign"]) {
    expect(parseExactInstruction(input)).toBeUndefined();
  }
});

test("exact-mode receipt consumption is atomic and closes on the first use", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { realPath } = await import("../src/hub/project.ts");
  const { InstructionReceipts, instructionHash } = await import("../src/hub/instruction-receipt.ts");
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-exact-")));
  const home = join(root, "home"), cwd = join(root, "project"); mkdirSync(home); mkdirSync(cwd);
  const session = "3004bef3-8884-4e54-bbf2-c5c760a52090", promptId = "3004bef3-8884-4e54-bbf2-c5c760a52091";
  const project = join(home, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-")); mkdirSync(project, { recursive: true });
  const transcript = join(project, `${session}.jsonl`), now = Date.now();
  let clock = now + 2;
  const store = new InstructionReceipts(join(root, "hub.db"), async () => ({ session, transcript, home, cwd, peer: "claude" }), () => clock);
  try {
    expect(store.pending({ session, promptId, transcript, home, cwd, project: cwd, hash: instructionHash("run task assign 1055 jcode") }, now)).toBe(true);
    writeFileSync(transcript, JSON.stringify({ type: "user", uuid: "3004bef3-8884-4e54-bbf2-c5c760a52092", sessionId: session, promptId, version: "2.1.329", timestamp: new Date(now + 1).toISOString(), cwd, isSidechain: false, origin: { kind: "human" }, message: { role: "user", content: "<command-message>agent-hub:ahub</command-message>\n<command-name>/agent-hub:ahub</command-name>\n<command-args>run task assign 1055 jcode</command-args>" } }) + "\n");
    const receipt = await store.forPeer("claude").confirmReceipt(session, now + 2);
    expect(receipt).toBeDefined();
    expect(store.consumeExact(receipt!.id, now + 2)).toBe(true);
    expect(store.consumeExact(receipt!.id, now + 2)).toBe(false);
    expect(store.consume(receipt!.id, now + 2)).toBe(false);
    expect(store.exactCurrent(receipt!.id, now + 2)).toBe(true);
    expect(store.exactCurrent(receipt!.id, now + 600_000)).toBe(false);
    const secondPrompt = "3004bef3-8884-4e54-bbf2-c5c760a52093";
    expect(store.pending({ session, promptId: secondPrompt, transcript, home, cwd, project: cwd, hash: instructionHash("run task assign 1055 jcode") }, now + 3)).toBe(true);
    writeFileSync(transcript, JSON.stringify({ type: "user", uuid: "3004bef3-8884-4e54-bbf2-c5c760a52094", sessionId: session, promptId: secondPrompt, version: "2.1.329", timestamp: new Date(now + 4).toISOString(), cwd, isSidechain: false, origin: { kind: "human" }, message: { role: "user", content: "<command-message>agent-hub:ahub</command-message>\n<command-name>/agent-hub:ahub</command-name>\n<command-args>run task assign 1055 jcode</command-args>" } }) + "\n");
    clock = now + 5;
    const next = await store.forPeer("claude").confirmReceipt(session, now + 5);
    expect(next).toBeDefined(); expect(store.consumeExact(next!.id, now + 5)).toBe(true);
    store.stop(session); expect(store.exactCurrent(next!.id, now + 5)).toBe(false);
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("intent receipt rechecks its transcript and admits at most ten serialized uses", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os"), { join } = await import("node:path");
  const { realPath } = await import("../src/hub/project.ts");
  const { InstructionReceipts, instructionHash } = await import("../src/hub/instruction-receipt.ts");
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-intent-"))), home = join(root, "home"), cwd = join(root, "project"); mkdirSync(home); mkdirSync(cwd);
  const session = "3004bef3-8884-4e54-bbf2-c5c760a52090", promptId = "3004bef3-8884-4e54-bbf2-c5c760a52091", args = "assign task 1055", now = Date.now();
  const project = join(home, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-")); mkdirSync(project, { recursive: true });
  let clock = now + 2;
  const transcript = join(project, `${session}.jsonl`), store = new InstructionReceipts(join(root, "hub.db"), async () => ({ session, transcript, home, cwd, peer: "claude" }), () => clock);
  try {
    expect(store.pending({ session, promptId, transcript, home, cwd, project: cwd, hash: instructionHash(args) }, now)).toBe(true);
    const row = JSON.stringify({ type: "user", uuid: "3004bef3-8884-4e54-bbf2-c5c760a52092", sessionId: session, promptId, version: "2.1.329", timestamp: new Date(now + 1).toISOString(), cwd, isSidechain: false, origin: { kind: "human" }, message: { role: "user", content: `<command-message>agent-hub:ahub</command-message>\n<command-name>/agent-hub:ahub</command-name>\n<command-args>${args}</command-args>` } }) + "\n";
    writeFileSync(transcript, row);
    const receipt = await store.forPeer("claude").confirmIntent(session, now + 2);
    expect(receipt?.args).toBe(args);
    writeFileSync(transcript, "");
    expect(await store.forPeer("claude").confirmIntent(session, now + 2)).toBeUndefined();
    writeFileSync(transcript, row);
    for (let n = 0; n < 10; n++) {
      expect((await store.forPeer("claude").confirmIntent(session, now + 2))?.id).toBe(receipt!.id);
      expect(store.consumeIntent(receipt!.id, now + 2)).toBe(true);
      expect(store.consumeIntent(receipt!.id, now + 2)).toBe(false);
      expect(store.exactCurrent(receipt!.id, now + 2)).toBe(true);
      store.finishExact(receipt!.id);
    }
    expect(await store.forPeer("claude").confirmIntent(session, now + 2)).toBeUndefined();
    expect(store.consumeIntent(receipt!.id, now + 2)).toBe(false);
    const nextPrompt = "3004bef3-8884-4e54-bbf2-c5c760a52093";
    expect(store.pending({ session, promptId: nextPrompt, transcript, home, cwd, project: cwd, hash: instructionHash(args) }, now + 3)).toBe(true);
    writeFileSync(transcript, JSON.stringify({ type: "user", uuid: "3004bef3-8884-4e54-bbf2-c5c760a52094", sessionId: session, promptId: nextPrompt, version: "2.1.329", timestamp: new Date(now + 4).toISOString(), cwd, isSidechain: false, origin: { kind: "human" }, message: { role: "user", content: `<command-message>agent-hub:ahub</command-message>\n<command-name>/agent-hub:ahub</command-name>\n<command-args>${args}</command-args>` } }) + "\n");
    clock = now + 5;
    const next = await store.forPeer("claude").confirmIntent(session, now + 5);
    expect(next).toBeDefined(); expect(store.consumeIntent(next!.id, now + 5)).toBe(true);
    store.stop(session, "claude");
    expect(store.exactCurrent(next!.id, now + 5)).toBe(false);
    expect(await store.forPeer("claude").confirmIntent(session, now + 5)).toBeUndefined();
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("verdict identifiers must appear literally as complete identifiers", async () => {
  const { literalInstructionIds } = await import("../src/hub/instructed-intent.ts");
  expect(literalInstructionIds("approve task #1055", ["1055"])).toBe(true);
  expect(literalInstructionIds("approve task #11055", ["1055"])).toBe(false);
  expect(literalInstructionIds("task 1055 claim 2", ["1055", "2"])).toBe(true);
  expect(literalInstructionIds("task 1055", ["1055", "2"])).toBe(false);
  expect(literalInstructionIds("task 1 claim 1", ["1", "1"])).toBe(true);
  expect(literalInstructionIds("task 1", ["1", "1"])).toBe(false);
  expect(literalInstructionIds("approve rc-0123456789ab", ["rc-0123456789ab"])).toBe(true);
  expect(literalInstructionIds("approve rc-0123456789ab-extra", ["rc-0123456789ab"])).toBe(false);
  expect(literalInstructionIds("approve 1055", ["1055|.*"])).toBe(false);
});

test("a newer unconfirmed or closed intent never revives an older receipt", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os"), { join } = await import("node:path");
  const { realPath } = await import("../src/hub/project.ts");
  const { InstructionReceipts, instructionHash } = await import("../src/hub/instruction-receipt.ts");
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-intent-latest-"))), home = join(root, "home"), cwd = join(root, "project"); mkdirSync(home); mkdirSync(cwd);
  const session = "3004bef3-8884-4e54-bbf2-c5c760a52090", first = "3004bef3-8884-4e54-bbf2-c5c760a52091", second = "3004bef3-8884-4e54-bbf2-c5c760a52092", args = "assign task 1055", now = Date.now();
  const project = join(home, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-")); mkdirSync(project, { recursive: true });
  const transcript = join(project, `${session}.jsonl`); let clock = now + 2;
  const store = new InstructionReceipts(join(root, "hub.db"), async () => ({ session, transcript, home, cwd, peer: "claude" }), () => clock);
  const record = (promptId: string, uuid: string, at: number) => JSON.stringify({ type: "user", uuid, sessionId: session, promptId, version: "2.1.329", timestamp: new Date(at).toISOString(), cwd, isSidechain: false, origin: { kind: "human" }, message: { role: "user", content: `<command-message>agent-hub:ahub</command-message>\n<command-name>/agent-hub:ahub</command-name>\n<command-args>${args}</command-args>` } }) + "\n";
  try {
    expect(store.pending({ session, promptId: first, transcript, home, cwd, project: cwd, hash: instructionHash(args) }, now)).toBe(true);
    writeFileSync(transcript, record(first, "3004bef3-8884-4e54-bbf2-c5c760a52093", now + 1));
    expect(await store.forPeer("claude").confirmIntent(session, now + 2)).toBeDefined();
    expect(store.pending({ session, promptId: second, transcript, home, cwd, project: cwd, hash: instructionHash(args) }, now + 3)).toBe(true);
    clock = now + 5;
    expect(await store.forPeer("claude").confirmIntent(session, now + 5)).toBeUndefined();
    writeFileSync(transcript, record(second, "3004bef3-8884-4e54-bbf2-c5c760a52094", now + 4));
    const recent = await store.forPeer("claude").confirmIntent(session, now + 5);
    expect(recent).toBeDefined();
    for (let n = 0; n < 10; n++) { expect(store.consumeIntent(recent!.id, now + 5)).toBe(true); store.finishExact(recent!.id); }
    expect(await store.forPeer("claude").confirmIntent(session, now + 5)).toBeUndefined();
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("intent command policy closes spending, identity, release and unknown forms", async () => {
  const { intentForm } = await import("../src/hub/instructed-intent.ts");
  const head = "a".repeat(40);
  expect(intentForm(["review", "1055", "approved", "--head", head])?.review)
    .toEqual({ op: "review", taskId: 1055, verdict: "approved", head });
  expect(intentForm(["review", "1055", "changes_requested", "--head", "short"])).toBeUndefined();
  for (const args of [["task", "assign", "1055", "claude"], ["task", "claim", "1055", "2", "supported"], ["backlog", "pull", "1055"], ["backlog", "return", "1055"], ["stop", "claude"], ["model", "clear", "claude"], ["results"], ["capabilities"], ["learn", "list"], ["learn", "accept", "1055"], ["review", "1055", "approved"], ["roadmap", "state", "1055", "done"], ["roadmap", "state", "1055", "dropped"]]) expect(intentForm(args), args.join(" ")).toBeDefined();
  for (const args of [["settings", "set", "tasks.auto_pull", "true"], ["agents", "trust", "claude", "1"], ["permission", "claude", "never-ask"], ["reset"], ["sdlc", "merge", "1"], ["task", "assign", "1", "claude", "--as-user"], ["results", "--read-all"], ["role", "assign", "claude", "planner"], ["title", "claude", "private text"], ["backlog", "add", "implement", "title"], ["backlog", "pin", "1", "0", "true", "reason"], ["backlog", "split", "1", "0", "[]", "reason"], ["study", "approve", "rc-0123456789ab", "1"], ["roadmap", "state", "1", "active"], ["task", "claim", "1", "1", "supported", "--manifest", "file"], ["task", "handoff", "--project", "elsewhere", "title"], ["review", "1", "approved", "some note"], ["unknown"]]) expect(intentForm(args), args.join(" ")).toBeUndefined();
});

test("instructed mode defaults to intent and rejects unknown modes", async () => {
  const { instructedMode } = await import("../src/hub/instructed-exact.ts");
  expect(instructedMode(undefined)).toBe("intent");
  expect(instructedMode("off")).toBe("off");
  expect(instructedMode("exact")).toBe("exact");
  expect(instructedMode("intent")).toBe("intent");
  for (const value of [null, true, "EXACT"]) expect(() => instructedMode(value)).toThrow();
});

test("the exact form policy closes unknown forms and detects task scope", async () => {
  const { exactForm } = await import("../src/hub/instructed-exact.ts");
  expect(exactForm(["task", "assign", "1055", "jcode"])).toEqual({ argv: ["task", "assign", "1055", "jcode"], taskId: 1055 });
  expect(exactForm(["task", "claim", "1055", "2", "supported"])).toEqual({ argv: ["task", "claim", "1055", "2", "supported"], taskId: 1055 });
  expect(exactForm(["backlog", "add", "implement", "public", "work"])).toEqual({ argv: ["backlog", "add", "implement", "public", "work"], screen: true });
  expect(exactForm(["study", "approve", "rc-0123456789ab", "1"])).toEqual({ argv: ["study", "approve", "rc-0123456789ab", "1"], screen: true, study: { id: "rc-0123456789ab", revision: 1 } });
  expect(exactForm(["backlog", "pin", "5", "0", "true", "public", "reason"])).toEqual({ argv: ["backlog", "pin", "5", "0", "true", "public", "reason"], taskId: 5, screen: true });
  expect(exactForm(["backlog", "pull-ready", "5", "0", "public", "reason"])).toEqual({ argv: ["backlog", "pull-ready", "5", "0", "public", "reason"], taskId: 5, screen: true });
  for (const bad of [["backlog", "pin", "5", "0", "true"], ["backlog", "pin", "5", "0", "yes", "reason"], ["backlog", "pull-ready", "5", "0"], ["backlog", "plan", "5", "0", "{}", "reason"]]) expect(exactForm(bad)).toBeUndefined();
  expect(exactForm(["backlog", "add", "implement"])).toBeUndefined();
  expect(exactForm(["study", "approve", "rc-0123456789ab", "1", "extra"])).toBeUndefined();
  for (const args of [["task", "claim", "1055", "0", "supported"], ["task", "claim", "1055", "2", "unknown"], ["task", "claim", "1055", "2", "supported", "--manifest", "input.json", "--disposition", "resolved"], ["task", "claim", "1055", "2", "supported", "--model", "label"]]) expect(exactForm(args)).toBeUndefined();
  expect(exactForm(["task", "unassign", "1055", "--role", "reviewer", "--revision", "3"])?.taskId).toBe(1055);
  expect(exactForm(["task", "escalate", "1055"])?.taskId).toBe(1055);
  for (const tail of [[], ["0"], ["2", "extra"], ["2", "--revision", "1"], ["9007199254740992"]])
    expect(exactForm(["task", "escalate", ...tail])).toBeUndefined();
  expect(exactForm(["settings", "set", "tasks.auto_pull", "true", "--yes"])).toBeDefined();
  expect(exactForm(["settings", "set", "tasks.wip_limits.claude", "2"])).toBeDefined();
  expect(exactForm(["settings", "set", "tasks.queue_backpressure.max_queued", "4"])).toBeDefined();
  expect(exactForm(["stop", "jcode"])).toBeDefined();
  expect(exactForm(["pause", "jcode"])).toBeDefined();
  expect(exactForm(["resume", "jcode"])).toBeDefined();
  for (const key of ["budget.gate", "review.gate", "review.unknown_quota", "review.max_minutes"]) expect(exactForm(["settings", "set", key, "0.9"])).toBeUndefined();
  expect(exactForm(["model", "set", "jcode", "model-1"])).toBeDefined();
  expect(exactForm(["model", "clear", "jcode"])).toBeDefined();
  expect(exactForm(["backlog", "pull", "1055"])?.taskId).toBe(1055);
  for (const words of [["settings", "set", "instructed.mode", "off"], ["settings", "set", "permission.claude", "never-ask"], ["task", "assign", "1055", "jcode", "--as-user"], ["task", "assign", "1055", "jcode", "--project", "elsewhere"], ["task", "assign", "1055", "jcode", "--role", "owner", "--role", "reviewer"], ["agents", "trust", "jcode", "1.0"], ["permission", "claude", "never-ask"], ["settings", "set", "local.bash_network", "true"], ["reset"], ["broker", "room", "drop", "room"], ["sdlc", "authorize-release", "0.1.0"], ["sdlc", "merge", "1"], ["peer", "takeover", "claude"], ["recovery", "reattach", "1"], ["task", "claim", "1055"], ["unknown"]]) expect(exactForm(words)).toBeUndefined();
});


test("the bare instructed run asks the hub for the import's longer control bound, and a named form answers for itself (#2254)", async () => {
  const { run } = await import("../src/cli/commands/instructed.ts");
  const { INSTRUCTION_CONTROL_TIMEOUT_MS, INSTRUCTION_IMPORT_CONTROL_TIMEOUT_MS } = await import("../src/hub/instructed-exact.ts");
  const prior = process.env.CLAUDE_CODE_SESSION_ID;
  process.env.CLAUDE_CODE_SESSION_ID = "3004bef3-8884-4e54-bbf2-c5c760a52097";
  const asked: { argv: unknown; bound: number | undefined }[] = [];
  const context = (args: string[]) => ({ args, caller: { role: "tools" }, liveTest: false,
    connect: async () => ({ request: async (payload: { argv?: unknown }, bound?: number) => { asked.push({ argv: payload.argv, bound }); return { ok: true, output: "" }; }, close: () => {} }),
    fail: (message: string) => { throw new Error(message); } }) as never;
  try {
    for (const args of [["run"], ["run", "task", "assign", "1055", "jcode"], ["run", "roadmap", "import-github", "--apply"]]) await run(context(args));
  } finally {
    if (prior === undefined) delete process.env.CLAUDE_CODE_SESSION_ID; else process.env.CLAUDE_CODE_SESSION_ID = prior;
  }
  // The bare command carries the person's typed exact form, which no reader can narrow to an ordinary child, so only it must assume the import's bound.
  expect(asked.map(entry => entry.bound)).toEqual([INSTRUCTION_IMPORT_CONTROL_TIMEOUT_MS, INSTRUCTION_CONTROL_TIMEOUT_MS, INSTRUCTION_IMPORT_CONTROL_TIMEOUT_MS]);
  expect(asked.map(entry => entry.argv)).toEqual([undefined, ["task", "assign", "1055", "jcode"], ["roadmap", "import-github", "--apply"]]);
});

test("instructed handoff remains closed in exact and intent modes", async () => {
  const { exactForm } = await import("../src/hub/instructed-exact.ts");
  const { intentForm } = await import("../src/hub/instructed-intent.ts");
  for (const argv of [["task", "handoff", "--project", "other", "implement", "typed title"], ["task", "handoff", "other", "typed title"]]) {
    expect(exactForm(argv)).toBeUndefined();
    expect(intentForm(argv)).toBeUndefined();
  }
});

test("runtime guard refuses project roots, sandbox roots and any checkout ancestor", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { realPath } = await import("../src/hub/project.ts");
  const { instructedRuntimeAllowed } = await import("../src/hub/instructed-runtime.ts");
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-runtime-")));
  try {
    const installed = join(root, "installed"), project = join(root, "project"), worktree = join(root, "other");
    for (const dir of [installed, project, worktree]) mkdirSync(dir);
    expect(instructedRuntimeAllowed(installed, [project])).toBe(true);
    expect(instructedRuntimeAllowed(installed, [installed])).toBe(false);
    expect(instructedRuntimeAllowed(installed, [join(root, "missing")])).toBe(false);
    writeFileSync(join(worktree, ".git"), "gitdir: elsewhere");
    const nested = join(worktree, "package"); mkdirSync(nested);
    expect(instructedRuntimeAllowed(nested, [project])).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

async function instructedE2E(mode: "main" | "slow" | "bounded" | "stamp" | "handoff" | "conductor" | "import" | "release" | "release-planner" | "release-denied", goal?: "enabled" | "disabled" | "denied" | "link-active" | "held" | "arev"): Promise<void> {
  const { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { dirname, join } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const { realPath } = await import("../src/hub/project.ts");
  const { Board } = await import("../src/hub/board.ts");
  const { startDaemon } = await import("../src/hub/daemon.ts");
  const { ControlClient, stateDirFor } = await import("../src/hub/control-client.ts");
  const { processSignature } = await import("../src/pi/process-signature.ts");
  const { instructionHash } = await import("../src/hub/instruction-receipt.ts");
  const { personEnv } = await import("../src/hub/child-process.ts");
  const { FakeMemoryClient, startFakeMemWorker } = await import("./fakes/mem-worker.ts");
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-exact-e2e-")));
  const install = join(root, "installed"), home = join(root, "home"), config = join(home, "claude"), cwd = join(root, "project");
  for (const dir of [install, home, config, cwd]) mkdirSync(dir);
  const { spawnSync } = await import("node:child_process");
  expect(spawnSync("git", ["init", "-q", cwd], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } }).status).toBe(0);
  const repo = join(import.meta.dir, "..");
  cpSync(join(repo, "src"), join(install, "src"), { recursive: true });
  cpSync(join(repo, "plugins"), join(install, "plugins"), { recursive: true });
  cpSync(join(repo, "templates"), join(install, "templates"), { recursive: true });
  cpSync(join(repo, "package.json"), join(install, "package.json"));
  const memoryFile = fileURLToPath(import.meta.resolve("@staix/agent-mem"));
  mkdirSync(join(install, "node_modules", "@staix"), { recursive: true });
  cpSync(dirname(dirname(memoryFile)), join(install, "node_modules", "@staix", "agent-mem"), { recursive: true });
  const outputFile = fileURLToPath(import.meta.resolve("@staix/cli-output"));
  cpSync(dirname(dirname(outputFile)), join(install, "node_modules", "@staix", "cli-output"), { recursive: true });
  const reviewFile = fileURLToPath(import.meta.resolve("@staix/agent-review/core"));
  cpSync(dirname(dirname(reviewFile)), join(install, "node_modules", "@staix", "agent-review"), { recursive: true });
  mkdirSync(join(cwd, ".agenthub"));
  // #2254: configure import fixtures separately so the legacy IPC checks retain their original roles.
  const roles = mode === "release-planner" ? { claude: ["conductor", "planner"] }
    : mode === "release" ? { claude: ["conductor"], codex: ["planner"] }
    : mode === "release-denied" || mode === "conductor" ? { codex: ["conductor"] }
    : mode === "import" ? { claude: ["conductor"] }
    : mode === "stamp" || mode === "handoff" ? { claude: ["conductor"], codex: ["planner"] }
    : undefined;
  writeFileSync(join(cwd, ".agenthub/config.json"), JSON.stringify({ roles, ...(mode === "release" ? { pii: { paths: ["private-note.txt"] } } : {}), memory: { enabled: true, ...(goal ? { native: goal !== "disabled" } : {}) }, inference: { enabled: false }, mlx: { enabled: false }, task_sweep: { enabled: false }, tasks: { wip_limits: { claude: 8 } } }));
  const routing = readFileSync(join(repo, "templates/routing.toml"), "utf8").replaceAll('pi_backend = "mlx"', 'pi_backend = "dgx"');
  writeFileSync(join(cwd, ".agenthub/routing.toml"), mode === "release" ? routing.replace('pii_screen = "off"', 'pii_screen = "local"') : routing.replace('pii = "local_only"', 'pii = "off"'));
  const keys = ["HOME", "CLAUDE_CONFIG_DIR", "AGENTHUB_HOME", "AMEM_HOME"] as const, previous = keys.map(key => process.env[key]);
  Object.assign(process.env, { HOME: home, CLAUDE_CONFIG_DIR: config, AGENTHUB_HOME: join(home, "hub"), AMEM_HOME: join(home, "mem") });
  const stateDir = stateDirFor(cwd); mkdirSync(stateDir, { recursive: true });
  const board = new Board(join(stateDir, "hub.db"));
  const task = board.propose("user", { title: "instructed fixture", class: "implement" }); board.close();
  let captured: import("../src/hub/instruction-receipt.ts").InstructionReceipts | undefined;
  const screenInputs: string[] = [];
  let screenInput = async (_text: string): Promise<import("../src/hub/inference.ts").PiiVerdict> => ({ label: "clear", ms: 0 });
  const worker = startFakeMemWorker(), memory = new FakeMemoryClient(worker.url);
  await memory.save({ text: "MEMORY-CONTROL", project: "fixture", metadata: {} });
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  try {
    daemon = await startDaemon({ cwd, stateDir, arevReview: goal === "arev", memoryClient: memory, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, configWatch: false, piiScreen: async text => { screenInputs.push(text); return screenInput(text); }, instructedRuntimeForTest: { root: install, bun: process.execPath }, instructionReceiptStore: store => { captured = store; return store; }, roadmapGh: async args => {
      // #2254: the instructed import reads one open milestone and one open issue, so no test reaches GitHub.
      if (args[0] === "repo") return { code: 0, stdout: JSON.stringify({ nameWithOwner: "example/repo" }) };
      const path = args[1] ?? "", rows = path.includes("/milestones?")
        ? [{ number: 2, title: "Beta", description: "Ship the beta", due: null, url: "https://github.com/example/repo/milestone/2" }]
        : [{ number: 10, title: "Issue 10 export", url: "https://github.com/example/repo/issues/10", pr: false, milestone: 2 }];
      return { code: 0, stdout: JSON.stringify(/[?&]page=1(?:&|$)/.test(path) ? rows : []) };
    } });
    expect(captured!.mode()).toBe("intent"); captured!.setMode("exact");
    const native = await ControlClient.connect(stateDir, { role: "peer", peer: "claude", ...(goal === "arev" ? { launchId: "fixture-managed-launch" } : {}) });
    const pushes: unknown[] = []; native.onPush = message => { pushes.push(message); };
    const tools = await ControlClient.connect(stateDir, { role: "tools", peer: "claude" });
    try {
      for (let n = 0; n < 100 && daemon.bus.stateOf("claude") !== "idle"; n++) await Bun.sleep(5);
      const session = "3004bef3-8884-4e54-bbf2-c5c760a52090", promptId = "3004bef3-8884-4e54-bbf2-c5c760a52091", launchId = "fixture-managed-launch";
      const folder = join(config, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-")); mkdirSync(folder, { recursive: true });
      const transcript = join(folder, `${session}.jsonl`); writeFileSync(transcript, "");
      const instanceId = JSON.parse(readFileSync(join(stateDir, "status.json"), "utf8")).instanceId;
      const dashboard = await ControlClient.connect(stateDir, { role: "console" });
      try {
        const dashboardReply = await dashboard.request({ t: "ui_action", instanceId, action: { action: "setting", key: "instructed.mode", value: "off" } });
        expect(dashboardReply.ok).toBe(false);
      } finally { dashboard.close(); }
      const unmanaged = await tools.request({ t: "instruction_execute", session });
      expect(unmanaged.error).toContain("this Claude session was not started by ahub claude");
      expect(unmanaged.error).toContain("ahub claude");
      writeFileSync(join(stateDir, "claude-launch.json"), JSON.stringify({ instanceId, launchId, ...(goal === "arev" ? { nativeSessionId: session } : {}), permissionHook: true, launcherPid: process.pid, launcherSignature: processSignature(process.pid) }), { mode: 0o600 });
      const missing = await tools.request({ t: "instruction_execute", session });
      expect(missing.error).toContain("no session evidence for this Claude session yet");
      expect(missing.error).toContain("send one ordinary prompt");
      expect((await tools.request({ t: "facts", phase: "session", sessionId: session, transcriptPath: transcript, nativeInstanceId: instanceId, nativeLaunchId: launchId })).ok).toBe(true);
      expect((await tools.request({ t: "instruction_execute", session })).ok).toBe(false);
      expect((await tools.request({ t: "task", op: "task_assign", args: { id: task.id, peer: "claude" } })).ok).toBe(false);
      const args = `run task assign ${task.id} claude`, started = Date.now();
      expect(captured!.pending({ session, promptId, transcript, home: config, cwd, project: cwd, peer: "claude", hash: instructionHash(args) }, started)).toBe(true);
      writeFileSync(transcript, JSON.stringify({ type: "user", uuid: "3004bef3-8884-4e54-bbf2-c5c760a52092", sessionId: session, promptId, version: "2.1.329", timestamp: new Date(started + 1).toISOString(), cwd, isSidechain: false, origin: { kind: "human" }, message: { role: "user", content: `<command-message>agent-hub:ahub</command-message>\n<command-name>/agent-hub:ahub</command-name>\n<command-args>${args}</command-args>` } }) + "\n");
      await Bun.sleep(5);
      expect((await tools.request({ t: "instruction_execute", session, argv: ["task", "assign", "999", "claude"] })).ok).toBe(false);
      const managedPeer = daemon.bus.peers.get("claude") as unknown as { setState?: (state: "busy") => void };
      expect(managedPeer?.setState).toBeFunction();
      managedPeer.setState!("busy");
      const result = await tools.request({ t: "instruction_execute", session }, 35_000);
      expect(result).toMatchObject({ ok: true, exitCode: 0 });
      const assigned = new Board(join(stateDir, "hub.db"));
      try {
        const entry = assigned.get(task.id)!.history.findLast(entry => entry.event === "reassigned");
        const actor = mode === "release" || mode === "release-planner" || mode === "stamp" || mode === "handoff" || mode === "import" ? "claude" : "user";
        expect(entry).toMatchObject({ by: actor, instructed: true, instructedPeer: "claude", owner: "claude" });
      } finally { assigned.close(); }
      expect((await tools.request({ t: "instruction_execute", session })).ok).toBe(false);
      const audit = readFileSync(join(stateDir, "events.jsonl"), "utf8");
      expect(audit).not.toContain(args);
      const eventRows = audit.trim().split("\n").map(line => JSON.parse(line) as { type?: string; peer?: string; turn?: string; instructed?: boolean });
      const turnStart = eventRows.find(event => event.type === "turn_start" && event.peer === "claude");
      const instructionAudit = eventRows.find(event => event.type === "agent_cli" && event.instructed === true);
      expect(turnStart?.turn).toBeString();
      expect(audit).toContain('"instructed":true');
      expect(audit).toContain('"instructionReceipt":');
      expect(instructionAudit?.turn).toBe(turnStart?.turn);
      expect(readFileSync(join(stateDir, "hub.log"), "utf8")).not.toContain(args);
      expect(JSON.stringify(await tools.request({ t: "status" }))).not.toContain(args);
      expect(JSON.stringify(pushes)).not.toContain(args);
      expect(JSON.stringify(worker.calls)).toContain("MEMORY-CONTROL");
      expect(JSON.stringify(worker.calls)).not.toContain(args);
      const typed = async (command: string) => {
        const promptId = crypto.randomUUID(), created = Date.now();
        expect(captured!.pending({ session, promptId, transcript, home: config, cwd, project: cwd, peer: "claude", hash: instructionHash(command) }, created)).toBe(true);
        writeFileSync(transcript, JSON.stringify({ type: "user", uuid: crypto.randomUUID(), sessionId: session, promptId, version: "2.1.329", timestamp: new Date(created + 1).toISOString(), cwd, isSidechain: false, origin: { kind: "human" }, message: { role: "user", content: `<command-message>agent-hub:ahub</command-message>\n<command-name>/agent-hub:ahub</command-name>\n<command-args>${command}</command-args>` } }) + "\n");
        await Bun.sleep(5);
      };
      if (mode === "release" || mode === "release-planner" || mode === "release-denied") {
        const read = new Board(join(stateDir, "hub.db"));
        const execute = () => tools.request({ t: "instruction_execute", session }, 15000);
        const run = async (args: string) => { await typed("run release " + args); return execute(); };
        const cli = async (...args: string[]) => {
          const child = Bun.spawn([process.execPath, join(repo, "src/cli/main.ts"), ...args], {
            cwd, env: { ...personEnv(), CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: session, AGENTHUB_PEER_ID: "claude", AGENTHUB_STATE_DIR: stateDir, AGENTHUB_PROJECT_DIR: cwd },
            stdin: "ignore", stdout: "pipe", stderr: "pipe",
          });
          const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
          return { code, out, err };
        };
        try {
          if (goal === "arev") {
            const { reviewGit } = await import("./helpers/review-fixture.ts");
            const { recordHubReview } = await import("../src/hub/review-ledger.ts");
            const { conductorSnapshot } = await import("@staix/agent-review/core");
            const git = reviewGit(cwd, "throw");
            git("commit", "--allow-empty", "-qm", "base");
            const base = git("rev-parse", "HEAD");
            git("update-ref", "refs/remotes/origin/main", base);
            writeFileSync(join(cwd, "a.ts"), "export const value = 2;\n");
            git("add", "a.ts"); git("commit", "-qm", "fixture");
            const head = git("rev-parse", "HEAD");
            const row = read.propose("user", { title: "review fixture", class: "implement", refs: { commit: head } });
            read.update(row.id, "codex", "accepted", { owner: "codex", state: "in_progress" });
            read.update(row.id, "codex", "done", { state: "in_review" });
            read.update(row.id, "arev", "changes_requested", { state: "changes_requested" });
            const result = recordHubReview({ task: row.id, head, reviewer: "kimi", family: "kimi", implementer: "codex",
              implementerFamily: "codex", verdict: "changes_requested", unmet: [], person: false,
              coverage: { reviewed: ["a.ts"] }, findings: [{ id: "bugs:case", pass: "bugs", severity: "important",
                disposition: "open", rationale: "fixture" }] }, { cwd, base, privatePath: () => false });
            if (result.kind !== "recorded") throw new Error("no fixture record");
            const { revision } = conductorSnapshot(cwd), id = String(row.id);
            const show = await cli("arev", id, "show", "--json");
            expect(show.code, show.err).toBe(0);
            expect(JSON.parse(show.out)).toMatchObject({ pr: "none", head, base, record: result.id, revision, gate: "open" });
            const openGate = await cli("arev", id, "gate", "--json");
            expect(openGate.code).toBe(1);
            expect(JSON.parse(openGate.out)).toMatchObject({ gate: "open", record: result.id });
            const command = "run arev " + id + " resolve bugs:case --pr none --head " + head + " --base " + base
              + " --record " + result.id + " --revision " + revision + " --as accepted --rationale defer parser change";
            await typed(command);
            expect((await tools.request({ t: "task", op: "arev", args: { id: row.id, op: "resolve", record: result.id } })).ok).toBe(false);
            expect((await tools.request({ t: "instruction_execute", session, arev: id + ":decide" })).ok).toBe(false);
            expect(conductorSnapshot(cwd).revision).toBe(revision);
            // The mismatched selector used the pending transcript. A new action needs a fresh instruction.
            await typed(command);
            const action = () => cli("arev", id, "resolve", "--json");
            const first = await action();
            expect(first.code, first.err).toBe(0);
            expect(JSON.parse(first.out)).toMatchObject({ task: row.id, status: "applied" });
            expect((await action()).code).not.toBe(0);
            await typed(command);
            const replay = await cli("instructed", "run");
            expect(replay.code, replay.err).toBe(0);
            expect(JSON.parse(replay.out)).toMatchObject({ status: "already_applied" });
            const events = conductorSnapshot(cwd).events.filter(e => e.type === "resolve");
            expect(events).toHaveLength(1);
            expect(events[0]).toMatchObject({ actor: "claude", by: "agent", head, as: "accepted", delegation: { record: result.id, revision } });
            expect(read.get(row.id)!.history.filter(h => h.event === "review decision")).toMatchObject([{ by: "claude", instructed: true }]);
            expect(read.get(row.id)!.state).toBe("changes_requested");
            expect(readFileSync(join(stateDir, "events.jsonl"), "utf8")).not.toContain("defer parser change");
            return;
          }
          if (goal) {
            const { memoryProjectFor, openProfileMemory } = await import("../src/hub/memory-profile.ts");
            const project = memoryProjectFor(cwd), { store } = openProfileMemory({ project });
            const submit = async (line: string) => { await typed("run goal " + line); return execute(); };
            const created = "new Ship public docs --milestone Review";
            try {
              // Unapplied settings cannot enable writes or remove the daemon's privacy rule.
              writeFileSync(join(cwd, ".agenthub/config.json"), JSON.stringify({ roles, memory: { native: true } }));
              expect((await execute()).ok).toBe(false);
              if (goal === "link-active") {
                read.update(task.id, "user", "accepted", { state: "in_progress", owner: "claude" });
                const id = store.goal({ title: "Link active work", project, scope: "project", actor: "user", milestones: [], dependsOn: [] });
                expect(store.goalOf(id)?.lease.holder).toBeNull();
                const reply = await submit(`link ${id} ${task.id}`);
                expect(reply.ok, reply.error).toBe(true);
                expect(store.goalOf(id)?.links).toHaveLength(1);
                expect(store.goalOf(id)?.lease.holder).toBe(store.machine.id);
                return;
              }
              if (goal === "held") {
                const { MemoryStore } = await import("@staix/agent-mem");
                const other = new MemoryStore({ home: join(root, "other-machine") });
                try {
                  const id = other.goal({ title: "Leased work", project, scope: "project", actor: "user", milestones: [], dependsOn: [] });
                  expect(other.take(id, "agent").ok).toBe(true);
                  const file = other.machine.id + ".jsonl";
                  cpSync(join(other.dir, "log", file), join(store.dir, "log", file));
                  store.refresh();
                  expect(store.goalOf(id)?.lease.holder).toBe(other.machine.id);
                  const reply = await submit(`take ${id}`);
                  expect(reply.ok).toBe(false);
                  expect(reply.error).toContain("another machine");
                  expect(reply.error).toContain(`ahub goal take ${id} --force`);
                  expect(reply.error).not.toContain(other.machine.id);
                  expect((await execute()).ok).toBe(false);
                  expect((await submit(`take ${id} --force`)).ok).toBe(false);
                  expect(store.goalOf(id)?.lease.holder).toBe(other.machine.id);
                } finally { other.close(); }
                return;
              }
              if (goal !== "enabled") {
                expect((await submit(created)).ok).toBe(false);
                expect(store.goals()).toHaveLength(0);
                return;
              }
              expect((await cli("goal", "new", "direct")).code).not.toBe(0);
              await typed("run goal " + created);
              const result = await cli("instructed", "run");
              expect(result.code, result.err).toBe(0);
              const saved = store.goals(project)[0]!;
              expect(saved).toMatchObject({ title: "Ship public docs", milestones: ["Review"], project, scope: "project" });
              expect(result.out).toContain(saved.id);
              expect(result.out).toContain("claude");
              expect((await execute()).ok).toBe(false);
              for (const args of [`link ${saved.id} ${task.id}`, `state ${saved.id} active`, `take ${saved.id}`, `done ${saved.id}`]) {
                const reply = await submit(args);
                expect(reply.ok, reply.error).toBe(true);
                expect(reply.output).toContain("claude");
              }
              const log = readFileSync(join(store.dir, "log", store.machine.id + ".jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
              const writes = log.filter(e => e.id === saved.id || e.target === saved.id);
              for (const op of ["goal", "goal_link", "goal_state", "lease"]) expect(writes.some(e => e.op === op && e.actor === "agent"), op).toBe(true);
              expect(writes.some(e => e.actor === "user")).toBe(false);
              const updated = store.goalOf(saved.id)!;
              expect(updated.state).toBe("done");
              expect(updated.links).toHaveLength(1);
              const events = readFileSync(join(stateDir, "events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
              expect(events.filter(e => e.goalId === saved.id && e.instructionReceipt && e.peer === "claude" && !e.refused).map(e => e.command))
                .toEqual(["goal new", "goal link", "goal state", "goal take", "goal done"]);
              const seed = (title: string, owner = project, dependsOn: string[] = []) => store.goal({ title, project: owner, scope: "shared", actor: "user", milestones: [], dependsOn });
              const hidden = seed("private-note.txt"), foreign = seed("shared", "another-project"), dependent = seed("public", project, [hidden]);
              for (const id of [hidden, foreign, dependent]) {
                for (const args of [`new child --depends ${id}`, `state ${id} active`, `take ${id}`, `link ${id} ${task.id}`]) expect((await submit(args)).ok).toBe(false);
                expect(store.goalOf(id)?.state).toBe("open");
                expect(store.goalOf(id)?.links).toHaveLength(0);
              }
              expect((await submit(`take ${saved.id} --force`)).ok).toBe(false);
              const receipts = captured!, check = receipts.exactCurrent.bind(receipts);
              let checks = 0;
              receipts.exactCurrent = (id, now) => {
                if (++checks === 2) receipts.stop(session);
                return check(id, now);
              };
              try {
                expect((await submit("new stopped at mutation")).ok).toBe(false);
                expect(checks).toBe(2);
              } finally { receipts.exactCurrent = check; }
              screenInput = async text => ({ label: text === "withheld text" ? "pii" : "clear", ms: 0 });
              expect((await submit("new withheld text")).ok).toBe(false);
              screenInput = async () => { captured!.stop(session); return { label: "clear", ms: 0 }; };
              expect((await submit("new revoked")).ok).toBe(false);
              expect(store.goals()).toHaveLength(4);
            } finally { store.close(); }
            return;
          }
          const before = read.newRelease("later", "safe", 2);
          if (mode === "release-planner") {
            captured!.setMode("off");
            expect((await tools.request({ t: "task", op: "release_new", args: { name: "denied", goal: "blocked", order: 0 } })).ok).toBe(false);
            expect((await execute()).ok).toBe(false);
            for (const fields of [{ cut: 10 }, { state: "active" }]) {
              expect((await tools.request({ t: "task", op: "release_change", args: { name: "later", revision: 0, fields } })).ok).toBe(false);
              expect((await tools.request({ t: "sdlc", op: "step", tool: "release_change", args: { name: "later", revision: 0, fields } })).ok).toBe(false);
            }
            expect(read.release(before.id)).toEqual(before);
            expect((await tools.request({ t: "task", op: "hub_release_list", args: {} })).ok).toBe(true);
            return;
          }
          const create = "new Spring Wave --goal Deliver first phase --order 1";
          if (mode === "release-denied") {
            expect((await run(create)).ok).toBe(false);
            expect((await execute()).ok).toBe(false);
            const log = readFileSync(join(stateDir, "events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
            expect(log.some(e => e.command === "release new" && e.refused && e.peer === "claude" && e.instructionReceipt)).toBe(true);
            expect(JSON.stringify(log)).not.toContain("Deliver first phase");
            expect((await cli("release", "list", "--json")).code).not.toBe(0);
            expect(read.releases()).toEqual([before]);
            return;
          }
          expect((await tools.request({ t: "task", op: "hub_release_list", args: {} })).ok).toBe(false);
          await typed("run release " + create);
          const created = await cli("instructed", "run");
          expect(created.code, created.err).toBe(0);
          expect((await execute()).ok).toBe(false);
          expect(screenInputs.some(text => text.includes("Deliver first phase"))).toBe(true);
          const [row] = read.releases();
          expect(row).toMatchObject({ name: "Spring Wave", goal: "Deliver first phase", planner: "claude", revision: 0 });
          const listing = await cli("release", "list", "--json");
          expect(listing.code, listing.err).toBe(0);
          expect(JSON.parse(listing.out).map((r: any) => r.name)).toEqual(["Spring Wave", "later"]);
          expect(JSON.parse(listing.out)[0]).not.toHaveProperty("tasks");
          expect((await cli("release", "list")).out).toContain("withheld");
          expect((await run("plan Spring Wave 0 start=2026-02-30")).ok).toBe(false);
          const edit = await run("plan Spring Wave 0 start=2026-01-01 cut=2026-01-02 ship=none");
          expect(edit.ok, edit.error).toBe(true);
          expect(JSON.parse(edit.output)).toMatchObject({ actor: "claude", revision: 1, public: true, plannedStart: Date.UTC(2026, 0, 1), ship: null });
          expect(JSON.parse(edit.output)).not.toHaveProperty("planner");
          expect((await run("drop Spring Wave 0")).ok).toBe(false);
          expect((await run("activate Spring Wave 1")).ok).toBe(true);
          expect((await run("freeze Spring Wave 2")).ok).toBe(true);
          expect((await run("ship Spring Wave 3")).ok).toBe(true);
          expect((await run("drop later 0")).ok).toBe(true);
          expect(read.releases().map(r => r.state)).toEqual(["shipped", "dropped"]);
          const hidden = read.newRelease("secret", "private-note.txt", 3);
          const list = await tools.request({ t: "task", op: "release_list" });
          const show = await tools.request({ t: "task", op: "release_show", args: { id: hidden.id } });
          expect(JSON.parse(list.text).at(-1)).toEqual(JSON.parse(show.text));
          expect(list.text).not.toContain("private-note.txt");
          expect((await run("drop secret 0")).ok).toBe(false);
          const train = read.newRelease("train", "guarded", 4);
          read.updateRelease(train.id, { state: "active", train: { history: [] } }, 0);
          expect((await run("freeze train 1")).ok).toBe(false);
          read.updateRelease(train.id, { state: "frozen", train: { history: [], scope: [task.id] } }, 1);
          const blocked = await run("ship train 2");
          expect(blocked.ok).toBe(false);
          expect(blocked.error).not.toContain("task #");
          expect(read.release(train.id)?.state).toBe("frozen");
          const events = readFileSync(join(stateDir, "events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
          expect(events.some(e => e.command === "release ship" && e.instructionReceipt && e.peer === "claude" && e.instructed)).toBe(true);
          screenInput = async () => ({ label: "pii", ms: 0 });
          expect((await run("new private --goal private goal --order 3")).ok).toBe(false);
          expect(read.releases()).toHaveLength(4);
          expect((await execute()).ok).toBe(false);
          let revoked = false;
          screenInput = async text => {
            // Revoke only on the domain's final screen, after the transcript checks and admission.
            if (text === "revoked\nlate change") {
              captured!.stop(session);
              revoked = true;
            }
            return { label: "clear", ms: 0 };
          };
          expect((await run("new revoked --goal late change --order 5")).ok).toBe(false);
          expect(revoked).toBe(true);
          expect(read.releases()).toHaveLength(4);
        } finally { read.close(); }
        return;
      }
      if (mode === "handoff") {
        const { Registry } = await import("../src/hub/registry.ts");
        const target = join(root, "destination");
        mkdirSync(join(target, ".agenthub"), { recursive: true });
        writeFileSync(join(target, ".agenthub/config.json"), JSON.stringify({ memory: { enabled: false }, inference: { enabled: false }, mlx: { enabled: false }, task_sweep: { enabled: false } }));
        const registry = new Registry(join(home, "hub", "registry.db"));
        const dest = registry.register(target);
        registry.close();
        const receiving = await startDaemon({ cwd: target, stateDir: dest.stateDir, projectId: dest.id, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, configWatch: false, notifier: () => {} });
        const read = new Board(join(dest.stateDir, "hub.db"));
        const handoff = ["--project", target, "implement", "Raise", "the", "amem", "pin", "--issue", "12", "--key", crypto.randomUUID()];
        const command = "run task handoff " + handoff.join(" ");
        const request = (operands: string[]) => tools.request({ t: "instruction_execute", session, handoff: operands });
        const cli = async (operands: string[]) => {
          const child = Bun.spawn([process.execPath, join(repo, "src/cli/main.ts"), "task", "handoff", ...operands, "--json"], {
            cwd, env: { ...personEnv(), CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: session, AGENTHUB_PEER_ID: "claude", AGENTHUB_STATE_DIR: stateDir, AGENTHUB_PROJECT_DIR: cwd },
            stdin: "ignore", stdout: "pipe", stderr: "pipe",
          });
          const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
          expect(code, err).toBe(0);
          return JSON.parse(out);
        };
        try {
          for (const wrong of [["--sync"], ["--project", cwd, ...handoff.slice(2)], [...handoff, "--detail", "extra"]]) {
            await typed(command);
            expect((await request(wrong)).ok).toBe(false);
          }
          await typed(command);
          expect((await tools.request({ t: "instruction_execute", session: crypto.randomUUID(), handoff })).ok).toBe(false);
          expect((await tools.request({ t: "instruction_execute", session, handoff, argv: ["task", "handoff", ...handoff] })).ok).toBe(false);
          expect(read.list()).toHaveLength(0);
          expect(await cli(handoff)).toMatchObject({ project: dest.id, task: 1 });
          expect((await request(handoff)).ok).toBe(false);
          await typed(command);
          expect((await request(handoff)).ok).toBe(true);
          expect(read.list()).toHaveLength(1);
          expect(read.handoffOrigin(1)).toMatchObject({ peer: "claude" });
          expect(read.get(1)?.history[0]?.by).toBe("hub");
          expect(read.get(1)?.title).toContain("Raise the amem pin");
          await typed("run task handoff --sync");
          expect(await cli(["--sync"])).toMatchObject({ synced: true, handoffs: [{ remoteProject: dest.id, originPeer: "claude" }] });
          expect((await request(["--sync"])).ok).toBe(false);
          const events = readFileSync(join(stateDir, "events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
          const effects = events.filter(row => row.type === "agent_cli" && row.instructed && row.command.startsWith("task handoff"));
          expect(effects.map(row => row.command)).toEqual(["task handoff", "task handoff", "task handoff sync"]);
          expect(new Set(effects.map(row => row.instructionReceipt)).size).toBe(3);
          expect(JSON.stringify(effects)).not.toContain(target);
        } finally { read.close(); await receiving.stop(); }
        return;
      }
      if (mode === "stamp") {
        const { hubGitSync } = await import("../src/hub/git.ts");
        const { runSpecsStampPlan } = await import("../src/cli/specs.ts");
        const { parseSpecsConfig } = await import("../src/hub/specs-config.ts");
        const git = (...args: string[]) => {
          const r = hubGitSync(["-C", cwd, ...args], { encoding: "utf8", timeout: 3000 });
          expect(r.status, r.stderr).toBe(0);
          return r.stdout.trim();
        };
        const source = join(cwd, "source.ts"), doc = join(cwd, "design.md");
        writeFileSync(source, "export const a = 1;\n");
        writeFileSync(doc, "---\nid: product\ntype: goal\ntitle: Product\npaths: [source.ts]\n---\nDesign.\n");
        git("add", "source.ts", "design.md");
        git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "review");
        const head = git("rev-parse", "HEAD"), before = readFileSync(doc, "utf8");
        const preview: string[] = [];
        expect(runSpecsStampPlan(["product"], cwd, parseSpecsConfig(undefined), {
          out: line => preview.push(line), error: line => { throw new Error(line); },
        })).toBe(0);
        const digest = preview.join("\n").match(/plan digest: ([a-f0-9]{64})/)![1]!;
        const command = "run specs stamp --apply " + digest + " product";
        const execute = () => tools.request({ t: "instruction_execute", session }, 15000);
        // Stop on the first current() check following the initial grant. The child must not write.
        const store = captured!, current = store.exactCurrent.bind(store);
        let stopped = false;
        store.exactCurrent = (id, now) => {
          if (readFileSync(join(stateDir, "hub.log"), "utf8").includes("specs stamp authorized:")) {
            stopped = true;
            store.stop(session);
          }
          return current(id, now);
        };
        try {
          await typed(command);
          expect((await execute()).ok).toBe(false);
          expect(stopped).toBe(true);
          expect(readFileSync(doc, "utf8")).toBe(before);
        } finally { store.exactCurrent = current; }
        await typed(command);
        const granted = await execute();
        expect(granted.ok, JSON.stringify(granted)).toBe(true);
        expect(granted.output).toContain(head);
        expect(granted.output).toContain("run by claude");
        expect(readFileSync(doc, "utf8")).toContain("verified-against: " + head);
        expect((await execute()).ok).toBe(false);
        return;
      }
      const countTasks = () => { const current = new Board(join(stateDir, "hub.db")); try { return current.list().length; } finally { current.close(); } };
      // ponytail: the two legs that wait out SCREEN_TIMEOUT_MS (8 s each) run in their own tests on the same fixture, so each fits its 30 s budget on a slow runner; upgrade: an injectable screen timeout in the daemon would remove the real wait.
      if (mode === "slow") {
        const { SCREEN_TIMEOUT_MS } = await import("../src/hub/inference.ts");
        let slowOnce = true;
        screenInput = async () => { if (slowOnce) { slowOnce = false; await Bun.sleep(SCREEN_TIMEOUT_MS - 250); } return { label: "clear", ms: 0 }; };
        await typed("run backlog add implement fixture slow clear");
        const slowClient = Bun.spawn([process.execPath, join(repo, "src/cli/main.ts"), "instructed", "run"], { cwd, env: { ...personEnv(process.env), CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: session, AGENTHUB_PEER_ID: "claude", AGENTHUB_STATE_DIR: stateDir, AGENTHUB_PROJECT_DIR: cwd }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
        const [slowExit, slowOutput, slowError] = await Promise.all([slowClient.exited, new Response(slowClient.stdout).text(), new Response(slowClient.stderr).text()]);
        expect(slowExit, slowError).toBe(0); expect(slowOutput).toContain("backlog, owner none");
        const slowBoard = new Board(join(stateDir, "hub.db"));
        try { expect(slowBoard.list().some(row => row.title === "fixture slow clear")).toBe(true); } finally { slowBoard.close(); }
          return;
      }
      if (mode === "bounded") {
        const { SCREEN_TIMEOUT_MS } = await import("../src/hub/inference.ts");
        const { INSTRUCTION_CONTROL_TIMEOUT_MS } = await import("../src/hub/instructed-exact.ts");
        screenInput = async () => await new Promise<import("../src/hub/inference.ts").PiiVerdict>(() => {});
        const beforeTimeout = countTasks();
        await typed("run backlog add implement fixture bounded screen");
        const bounded = await tools.request({ t: "instruction_execute", session }, INSTRUCTION_CONTROL_TIMEOUT_MS);
        expect(bounded.ok).toBe(false); expect(bounded.error).toContain("privacy screening");
        expect(countTasks()).toBe(beforeTimeout);
          return;
      }
      if (mode === "import") {
        // #2254 AC1 through the real wire: the import's child arrives as the person's console, so the milestone it creates and the
        // issue link it adds name the peer that executed the instruction, and a repeat of the same instruction writes neither.
        await typed("run roadmap import-github --apply --repo example/repo");
        expect(await tools.request({ t: "instruction_execute", session }, 35_000)).toMatchObject({ ok: true, exitCode: 0 });
        const importedBoard = new Board(join(stateDir, "hub.db"));
        try {
          const imported = importedBoard.milestones();
          expect(imported).toHaveLength(1);
          expect(imported[0]!.history).toEqual([
            { at: expect.any(Number), by: "user", event: "created", instructed: true, instructedPeer: "claude", instructionReceipt: expect.any(String) },
            { at: expect.any(Number), by: "user", event: "linked", kind: "issue", instructed: true, instructedPeer: "claude", instructionReceipt: expect.any(String) }]);
          expect(importedBoard.milestoneLinks(imported[0]!.id).map(link => link.ref)).toEqual(["example/repo#10"]);
        } finally { importedBoard.close(); }
        await typed("run roadmap import-github --apply --repo example/repo");
        expect(await tools.request({ t: "instruction_execute", session }, 35_000)).toMatchObject({ ok: true, exitCode: 0 });
        const againBoard = new Board(join(stateDir, "hub.db"));
        try { expect(againBoard.milestones()).toHaveLength(1); expect(againBoard.milestones()[0]!.history).toHaveLength(2); } finally { againBoard.close(); }
        return;
      }
      if (mode === "conductor") {
        // #2254 AC2 through the same wire: the roles block names another peer, so the applying import is refused before any child runs and
        // the board keeps no milestone, while an ordinary instructed form is still the person's and runs as before.
        const { INSTRUCTION_IMPORT_CHILD_TIMEOUT_MS } = await import("../src/hub/instructed-exact.ts");
        const milestoneCount = () => { const current = new Board(join(stateDir, "hub.db")); try { return current.milestones().length; } finally { current.close(); } };
        await typed("run roadmap import-github --apply --repo example/repo");
        const refused = await tools.request({ t: "instruction_execute", session }, INSTRUCTION_IMPORT_CHILD_TIMEOUT_MS);
        expect(refused.ok).toBe(false);
        expect(refused.error).toContain("only the configured conductor may run the applying roadmap import");
        expect(refused.error).toContain("cd '");
        expect(refused.error).toContain("Success:");
        expect(milestoneCount()).toBe(0);
        const personBoard = new Board(join(stateDir, "hub.db"));
        const intentTask = personBoard.propose("user", { title: "independent instructed assignment", class: "implement" });
        try {
          personBoard.update(task.id, "user", "reviewer changed", { reviewer: "claude" });
          await typed(`run task unassign ${task.id} --role reviewer`);
          expect(await tools.request({ t: "instruction_execute", session }, 35_000)).toMatchObject({ ok: true, exitCode: 0 });
          expect(personBoard.get(task.id)).toMatchObject({ owner: "claude", reviewer: null });
          expect(personBoard.get(task.id)!.history.at(-1)).toMatchObject({ by: "user", instructedPeer: "claude", instructed: true });
          captured!.setMode("intent");
          await typed(`please assign task ${intentTask.id} to claude`);
          const intent = { t: "instruction_execute", session, argv: ["task", "assign", String(intentTask.id), "claude"] };
          expect(await tools.request(intent, 35_000)).toMatchObject({ ok: true, exitCode: 0 });
          expect(personBoard.get(intentTask.id)!.history.at(-1)).toMatchObject({ event: "reassigned", by: "user", instructedPeer: "claude", instructed: true });
          captured!.setMode("exact");
        } finally { personBoard.close(); }
        await typed("run backlog add implement conductor ordinary form");
        expect(await tools.request({ t: "instruction_execute", session }, 35_000)).toMatchObject({ ok: true, exitCode: 0 });
        const ordinaryBoard = new Board(join(stateDir, "hub.db"));
        try { expect(ordinaryBoard.list().some(row => row.title === "conductor ordinary form")).toBe(true); } finally { ordinaryBoard.close(); }
          return;
      }
      const countBeforeScreen = countTasks();
      const publicCommand = "run backlog add implement fixture public title";
      await typed(publicCommand); screenInputs.length = 0;
      expect((await tools.request({ t: "instruction_execute", session, argv: ["backlog", "add", "implement", "substituted"] }, 35_000)).ok).toBe(false);
      expect(await tools.request({ t: "instruction_execute", session }, 35_000)).toMatchObject({ ok: true, exitCode: 0 });
      expect(screenInputs).toEqual([publicCommand, JSON.stringify(["backlog", "add", "implement", "fixture", "public", "title"])]);
      const createdBoard = new Board(join(stateDir, "hub.db"));
      try {
        const created = createdBoard.list().filter(row => row.title === "fixture public title");
        expect(created).toHaveLength(1); expect(created[0]!.history[0]).toMatchObject({ by: "user", instructed: true, instructedPeer: "claude" });
      } finally { createdBoard.close(); }
      expect(countTasks()).toBe(countBeforeScreen + 1);
      screenInput = async text => ({ label: text.startsWith("[") ? "pii" : "clear", ms: 0 });
      await typed("run backlog add implement fixture private title"); screenInputs.length = 0;
      const rejected = await tools.request({ t: "instruction_execute", session }, 35_000);
      expect(rejected.ok).toBe(false); expect(rejected.error).toContain("privacy screening"); expect(screenInputs).toHaveLength(2);
      expect(countTasks()).toBe(countBeforeScreen + 1);
      expect(readFileSync(join(stateDir, "events.jsonl"), "utf8")).not.toContain("fixture private title");
      expect(readFileSync(join(stateDir, "hub.log"), "utf8")).not.toContain("fixture private title");
      expect(JSON.stringify(pushes)).not.toContain("fixture private title"); expect(JSON.stringify(worker.calls)).not.toContain("fixture private title");
      screenInput = async text => ({ label: text.includes("fixture sensitive title") ? "pii" : "clear", ms: 0 });
      await typed("run backlog add implement fixture sensitive title"); screenInputs.length = 0;
      expect((await tools.request({ t: "instruction_execute", session }, 35_000)).ok).toBe(false); expect(screenInputs).toHaveLength(1);
      expect(countTasks()).toBe(countBeforeScreen + 1);
      screenInput = async () => ({ label: "unknown", miss: "failed", ms: 0 });
      await typed("run backlog add implement fixture unknown title");
      expect((await tools.request({ t: "instruction_execute", session }, 35_000)).ok).toBe(false); expect(countTasks()).toBe(countBeforeScreen + 1);
      const { SCREEN_MAX_BYTES } = await import("../src/hub/inference.ts");
      await typed(`run backlog add implement ${"x".repeat(SCREEN_MAX_BYTES)}`);
      expect((await tools.request({ t: "instruction_execute", session }, 35_000)).ok).toBe(false); expect(countTasks()).toBe(countBeforeScreen + 1);
      let entered!: () => void, release!: () => void;
      const startedScreen = new Promise<void>(resolve => { entered = resolve; }), heldScreen = new Promise<void>(resolve => { release = resolve; });
      screenInput = async () => { entered(); await heldScreen; return { label: "clear", ms: 0 }; };
      await typed("run backlog add implement fixture stopped title");
      const pendingScreen = tools.request({ t: "instruction_execute", session }, 35_000);
      try {
        await startedScreen;
        expect((await tools.request({ t: "instruction_hook", op: "stop", session })).ok).toBe(true);
      } finally { release(); }
      expect((await pendingScreen).ok).toBe(false); expect(countTasks()).toBe(countBeforeScreen + 1);
      screenInput = async () => ({ label: "clear", ms: 0 });
      const planningBoard = new Board(join(stateDir, "hub.db"));
      const pinTask = planningBoard.propose("user", { title: "fixture pin task", class: "implement", backlog: true });
      const pullTask = planningBoard.propose("user", { title: "fixture pull task", class: "implement", backlog: true });
      planningBoard.plan(pullTask.id, "user", { reserved: "claude" }, 0, "fixture reservation");
      planningBoard.close();
      const pinArgs = `run backlog pin ${pinTask.id} 0 true fixture pin reason`;
      await typed(pinArgs); screenInputs.length = 0;
      expect((await tools.request({ t: "instruction_execute", session, argv: ["backlog", "pin", String(pinTask.id), "0", "false", "other"] }, 35_000)).ok).toBe(false);
      expect(await tools.request({ t: "instruction_execute", session }, 35_000)).toMatchObject({ ok: true, exitCode: 0 });
      expect(screenInputs).toEqual([pinArgs, JSON.stringify(["backlog", "pin", String(pinTask.id), "0", "true", "fixture", "pin", "reason"])]);
      const pinnedBoard = new Board(join(stateDir, "hub.db"));
      try { const pinned = pinnedBoard.get(pinTask.id)!; expect(pinned.pinned).toBe(true); expect(pinned.history.at(-1)).toMatchObject({ by: "user", instructed: true, instructedPeer: "claude", note: "fixture pin reason" }); } finally { pinnedBoard.close(); }
      expect((await tools.request({ t: "instruction_execute", session }, 35_000)).ok).toBe(false);
      screenInput = async text => ({ label: text.includes("sensitive planning reason") ? "pii" : "clear", ms: 0 });
      await typed(`run backlog pin ${pinTask.id} 1 false sensitive planning reason`);
      expect((await tools.request({ t: "instruction_execute", session }, 35_000)).ok).toBe(false);
      const privatePinBoard = new Board(join(stateDir, "hub.db"));
      try { expect(privatePinBoard.get(pinTask.id)!.pinned).toBe(true); expect(privatePinBoard.get(pinTask.id)!.planningRevision).toBe(1); } finally { privatePinBoard.close(); }
      expect(readFileSync(join(stateDir, "events.jsonl"), "utf8")).not.toContain("sensitive planning reason");
      screenInput = async () => ({ label: "clear", ms: 0 });
      await typed(`run backlog pull-ready ${pullTask.id} 1 fixture pull reason`);
      expect(await tools.request({ t: "instruction_execute", session }, 35_000)).toMatchObject({ ok: true, exitCode: 0 });
      const pulledBoard = new Board(join(stateDir, "hub.db"));
      try { const pulled = pulledBoard.get(pullTask.id)!; expect(pulled.state).toBe("proposed"); expect(pulled.history.find(entry => entry.event === "backlog pulled")).toMatchObject({ by: "user", instructed: true, instructedPeer: "claude", note: "fixture pull reason" }); } finally { pulledBoard.close(); }
      const { LocalPeer } = await import("../src/adapters/local-worker.ts");
      const { OmniRoute } = await import("../src/omniroute/client.ts");
      const localTitlePeer = new LocalPeer("local", { cwd, fixedModel: "fixture", omni: new OmniRoute({ urls: [], access_hosts: [] }), tools: { deny: [], permit: async () => false } });
      daemon.bus.add(localTitlePeer); await localTitlePeer.start();
      await typed("run title local fixture replacement");
      expect((await tools.request({ t: "instruction_execute", session }, 35_000)).ok).toBe(false);
      expect(localTitlePeer.sessionTitle).toBe("");
      expect(await localTitlePeer.setSessionTitle("fixture previous", false)).toEqual({ ok: true });
      await typed("run title local fixture replacement"); screenInputs.length = 0;
      const titleResult = await tools.request({ t: "instruction_execute", session }, 35_000);
      expect(titleResult.ok).toBe(true); expect(titleResult.output).toContain("fixture previous");
      expect(localTitlePeer.sessionTitle).toBe("fixture replacement");
      expect(screenInputs).toEqual(["run title local fixture replacement", JSON.stringify(["title", "local", "fixture", "replacement"]), "fixture previous"]);
      expect(titleResult.output).toContain("ahub title 'local' 'fixture previous'");
      const titleConsole = await ControlClient.connect(stateDir, { role: "console" });
      try { expect((await titleConsole.request({ t: "title", peer: "local", title: "fixture previous" })).ok).toBe(true); } finally { titleConsole.close(); }
      expect(localTitlePeer.sessionTitle).toBe("fixture previous");
      expect(await localTitlePeer.setSessionTitle("fixture replacement", false)).toEqual({ ok: true });
      screenInput = async text => ({ label: text.includes("fixture private replacement") ? "pii" : "clear", ms: 0 });
      await typed("run title local fixture private replacement");
      expect((await tools.request({ t: "instruction_execute", session }, 35_000)).ok).toBe(false);
      expect(localTitlePeer.sessionTitle).toBe("fixture replacement");
      expect(readFileSync(join(stateDir, "events.jsonl"), "utf8")).not.toContain("fixture private replacement");
      screenInput = async () => ({ label: "clear", ms: 0 });
      await typed("run title claude fixture invalid");
      expect((await tools.request({ t: "instruction_execute", session }, 35_000)).ok).toBe(false);
      let titleEntered!: () => void, titleRelease!: () => void;
      const titleStarted = new Promise<void>(resolve => { titleEntered = resolve; }), titleHold = new Promise<void>(resolve => { titleRelease = resolve; });
      screenInput = async () => { titleEntered(); await titleHold; return { label: "clear", ms: 0 }; };
      await typed("run title local fixture revoked");
      const titlePending = tools.request({ t: "instruction_execute", session }, 35_000);
      try { await titleStarted; expect((await tools.request({ t: "instruction_hook", op: "stop", session })).ok).toBe(true); } finally { titleRelease(); }
      expect((await titlePending).ok).toBe(false); expect(localTitlePeer.sessionTitle).toBe("fixture replacement");
      screenInput = async () => ({ label: "clear", ms: 0 });
      const originalTitleWrite = localTitlePeer.setSessionTitle.bind(localTitlePeer);
      let writeEntered!: () => void, writeRelease!: () => void;
      const writeStarted = new Promise<void>(resolve => { writeEntered = resolve; }), writeHold = new Promise<void>(resolve => { writeRelease = resolve; });
      localTitlePeer.setSessionTitle = async (...args) => { writeEntered(); await writeHold; return originalTitleWrite(...args); };
      await typed("run title local fixture late");
      const titleWrite = tools.request({ t: "instruction_execute", session }, 35_000);
      try { await writeStarted; expect((await tools.request({ t: "instruction_hook", op: "stop", session })).ok).toBe(true); } finally { writeRelease(); }
      expect((await titleWrite).ok).toBe(false); expect(localTitlePeer.sessionTitle).toBe("fixture replacement");
      localTitlePeer.setSessionTitle = originalTitleWrite;
      let changedEntered!: () => void, changedRelease!: () => void;
      const changedStarted = new Promise<void>(resolve => { changedEntered = resolve; }), changedHold = new Promise<void>(resolve => { changedRelease = resolve; });
      localTitlePeer.setSessionTitle = async (...args) => { changedEntered(); await changedHold; return originalTitleWrite(...args); };
      await typed("run title local fixture stale");
      const staleTitle = tools.request({ t: "instruction_execute", session }, 35_000);
      try { await changedStarted; expect(await originalTitleWrite("fixture concurrent", false)).toEqual({ ok: true }); } finally { changedRelease(); }
      expect((await staleTitle).ok).toBe(false); expect(localTitlePeer.sessionTitle).toBe("fixture concurrent");
      localTitlePeer.setSessionTitle = originalTitleWrite;
      await localTitlePeer.stop();
      screenInput = async () => ({ label: "clear", ms: 0 });
      const { SourceRegistry } = await import("../src/hub/sources.ts");
      const sources = new SourceRegistry(stateDir), source = sources.add({ bytes: Buffer.from("fixture study source"), kind: "file", origin: "fixture.txt", private: false, text: "fixture study source" });
      const contract = (question: string) => ({ question: "fixture study", scope: "synthetic", exclusions: [], sourceIds: [source.id], units: [{ id: "one", round: 0, question, perspective: "measurement", requiredOutput: "result", sourceIds: [source.id], dependsOn: [], purpose: "synthesis" }], deliverableSections: [{ id: "result", title: "Result", ownerUnitId: "one" }], stopPolicy: { maxUnits: 1, maxFollowUpRounds: 0, deadline: new Date(Date.now() + 86_400_000).toISOString() } });
      const personControl = await ControlClient.connect(stateDir, { role: "console" });
      try {
        const draftReply = await personControl.request({ t: "task", op: "study_draft", args: { parentTaskId: task.id, contract: contract("public research question") } });
        expect(draftReply.ok).toBe(true);
        const draft = JSON.parse(draftReply.text), studyCommand = `run study approve ${draft.id} ${draft.revision}`, beforeStudy = countTasks();
        await typed(studyCommand); screenInputs.length = 0;
        expect((await tools.request({ t: "instruction_execute", session, argv: ["study", "approve", draft.id, String(draft.revision + 1)] }, 35_000)).ok).toBe(false);
        expect(await tools.request({ t: "instruction_execute", session }, 35_000)).toMatchObject({ ok: true, exitCode: 0 });
        expect(screenInputs).toHaveLength(3); expect(screenInputs[0]).toBe(studyCommand);
        const studyBoard = new Board(join(stateDir, "hub.db"));
        try {
          expect(studyBoard.researchCampaign(draft.id, draft.revision)?.status).toBe("approved");
          expect(studyBoard.get(task.id)!.history.findLast(entry => entry.event === "study approved")).toMatchObject({ by: "user", instructed: true, instructedPeer: "claude" });
        } finally { studyBoard.close(); }
        expect(countTasks()).toBe(beforeStudy + 1);
        const privateParentBoard = new Board(join(stateDir, "hub.db"));
        const privateParent = privateParentBoard.propose("user", { title: "study fixture parent", class: "implement" }); privateParentBoard.close();
        const privateDraftReply = await personControl.request({ t: "task", op: "study_draft", args: { parentTaskId: privateParent.id, contract: contract("fixture confidential subject") } });
        expect(privateDraftReply.ok).toBe(true);
        const privateDraft = JSON.parse(privateDraftReply.text), beforePrivateStudy = countTasks();
        screenInput = async text => ({ label: text.includes("fixture confidential subject") ? "pii" : "clear", ms: 0 });
        await typed(`run study approve ${privateDraft.id} ${privateDraft.revision}`); screenInputs.length = 0;
        expect((await tools.request({ t: "instruction_execute", session }, 35_000)).ok).toBe(false); expect(screenInputs).toHaveLength(3);
        const privateStudyBoard = new Board(join(stateDir, "hub.db"));
        try { expect(privateStudyBoard.researchCampaign(privateDraft.id, privateDraft.revision)?.status).toBe("draft"); } finally { privateStudyBoard.close(); }
        expect(countTasks()).toBe(beforePrivateStudy);
      } finally { personControl.close(); }
      screenInput = async () => ({ label: "clear", ms: 0 });
      const settingPrompt = "3004bef3-8884-4e54-bbf2-c5c760a52095", settingArgs = "run settings set tasks.auto_pull true --yes", settingAt = Date.now();
      expect(captured!.pending({ session, promptId: settingPrompt, transcript, home: config, cwd, project: cwd, peer: "claude", hash: instructionHash(settingArgs) }, settingAt)).toBe(true);
      writeFileSync(transcript, JSON.stringify({ type: "user", uuid: "3004bef3-8884-4e54-bbf2-c5c760a52096", sessionId: session, promptId: settingPrompt, version: "2.1.329", timestamp: new Date(settingAt + 1).toISOString(), cwd, isSidechain: false, origin: { kind: "human" }, message: { role: "user", content: `<command-message>agent-hub:ahub</command-message>\n<command-name>/agent-hub:ahub</command-name>\n<command-args>${settingArgs}</command-args>` } }) + "\n");
      await Bun.sleep(5);
      const settingResult = await tools.request({ t: "instruction_execute", session }, 35_000);
      expect(settingResult).toMatchObject({ ok: true, exitCode: 0 });
      expect(JSON.parse(readFileSync(join(cwd, ".agenthub", "config.local.json"), "utf8")).tasks.auto_pull).toBe(true);
      const closedForms = ["run agents trust jcode 1.0", "run settings set local.bash_network true", "run reset", "run sdlc merge 1", "run peer takeover claude"];
      const admittedBefore = readFileSync(join(stateDir, "events.jsonl"), "utf8").split("\n").filter(line => line.includes('"instructed":true')).length;
      for (const closed of closedForms) {
        const closedPrompt = crypto.randomUUID(), closedAt = Date.now();
        expect(captured!.pending({ session, promptId: closedPrompt, transcript, home: config, cwd, project: cwd, peer: "claude", hash: instructionHash(closed) }, closedAt)).toBe(true);
        writeFileSync(transcript, JSON.stringify({ type: "user", uuid: crypto.randomUUID(), sessionId: session, promptId: closedPrompt, version: "2.1.329", timestamp: new Date(closedAt + 1).toISOString(), cwd, isSidechain: false, origin: { kind: "human" }, message: { role: "user", content: `<command-message>agent-hub:ahub</command-message>\n<command-name>/agent-hub:ahub</command-name>\n<command-args>${closed}</command-args>` } }) + "\n");
        await Bun.sleep(5);
        const refused = await tools.request({ t: "instruction_execute", session }, 35_000);
        expect(refused.ok).toBe(false);
        expect(refused.error).toContain("not proven for instructed exact mode");
        expect(refused.error).toContain("cd '");
        expect(refused.error).toContain("Success:");
      }
      expect(readFileSync(join(stateDir, "events.jsonl"), "utf8").split("\n").filter(line => line.includes('"instructed":true')).length).toBe(admittedBefore);
      const modePrompt = "3004bef3-8884-4e54-bbf2-c5c760a52103", modeArgs = "run settings set instructed.mode off", modeAt = Date.now();
      expect(captured!.pending({ session, promptId: modePrompt, transcript, home: config, cwd, project: cwd, peer: "claude", hash: instructionHash(modeArgs) }, modeAt)).toBe(true);
      writeFileSync(transcript, JSON.stringify({ type: "user", uuid: "3004bef3-8884-4e54-bbf2-c5c760a52104", sessionId: session, promptId: modePrompt, version: "2.1.329", timestamp: new Date(modeAt + 1).toISOString(), cwd, isSidechain: false, origin: { kind: "human" }, message: { role: "user", content: `<command-message>agent-hub:ahub</command-message>\n<command-name>/agent-hub:ahub</command-name>\n<command-args>${modeArgs}</command-args>` } }) + "\n");
      await Bun.sleep(5);
      expect((await tools.request({ t: "instruction_execute", session }, 35_000)).ok).toBe(false);
      expect((JSON.parse(readFileSync(join(cwd, ".agenthub", "config.local.json"), "utf8")).instructed ?? {}).mode).toBeUndefined();
      const installedEntry = join(install, "src/cli/main.js"), entry = readFileSync(installedEntry, "utf8");
      const floodPrompt = "3004bef3-8884-4e54-bbf2-c5c760a52105", floodArgs = `run task unassign ${task.id}`, floodAt = Date.now();
      expect(captured!.pending({ session, promptId: floodPrompt, transcript, home: config, cwd, project: cwd, peer: "claude", hash: instructionHash(floodArgs) }, floodAt)).toBe(true);
      writeFileSync(transcript, JSON.stringify({ type: "user", uuid: "3004bef3-8884-4e54-bbf2-c5c760a52106", sessionId: session, promptId: floodPrompt, version: "2.1.329", timestamp: new Date(floodAt + 1).toISOString(), cwd, isSidechain: false, origin: { kind: "human" }, message: { role: "user", content: `<command-message>agent-hub:ahub</command-message>\n<command-name>/agent-hub:ahub</command-name>\n<command-args>${floodArgs}</command-args>` } }) + "\n");
      writeFileSync(installedEntry, 'process.stdout.write("x".repeat(65537));');
      await Bun.sleep(5);
      const flooded = await tools.request({ t: "instruction_execute", session }, 35_000);
      expect(flooded.ok).toBe(false); expect(flooded.error).toContain("output exceeded its limit");
      writeFileSync(installedEntry, entry);
      const pendingBoard = new Board(join(stateDir, "hub.db"));
      let pendingTask: number;
      try { pendingTask = pendingBoard.propose("user", { title: "stop race fixture", class: "implement" }).id; } finally { pendingBoard.close(); }
      writeFileSync(installedEntry, entry.replace("// Shell completion asks", "if (process.env.AGENTHUB_INSTRUCTED_IPC) await Bun.sleep(500);\n// Shell completion asks"));
      const stopPrompt = "3004bef3-8884-4e54-bbf2-c5c760a52099", stopArgs = `run task assign ${pendingTask} claude`, stopAt = Date.now();
      expect(captured!.pending({ session, promptId: stopPrompt, transcript, home: config, cwd, project: cwd, peer: "claude", hash: instructionHash(stopArgs) }, stopAt)).toBe(true);
      writeFileSync(transcript, JSON.stringify({ type: "user", uuid: "3004bef3-8884-4e54-bbf2-c5c760a52100", sessionId: session, promptId: stopPrompt, version: "2.1.329", timestamp: new Date(stopAt + 1).toISOString(), cwd, isSidechain: false, origin: { kind: "human" }, message: { role: "user", content: `<command-message>agent-hub:ahub</command-message>\n<command-name>/agent-hub:ahub</command-name>\n<command-args>${stopArgs}</command-args>` } }) + "\n");
      await Bun.sleep(5);
      const running = tools.request({ t: "instruction_execute", session }, 35_000);
      const { Database } = await import("bun:sqlite"); const inspect = new Database(join(stateDir, "hub.db"), { readonly: true });
      let spent = false;
      try { for (let n = 0; n < 100 && !spent; n++) { spent = (inspect.query("SELECT state FROM instruction_receipts WHERE prompt_id = ?").get(stopPrompt) as { state: string } | null)?.state === "closed"; if (!spent) await Bun.sleep(5); } } finally { inspect.close(); }
      expect(spent).toBe(true);
      expect((await tools.request({ t: "instruction_hook", op: "stop", session })).ok).toBe(true);
      expect((await running).ok).toBe(false);
      const afterStop = new Board(join(stateDir, "hub.db"));
      try { expect(afterStop.get(pendingTask)!.owner).toBeNull(); } finally { afterStop.close(); }
      writeFileSync(installedEntry, entry);
      const offPrompt = "3004bef3-8884-4e54-bbf2-c5c760a52097", offArgs = `run task unassign ${task.id}`, offAt = Date.now();
      expect(captured!.pending({ session, promptId: offPrompt, transcript, home: config, cwd, project: cwd, peer: "claude", hash: instructionHash(offArgs) }, offAt)).toBe(true);
      writeFileSync(transcript, JSON.stringify({ type: "user", uuid: "3004bef3-8884-4e54-bbf2-c5c760a52098", sessionId: session, promptId: offPrompt, version: "2.1.329", timestamp: new Date(offAt + 1).toISOString(), cwd, isSidechain: false, origin: { kind: "human" }, message: { role: "user", content: `<command-message>agent-hub:ahub</command-message>\n<command-name>/agent-hub:ahub</command-name>\n<command-args>${offArgs}</command-args>` } }) + "\n");
      expect((await tools.request({ t: "settings_set", key: "instructed.mode", value: "off" })).ok).toBe(false);
      let terminalOutput = "";
      const person = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), "settings", "set", "instructed.mode", "off"], { cwd, env: { ...personEnv(process.env), AGENTHUB_STATE_DIR: stateDir, AGENTHUB_PROJECT_DIR: cwd }, terminal: { cols: 100, rows: 20, data: (_term: unknown, bytes: Uint8Array) => { terminalOutput += new TextDecoder().decode(bytes); } } } as never);
      expect(await person.exited).toBe(0);
      expect(terminalOutput).toContain("witness off");
      const localConfig = join(cwd, ".agenthub", "config.local.json");
      const local = JSON.parse(readFileSync(localConfig, "utf8")); local.instructed = { mode: "off" }; writeFileSync(localConfig, JSON.stringify(local));
      await Bun.sleep(5);
      const disabled = await tools.request({ t: "instruction_execute", session }, 35_000);
      expect(disabled.ok).toBe(false); expect(disabled.error).toContain("instructed.mode is off");
      expect(disabled.error).toContain("ahub settings set instructed.mode exact"); expect(disabled.error).not.toContain(offArgs);
      local.instructed.mode = "exact"; writeFileSync(localConfig, JSON.stringify(local));
      // An agent's direct file edit cannot re-enable a mode the person disabled.
      expect((await tools.request({ t: "instruction_execute", session }, 35_000)).ok).toBe(false);
      const reenable = await ControlClient.connect(stateDir, { role: "console" });
      try {
        expect((await reenable.request({ t: "settings_set", key: "instructed.mode", value: "exact" })).ok).toBe(true);
        local.instructed.mode = "off"; writeFileSync(localConfig, JSON.stringify(local));
        const view = await reenable.request({ t: "settings_get" });
        expect(view.rows.find((row: { key: string }) => row.key === "instructed.mode").value).toBe("exact");
      } finally { reenable.close(); }
      captured!.setMode("intent");
      const intentBoard = new Board(join(stateDir, "hub.db"));
      const intentTask = intentBoard.propose("user", { title: "intent fixture", class: "implement", plan: { claims: ["fixture claim"] } });
      intentBoard.update(intentTask.id, "claude", "declined", {}); intentBoard.close();
      const exactPrompt = "3004bef3-8884-4e54-bbf2-c5c760a52115", exactArgs = `run task assign ${intentTask.id} claude`, exactAt = Date.now();
      expect(captured!.pending({ session, promptId: exactPrompt, transcript, home: config, cwd, project: cwd, peer: "claude", hash: instructionHash(exactArgs) }, exactAt)).toBe(true);
      writeFileSync(transcript, JSON.stringify({ type: "user", uuid: "3004bef3-8884-4e54-bbf2-c5c760a52116", sessionId: session, promptId: exactPrompt, version: "2.1.329", timestamp: new Date(exactAt + 1).toISOString(), cwd, isSidechain: false, origin: { kind: "human" }, message: { role: "user", content: `<command-message>agent-hub:ahub</command-message>\n<command-name>/agent-hub:ahub</command-name>\n<command-args>${exactArgs}</command-args>` } }) + "\n");
      await Bun.sleep(5);
      expect((await tools.request({ t: "instruction_execute", session, argv: ["capabilities"] }, 35_000)).ok).toBe(false);
      const intentPrompt = "3004bef3-8884-4e54-bbf2-c5c760a52109", intentArgs = `please assign task ${intentTask.id} to claude and mark claim 1 supported`, intentAt = Date.now();
      expect(captured!.pending({ session, promptId: intentPrompt, transcript, home: config, cwd, project: cwd, peer: "claude", hash: instructionHash(intentArgs) }, intentAt)).toBe(true);
      writeFileSync(transcript, JSON.stringify({ type: "user", uuid: "3004bef3-8884-4e54-bbf2-c5c760a52110", sessionId: session, promptId: intentPrompt, version: "2.1.329", timestamp: new Date(intentAt + 1).toISOString(), cwd, isSidechain: false, origin: { kind: "human" }, message: { role: "user", content: `<command-message>agent-hub:ahub</command-message>\n<command-name>/agent-hub:ahub</command-name>\n<command-args>${intentArgs}</command-args>` } }) + "\n");
      await Bun.sleep(5);
      expect((await tools.request({ t: "instruction_execute", session, argv: ["task", "assign", String(intentTask.id), "claude"] }, 35_000)).ok).toBe(true);
      const wrongVerdict = await tools.request({ t: "instruction_execute", session, argv: ["review", "999999", "approved"] }, 35_000);
      expect(wrongVerdict.ok).toBe(false); expect(wrongVerdict.error).toContain("not written");
      const wrongSlot = await tools.request({ t: "instruction_execute", session, argv: ["task", "claim", String(intentTask.id), "2", "supported"] }, 35_000);
      expect(wrongSlot.ok).toBe(false); expect(wrongSlot.error).toContain("not written");
      const freeText = await tools.request({ t: "instruction_execute", session, argv: ["review", String(intentTask.id), "approved", "a note"] }, 35_000);
      expect(freeText.ok).toBe(false); expect(freeText.error).toContain("free text");
      expect((await tools.request({ t: "instruction_execute", session, argv: ["task", "claim", String(intentTask.id), "1", "supported"] }, 35_000)).ok).toBe(true);
      expect((await tools.request({ t: "instruction_execute", session, argv: ["capabilities"] }, 35_000)).ok).toBe(true);
      expect((await tools.request({ t: "instruction_execute", session, argv: ["settings", "set", "tasks.auto_pull", "false"] }, 35_000)).ok).toBe(false);
      const intentRead = new Board(join(stateDir, "hub.db"));
      try {
        expect(intentRead.get(intentTask.id)!.history.findLast(entry => entry.event === "reassigned")).toMatchObject({ by: "user", instructed: true, instructedPeer: "claude" });
        expect(intentRead.get(intentTask.id)!.history.findLast(entry => entry.event === "claim verdict")).toMatchObject({ by: "user", instructed: true, instructedPeer: "claude", claim: { slot: 1, verdict: "supported" } });
        intentRead.update(intentTask.id, "user", "fixture accepted", { state: "in_progress", reviewer: "user" });
        intentRead.update(intentTask.id, "claude", "fixture done", { state: "in_review" });
      } finally { intentRead.close(); }
      const verdictPrompt = "3004bef3-8884-4e54-bbf2-c5c760a52111", verdictArgs = `please approve task ${intentTask.id}`, verdictAt = Date.now();
      expect(captured!.pending({ session, promptId: verdictPrompt, transcript, home: config, cwd, project: cwd, peer: "claude", hash: instructionHash(verdictArgs) }, verdictAt)).toBe(true);
      writeFileSync(transcript, JSON.stringify({ type: "user", uuid: "3004bef3-8884-4e54-bbf2-c5c760a52112", sessionId: session, promptId: verdictPrompt, version: "2.1.329", timestamp: new Date(verdictAt + 1).toISOString(), cwd, isSidechain: false, origin: { kind: "human" }, message: { role: "user", content: `<command-message>agent-hub:ahub</command-message>\n<command-name>/agent-hub:ahub</command-name>\n<command-args>${verdictArgs}</command-args>` } }) + "\n");
      await Bun.sleep(5);
      const verdict = await tools.request({ t: "instruction_execute", session, argv: ["review", String(intentTask.id), "approved"] }, 35_000);
      expect(verdict).toMatchObject({ ok: true, exitCode: 0 });
      const verdictBoard = new Board(join(stateDir, "hub.db"));
      try { expect(verdictBoard.get(intentTask.id)!.history.findLast(entry => entry.event === "approved")).toMatchObject({ by: "user", event: "approved", instructed: true, instructedPeer: "claude" }); } finally { verdictBoard.close(); }
      for (const prompt of [intentArgs, verdictArgs]) {
        expect(readFileSync(join(stateDir, "events.jsonl"), "utf8")).not.toContain(prompt);
        expect(readFileSync(join(stateDir, "hub.log"), "utf8")).not.toContain(prompt);
        expect(JSON.stringify(await tools.request({ t: "status" }))).not.toContain(prompt);
        expect(JSON.stringify(pushes)).not.toContain(prompt);
        expect(JSON.stringify(worker.calls)).not.toContain(prompt);
      }
      // #1622 family 4: an instructed milestone verdict. Two milestones, so a refused attempt can be told apart from the executed one.
      const milestoneBoard = new Board(join(stateDir, "hub.db"));
      const settled = milestoneBoard.newMilestone({ title: "Instructed settle", outcome: "Outcome", state: "active" }, "user"), wrongId = milestoneBoard.newMilestone({ title: "Not named", outcome: "Outcome", state: "active" }, "user");
      milestoneBoard.close();
      const milestonePrompt = async (promptId: string, uuid: string, text: string) => {
        const at = Date.now();
        expect(captured!.pending({ session, promptId, transcript, home: config, cwd, project: cwd, peer: "claude", hash: instructionHash(text) }, at)).toBe(true);
        writeFileSync(transcript, JSON.stringify({ type: "user", uuid, sessionId: session, promptId, version: "2.1.329", timestamp: new Date(at + 1).toISOString(), cwd, isSidechain: false, origin: { kind: "human" }, message: { role: "user", content: `<command-message>agent-hub:ahub</command-message>\n<command-name>/agent-hub:ahub</command-name>\n<command-args>${text}</command-args>` } }) + "\n");
        await Bun.sleep(5);
      };
      await milestonePrompt("3004bef3-8884-4e54-bbf2-c5c760a52141", "3004bef3-8884-4e54-bbf2-c5c760a52142", `please close milestone ${settled.id} as done`);
      const unnamed = await tools.request({ t: "instruction_execute", session, argv: ["roadmap", "state", String(wrongId.id), "done"] }, 35_000);
      expect(unnamed.ok).toBe(false); expect(String(unnamed.error)).toContain("not written in the person's instruction");
      const notFinal = await tools.request({ t: "instruction_execute", session, argv: ["roadmap", "state", String(settled.id), "active"] }, 35_000);
      expect(notFinal.ok).toBe(false);
      const roadmapDone = await tools.request({ t: "instruction_execute", session, argv: ["roadmap", "state", String(settled.id), "done"] }, 35_000);
      expect(roadmapDone).toMatchObject({ ok: true, exitCode: 0 });
      const roadmapRead = new Board(join(stateDir, "hub.db"));
      try {
        expect(roadmapRead.milestone(settled.id)!.state).toBe("done");
        expect(roadmapRead.milestone(settled.id)!.history.at(-1)).toMatchObject({ by: "user", event: "state", fields: ["state"], instructed: true, instructedPeer: "claude" });
        expect(roadmapRead.milestone(wrongId.id)!.state).toBe("active"); // a refused attempt wrote nothing
        expect(roadmapRead.hasInstructedMilestoneHistory()).toBe(true);
      } finally { roadmapRead.close(); }
      captured!.setMode("exact");
      const manifestPrompt = "3004bef3-8884-4e54-bbf2-c5c760a52121", manifestArgs = `run task claim ${intentTask.id} 1 unsupported --manifest input.json --disposition resolved`, manifestAt = Date.now();
      expect(captured!.pending({ session, promptId: manifestPrompt, transcript, home: config, cwd, project: cwd, peer: "claude", hash: instructionHash(manifestArgs) }, manifestAt)).toBe(true);
      writeFileSync(transcript, JSON.stringify({ type: "user", uuid: "3004bef3-8884-4e54-bbf2-c5c760a52122", sessionId: session, promptId: manifestPrompt, version: "2.1.329", timestamp: new Date(manifestAt + 1).toISOString(), cwd, isSidechain: false, origin: { kind: "human" }, message: { role: "user", content: `<command-message>agent-hub:ahub</command-message>\n<command-name>/agent-hub:ahub</command-name>\n<command-args>${manifestArgs}</command-args>` } }) + "\n");
      await Bun.sleep(5);
      expect((await tools.request({ t: "instruction_execute", session }, 35_000)).ok).toBe(false);
      const claimPrompt = "3004bef3-8884-4e54-bbf2-c5c760a52117", claimArgs = `run task claim ${intentTask.id} 1 unsupported`, claimAt = Date.now();
      expect(captured!.pending({ session, promptId: claimPrompt, transcript, home: config, cwd, project: cwd, peer: "claude", hash: instructionHash(claimArgs) }, claimAt)).toBe(true);
      writeFileSync(transcript, JSON.stringify({ type: "user", uuid: "3004bef3-8884-4e54-bbf2-c5c760a52118", sessionId: session, promptId: claimPrompt, version: "2.1.329", timestamp: new Date(claimAt + 1).toISOString(), cwd, isSidechain: false, origin: { kind: "human" }, message: { role: "user", content: `<command-message>agent-hub:ahub</command-message>\n<command-name>/agent-hub:ahub</command-name>\n<command-args>${claimArgs}</command-args>` } }) + "\n");
      await Bun.sleep(5);
      expect((await tools.request({ t: "instruction_execute", session, argv: ["task", "claim", String(intentTask.id), "1", "supported"] }, 35_000)).ok).toBe(false);
      expect((await tools.request({ t: "instruction_execute", session }, 35_000))).toMatchObject({ ok: true, exitCode: 0 });
      expect((await tools.request({ t: "instruction_execute", session }, 35_000)).ok).toBe(false);
      const claimBoard = new Board(join(stateDir, "hub.db"));
      try {
        const claims = claimBoard.get(intentTask.id)!.history.filter(entry => entry.event === "claim verdict");
        expect(claims).toHaveLength(2); expect(claims.at(-1)).toMatchObject({ by: "user", instructed: true, instructedPeer: "claude", claim: { slot: 1, verdict: "unsupported" } });
      } finally { claimBoard.close(); }
      expect(readFileSync(join(stateDir, "events.jsonl"), "utf8")).not.toContain(claimArgs);
      const read = new Board(join(stateDir, "hub.db"));
      let privateId: number;
      try {
        const saved = read.get(task.id)!; expect(saved.owner).toBe("claude"); expect(saved.history.at(-1)).toMatchObject({ by: "user", instructed: true, instructedPeer: "claude" });
        privateId = read.propose("user", { title: "private fixture", class: "implement", signals: ["pii"], plan: { claims: ["private claim"] } }).id;
      } finally { read.close(); }
      captured!.setMode("intent");
      const privateIntentPrompt = "3004bef3-8884-4e54-bbf2-c5c760a52113", privateIntent = `please assign task ${privateId}`, privateIntentAt = Date.now();
      expect(captured!.pending({ session, promptId: privateIntentPrompt, transcript, home: config, cwd, project: cwd, peer: "claude", hash: instructionHash(privateIntent) }, privateIntentAt)).toBe(true);
      writeFileSync(transcript, JSON.stringify({ type: "user", uuid: "3004bef3-8884-4e54-bbf2-c5c760a52114", sessionId: session, promptId: privateIntentPrompt, version: "2.1.329", timestamp: new Date(privateIntentAt + 1).toISOString(), cwd, isSidechain: false, origin: { kind: "human" }, message: { role: "user", content: `<command-message>agent-hub:ahub</command-message>\n<command-name>/agent-hub:ahub</command-name>\n<command-args>${privateIntent}</command-args>` } }) + "\n");
      await Bun.sleep(5);
      const privateIntentResult = await tools.request({ t: "instruction_execute", session, argv: ["task", "assign", String(privateId), "claude"] }, 35_000);
      expect(privateIntentResult.ok).toBe(false); expect(privateIntentResult.error).toContain("private work");
      captured!.setMode("exact");
      const privateClaimPrompt = "3004bef3-8884-4e54-bbf2-c5c760a52119", privateClaim = `run task claim ${privateId} 1 supported`, privateClaimAt = Date.now();
      expect(captured!.pending({ session, promptId: privateClaimPrompt, transcript, home: config, cwd, project: cwd, peer: "claude", hash: instructionHash(privateClaim) }, privateClaimAt)).toBe(true);
      writeFileSync(transcript, JSON.stringify({ type: "user", uuid: "3004bef3-8884-4e54-bbf2-c5c760a52120", sessionId: session, promptId: privateClaimPrompt, version: "2.1.329", timestamp: new Date(privateClaimAt + 1).toISOString(), cwd, isSidechain: false, origin: { kind: "human" }, message: { role: "user", content: `<command-message>agent-hub:ahub</command-message>\n<command-name>/agent-hub:ahub</command-name>\n<command-args>${privateClaim}</command-args>` } }) + "\n");
      await Bun.sleep(5);
      const privateClaimResult = await tools.request({ t: "instruction_execute", session }, 35_000);
      expect(privateClaimResult.ok).toBe(false); expect(privateClaimResult.error).toContain("private work");
      const privateClaimBoard = new Board(join(stateDir, "hub.db"));
      try { expect(privateClaimBoard.get(privateId)!.history.some(entry => entry.event === "claim verdict")).toBe(false); } finally { privateClaimBoard.close(); }
      const privatePrompt = "3004bef3-8884-4e54-bbf2-c5c760a52093", privateArgs = `run task assign ${privateId} claude`, privateAt = Date.now();
      expect(captured!.pending({ session, promptId: privatePrompt, transcript, home: config, cwd, project: cwd, peer: "claude", hash: instructionHash(privateArgs) }, privateAt)).toBe(true);
      writeFileSync(transcript, JSON.stringify({ type: "user", uuid: "3004bef3-8884-4e54-bbf2-c5c760a52094", sessionId: session, promptId: privatePrompt, version: "2.1.329", timestamp: new Date(privateAt + 1).toISOString(), cwd, isSidechain: false, origin: { kind: "human" }, message: { role: "user", content: `<command-message>agent-hub:ahub</command-message>\n<command-name>/agent-hub:ahub</command-name>\n<command-args>${privateArgs}</command-args>` } }) + "\n");
      await Bun.sleep(5);
      expect((await tools.request({ t: "instruction_execute", session }, 35_000)).ok).toBe(false);
      const after = new Board(join(stateDir, "hub.db"));
      let publicId: number;
      try {
        expect(after.get(privateId)!.owner).toBeNull();
        after.update(privateId, "user", "assigned", { owner: "claude" });
        publicId = after.propose("user", { title: "public while private", class: "implement" }).id;
      } finally { after.close(); }
      const privateTurnPrompt = "3004bef3-8884-4e54-bbf2-c5c760a52101", privateTurnArgs = `run task assign ${publicId} claude`, privateTurnAt = Date.now();
      expect(captured!.pending({ session, promptId: privateTurnPrompt, transcript, home: config, cwd, project: cwd, peer: "claude", hash: instructionHash(privateTurnArgs) }, privateTurnAt)).toBe(true);
      writeFileSync(transcript, JSON.stringify({ type: "user", uuid: "3004bef3-8884-4e54-bbf2-c5c760a52102", sessionId: session, promptId: privateTurnPrompt, version: "2.1.329", timestamp: new Date(privateTurnAt + 1).toISOString(), cwd, isSidechain: false, origin: { kind: "human" }, message: { role: "user", content: `<command-message>agent-hub:ahub</command-message>\n<command-name>/agent-hub:ahub</command-name>\n<command-args>${privateTurnArgs}</command-args>` } }) + "\n");
      await Bun.sleep(5);
      expect((await tools.request({ t: "instruction_execute", session }, 35_000)).ok).toBe(false);
      const privateCheck = new Board(join(stateDir, "hub.db"));
      try { expect(privateCheck.get(publicId)!.owner).toBeNull(); } finally { privateCheck.close(); }
    } finally { tools.close(); native.close(); }
  } finally {
    await daemon?.stop(); worker.stop(); keys.forEach((key, index) => previous[index] === undefined ? delete process.env[key] : process.env[key] = previous[index]);
    rmSync(root, { recursive: true, force: true });
  }
}

test("#2257 release syntax binds exact names, UTC dates and revisions and stays closed to intent and live-test", async () => {
  const { exactForm } = await import("../src/hub/instructed-exact.ts");
  const { intentForm } = await import("../src/hub/instructed-intent.ts");
  const { liveTestRefusal } = await import("../src/cli/identity.ts");
  expect(exactForm(["release", "new", "wave", "deliver", "0"])?.release).toMatchObject({ input: { name: "wave", goal: "deliver", order: 0 } });
  for (const line of ["new wave deliver 1", "plan wave 0 ship=none", "activate wave 1", "freeze wave 2", "ship wave 3", "drop wave 0"]) {
    const args = line.split(" ");
    expect(intentForm(["release", ...args])).toBeUndefined();
    expect(liveTestRefusal("release", args)).toBe(true);
  }
  expect(liveTestRefusal("release", ["list"])).toBe(true);
  for (const line of ["new wave --goal --order 1", "new wave --goal x --goal y --order 1", "plan wave 0", "plan wave 1 cut=none cut=none",
    "plan wave 1 start=2026-02-29", "plan wave 1 state=shipped", "activate wave -1", "ship wave 9007199254740992", "drop wave 0 --yes", "cut wave 1"])
    expect(exactForm(["release", ...line.split(" ")]), line).toBeUndefined();
});

for (const mode of ["release", "release-planner", "release-denied"] as const)
  test(`#2257 board ${mode} uses only its own release authority`, () => instructedE2E(mode), 20_000);
test("#2255 real CLI and isolated daemon bind a no-PR acceptance to one exact receipt", () => instructedE2E("release", "arev"), 30_000);
test("#2252 managed handoff binds exact operands and one-use receipts to the conductor session", () => instructedE2E("handoff"), 30_000);
test("#2253 the daemon revokes and commits distinct stamp receipts over inherited IPC", () => instructedE2E("stamp"), 20000);
test("the daemon executes confirmed exact and intent commands through its inherited installed CLI socket", () => instructedE2E("main"), 30_000);
test("the daemon admits a slow but clear privacy screen through its inherited installed CLI socket", () => instructedE2E("slow"), 30_000);
test("the daemon bounds a hung privacy screen through its inherited installed CLI socket", () => instructedE2E("bounded"), 30_000);
test("the daemon imports and links a milestone once through the configured conductor", () => instructedE2E("import"), 30_000);
test("the daemon refuses the applying import to a peer the roles block does not name conductor", () => instructedE2E("conductor"), 30_000);


test("control client handshakes and exchanges a request over inherited Bun IPC", async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os"), { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "ahub-ipc-control-"));
  try {
    writeFileSync(join(dir, "status.json"), JSON.stringify({ controlPort: 12345, protocol: 17, protocolMin: 16, protocolMax: 17 }));
    writeFileSync(join(dir, "control-token"), "test-only");
    const module = import.meta.resolve("../src/hub/control-client.ts");
    const code = `const W=globalThis.WebSocket; globalThis.WebSocket=class extends W { constructor(){throw Error("unexpected websocket")} }; const {ControlClient}=await import(${JSON.stringify(module)}); const c=await ControlClient.connect(${JSON.stringify(dir)}, {role:"console"}); const result=await c.request({t:"probe"}); if(!result.ok) process.exit(2); c.close(); try { await ControlClient.connect(${JSON.stringify(dir)}, {role:"console"}); process.exit(3); } catch { process.exit(0); }`;
    const kinds: string[] = [];
    const child = Bun.spawn({ cmd: [process.execPath, "-e", code], env: { ...process.env, AGENTHUB_INSTRUCTED_IPC: "1" }, stdin: "ignore", stdout: "pipe", stderr: "pipe", serialization: "json", ipc(message, process) {
      kinds.push(message.t);
      process.send(message.t === "hello" ? { t: "welcome", ok: true, rid: message.rid, protocol: 17 } : { ok: message.t === "probe", rid: message.rid });
    } });
    const [exit, error] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect({ exit, error, kinds }).toEqual({ exit: 0, error: "", kinds: ["hello", "probe"] });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("instructed mode is machine-local and cannot be changed by a tools CLI", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { spawnSync } = await import("node:child_process");
  const { tmpdir } = await import("node:os"), { join } = await import("node:path");
  const { loadConfig } = await import("../src/hub/daemon.ts");
  const { validateRawConfig } = await import("../src/hub/config-apply.ts");
  const { classifyPeerCommand } = await import("../src/cli/identity.ts");
  const root = mkdtempSync(join(tmpdir(), "ahub-exact-config-"));
  try {
    expect(spawnSync("git", ["init", "-q", root], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } }).status).toBe(0);
    mkdirSync(join(root, ".agenthub"));
    writeFileSync(join(root, ".agenthub", "config.json"), JSON.stringify({ instructed: { mode: "off" } }));
    expect(spawnSync("git", ["-C", root, "add", "-f", ".agenthub/config.json"]).status).toBe(0);
    expect(loadConfig(root).instructed?.mode).toBe("intent");
    writeFileSync(join(root, ".agenthub", "config.local.json"), JSON.stringify({ instructed: { mode: "off" } }));
    expect(loadConfig(root).instructed?.mode).toBe("off");
    expect(() => validateRawConfig({ instructed: { mode: "off" } })).not.toThrow();
    expect(() => validateRawConfig({ instructed: { mode: "intent" } })).not.toThrow();
    expect(() => validateRawConfig({ instructed: { mode: "unknown" } })).toThrow();
    expect(classifyPeerCommand("settings", ["set", "instructed.mode", "exact"])).toBe("console");
    expect(classifyPeerCommand("instructed", ["run"])).toBe("allowed");
    const { InstructionReceipts } = await import("../src/hub/instruction-receipt.ts");
    const witnessFile = join(root, "witness.db");
    const witness = new InstructionReceipts(witnessFile, async () => undefined);
    expect(witness.mode()).toBe("intent"); witness.setMode("off"); witness.close();
    const restarted = new InstructionReceipts(witnessFile, async () => undefined);
    try { expect(restarted.mode()).toBe("off"); restarted.seedMode(() => { throw new Error("display must not be read"); }); restarted.setMode("exact"); expect(restarted.mode()).toBe("exact"); } finally { restarted.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("an instructed CLI bootstrap refuses WebSocket construction", async () => {
  const { mkdtempSync, copyFileSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os"), { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "ahub-exact-bootstrap-"));
  try {
    copyFileSync(join(import.meta.dir, "../src/cli/main.js"), join(root, "main.js"));
    writeFileSync(join(root, "main.ts"), 'try { new WebSocket("ws://127.0.0.1:1"); console.log("opened"); } catch { console.log("blocked"); }');
    const child = Bun.spawn([process.execPath, join(root, "main.js"), "version"], { env: { ...process.env, AGENTHUB_INSTRUCTED_IPC: "1" }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [code, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    expect({ code, output: output.trim() }).toEqual({ code: 0, output: "blocked" });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("the exact spending-setting arity matches the real CLI parser", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os"), { join } = await import("node:path");
  const { exactForm } = await import("../src/hub/instructed-exact.ts");
  const cwd = mkdtempSync(join(tmpdir(), "ahub-exact-arity-"));
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !/^(AGENTHUB_|CLAUDE|CODEX_|ORCA_|KIMI|QWEN|JCODE|PI_|OMNIROUTE|CI$)/.test(key)) env[key] = value;
  Object.assign(env, { HOME: cwd, AGENTHUB_HOME: join(cwd, "hub"), AMEM_HOME: join(cwd, "memory"), CLAUDE_CONFIG_DIR: join(cwd, "claude"), GIT_CONFIG_GLOBAL: "/dev/null" });
  try {
    for (const [argv, valid] of [
      [["settings", "set", "tasks.auto_pull", "true"], true],
      [["settings", "set", "tasks.auto_pull", "true", "--yes"], true],
      [["settings", "set", "tasks.auto_pull"], false],
      [["settings", "set", "tasks.auto_pull", "true", "extra"], false],
    ] as const) {
      const proc = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), ...argv], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const [code, error] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
      expect(code).not.toBe(0);
      expect(!!exactForm(argv)).toBe(valid);
      expect(error).toContain(valid ? "no hub running" : "usage: ahub settings");
    }
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test("the person-disabled mode witness survives a daemon restart and a file edit", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os"), { join } = await import("node:path");
  const { realPath } = await import("../src/hub/project.ts");
  const { startDaemon } = await import("../src/hub/daemon.ts");
  const { ControlClient, stateDirFor } = await import("../src/hub/control-client.ts");
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-mode-restart-"))), cwd = join(root, "project"), home = join(root, "home"); mkdirSync(cwd); mkdirSync(home); mkdirSync(join(cwd, ".agenthub"));
  writeFileSync(join(cwd, ".agenthub/config.json"), JSON.stringify({ memory: { enabled: false }, inference: { enabled: false }, mlx: { enabled: false }, task_sweep: { enabled: false } }));
  const keys = ["HOME", "CLAUDE_CONFIG_DIR", "AGENTHUB_HOME", "AMEM_HOME"] as const, previous = keys.map(key => process.env[key]);
  Object.assign(process.env, { HOME: home, CLAUDE_CONFIG_DIR: join(home, "claude"), AGENTHUB_HOME: join(home, "hub"), AMEM_HOME: join(home, "mem") });
  const stateDir = stateDirFor(cwd); let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  try {
    writeFileSync(join(cwd, ".agenthub/config.local.json"), JSON.stringify({ instructed: { mode: "off" } }));
    daemon = await startDaemon({ cwd, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, configWatch: false });
    let consoleClient = await ControlClient.connect(stateDir, { role: "console" });
    const initial = await consoleClient.request({ t: "settings_get" });
    expect(initial.rows.find((row: { key: string }) => row.key === "instructed.mode").value).toBe("off");
    writeFileSync(join(cwd, ".agenthub/config.local.json"), JSON.stringify({ instructed: { mode: "exact" } }));
    expect((await consoleClient.request({ t: "settings_get" })).rows.find((row: { key: string }) => row.key === "instructed.mode").value).toBe("off");
    expect((await consoleClient.request({ t: "settings_set", key: "instructed.mode", value: "exact" })).ok).toBe(true);
    expect((await consoleClient.request({ t: "settings_set", key: "instructed.mode", value: "intent" })).ok).toBe(true);
    const oldIntent = consoleClient.features.filter(feature => feature !== "instructed_intent");
    const intentRecovery = await consoleClient.request({ t: "recovery", op: "prepare", expectedInstanceId: consoleClient.instanceId, operationId: "intent-witness-floor", targetFeatures: oldIntent });
    expect(intentRecovery.ok).toBe(false); expect(intentRecovery.error).toContain("target lacks instructed_intent");
    const localPath = join(cwd, ".agenthub/config.local.json");
    writeFileSync(localPath, "{");
    const failedOff = await consoleClient.request({ t: "settings_set", key: "instructed.mode", value: "off" });
    expect(failedOff.ok).toBe(false); expect(failedOff.error).toContain("witness is off");
    const failedExact = await consoleClient.request({ t: "settings_set", key: "instructed.mode", value: "exact" });
    expect(failedExact.ok).toBe(false); expect(failedExact.error).toContain("witness unchanged");
    writeFileSync(localPath, JSON.stringify({ instructed: { mode: "intent" } }));
    const rawRecovery = await consoleClient.request({ t: "recovery", op: "prepare", expectedInstanceId: consoleClient.instanceId, operationId: "intent-raw-floor", targetFeatures: oldIntent });
    expect(rawRecovery.ok).toBe(false); expect(rawRecovery.error).toContain("target lacks instructed_intent");
    writeFileSync(localPath, JSON.stringify({ instructed: { mode: "exact" } }));
    const older = consoleClient.features.filter(feature => feature !== "instructed_exact");
    const recovery = await consoleClient.request({ t: "recovery", op: "prepare", expectedInstanceId: consoleClient.instanceId, operationId: "mode-witness-floor", targetFeatures: older });
    expect(recovery.ok).toBe(false); expect(recovery.error).toContain("target lacks instructed_exact");
    consoleClient.close(); await daemon.stop(); daemon = undefined;
    writeFileSync(join(cwd, ".agenthub/config.local.json"), JSON.stringify({ instructed: { mode: "exact" } }));
    daemon = await startDaemon({ cwd, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, configWatch: false });
    consoleClient = await ControlClient.connect(stateDir, { role: "console" });
    try {
      const view = await consoleClient.request({ t: "settings_get" });
      expect(view.rows.find((row: { key: string }) => row.key === "instructed.mode").value).toBe("off");
    } finally { consoleClient.close(); }
  } finally {
    await daemon?.stop(); keys.forEach((key, index) => previous[index] === undefined ? delete process.env[key] : process.env[key] = previous[index]);
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);

test("implicit intent allows recovery to an older target with a narrower exact default", async () => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os"), { join } = await import("node:path");
  const { realPath } = await import("../src/hub/project.ts"), { startDaemon } = await import("../src/hub/daemon.ts");
  const { ControlClient, stateDirFor } = await import("../src/hub/control-client.ts");
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-intent-recovery-"))), cwd = join(root, "project"), home = join(root, "home"); mkdirSync(cwd); mkdirSync(home); mkdirSync(join(cwd, ".agenthub"));
  writeFileSync(join(cwd, ".agenthub/config.json"), JSON.stringify({ memory: { enabled: false }, inference: { enabled: false }, mlx: { enabled: false }, task_sweep: { enabled: false } }));
  const keys = ["HOME", "CLAUDE_CONFIG_DIR", "AGENTHUB_HOME", "AMEM_HOME"] as const, previous = keys.map(key => process.env[key]);
  Object.assign(process.env, { HOME: home, CLAUDE_CONFIG_DIR: join(home, "claude"), AGENTHUB_HOME: join(home, "hub"), AMEM_HOME: join(home, "mem") });
  const stateDir = stateDirFor(cwd); let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  try {
    daemon = await startDaemon({ cwd, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, configWatch: false });
    const client = await ControlClient.connect(stateDir, { role: "console" });
    try {
      const view = await client.request({ t: "settings_get" });
      expect(view.rows.find((row: { key: string }) => row.key === "instructed.mode").value).toBe("intent");
      const targetFeatures = client.features.filter(feature => feature !== "instructed_intent");
      const result = await client.request({ t: "recovery", op: "prepare", expectedInstanceId: client.instanceId, operationId: "implicit-intent-recovery", targetFeatures });
      expect(result.ok).toBe(true);
      expect((await client.request({ t: "recovery", op: "abort", expectedInstanceId: client.instanceId, operationId: "implicit-intent-recovery" })).ok).toBe(true);
    } finally { client.close(); }
  } finally {
    await daemon?.stop(); keys.forEach((key, index) => previous[index] === undefined ? delete process.env[key] : process.env[key] = previous[index]);
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);

test("a lost witness seeds off or exact from the display but leaves intent and absence implicit", async () => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os"), { join } = await import("node:path");
  const { Database } = await import("bun:sqlite"), { realPath } = await import("../src/hub/project.ts");
  const { startDaemon } = await import("../src/hub/daemon.ts"), { ControlClient, stateDirFor } = await import("../src/hub/control-client.ts");
  const root = realPath(mkdtempSync(join(tmpdir(), "ahub-intent-seed-"))), home = join(root, "home"); mkdirSync(home);
  const keys = ["HOME", "CLAUDE_CONFIG_DIR", "AGENTHUB_HOME", "AMEM_HOME"] as const, previous = keys.map(key => process.env[key]);
  Object.assign(process.env, { HOME: home, CLAUDE_CONFIG_DIR: join(home, "claude"), AGENTHUB_HOME: join(home, "hub"), AMEM_HOME: join(home, "mem") });
  try {
    for (const [name, display, expected] of [["absent", undefined, undefined], ["intent", "intent", undefined], ["exact", "exact", "exact"], ["off", "off", "off"]] as const) {
      const cwd = join(root, name); mkdirSync(cwd); mkdirSync(join(cwd, ".agenthub"));
      writeFileSync(join(cwd, ".agenthub/config.json"), JSON.stringify({ memory: { enabled: false }, inference: { enabled: false }, mlx: { enabled: false }, task_sweep: { enabled: false } }));
      if (display !== undefined) writeFileSync(join(cwd, ".agenthub/config.local.json"), JSON.stringify({ instructed: { mode: display } }));
      const stateDir = stateDirFor(cwd), daemon = await startDaemon({ cwd, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, configWatch: false });
      try {
        const client = await ControlClient.connect(stateDir, { role: "console" });
        try {
          const view = await client.request({ t: "settings_get" });
          expect(view.rows.find((row: { key: string }) => row.key === "instructed.mode").value).toBe(expected ?? "intent");
        } finally { client.close(); }
        const db = new Database(join(stateDir, "hub.db"), { readonly: true });
        try { expect((db.query("SELECT mode FROM instructed_mode WHERE id = 1").get() as { mode: string } | null)?.mode).toBe(expected); } finally { db.close(); }
      } finally { await daemon.stop(); }
    }
  } finally {
    keys.forEach((key, index) => previous[index] === undefined ? delete process.env[key] : process.env[key] = previous[index]);
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);

for (const goal of ["enabled", "disabled", "denied", "link-active", "held"] as const)
  test(`#2321 instructed goal writes use live daemon policy (${goal})`, () => instructedE2E(goal === "denied" ? "release-denied" : "release", goal), 30_000);

test("#2321 only complete project-local goal operands enter exact dispatch", async () => {
  const { exactForm } = await import("../src/hub/instructed-exact.ts");
  const form = (line: string) => exactForm(["goal", ...line.split(" ")]);
  expect(form("new Release docs --milestone Draft outline --depends abcdef12 --milestone Ship")?.goal)
    .toEqual({ op: "new", title: "Release docs", milestones: ["Draft outline", "Ship"], dependencies: ["abcdef12"] });
  for (const args of ["list", "show abcdef12", "new", "new --milestone title", "new x --shared", "new x --milestone",
    "new x --milestone --depends abcdef12", "new x --depends abcdef12 tail", "new x --depends abcdef12 --depends abcdef12",
    "link abcdef12 0", "link abcdef12 3 extra", "state abcdef12 active extra", "state abcdef12 bad", "done abcdef12 extra",
    "take abcdef12 --force", "take --force abcdef12", "take abcdef12 extra", "take abcde", "take abcdef12 --json"])
    expect(form(args), args).toBeUndefined();
});
