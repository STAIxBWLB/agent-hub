import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Board } from "../src/hub/board.ts";
import { DAEMON_FEATURES } from "../src/hub/control-client.ts";
import { parseExecutionLinkRecord } from "../src/hub/execution-links.ts";
import { roadmapDaemonRig } from "./helpers/roadmap-daemon-rig.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const project = "synthetic-project", turn = "codex#abc.1";
const reference = { v: 1, tool: "ares", projectKey: "foreign-project", kind: "attempt", id: "attempt-1" } as const;

// Load the published reader and its actual recovery capabilities from the gate's frozen install.
const published = (file: string) => pathToFileURL(join(import.meta.dir, "fixtures/release-n-1/node_modules/@staix/agent-hub/src/hub", file)).href;
const previousFeatures = async (): Promise<readonly string[]> => (await import(published("control-client.ts"))).DAEMON_FEATURES;

test("#1732 an N-1 board upgrades without rewriting declarations or changing their digest", async () => {
  const { Board: Previous } = await import(published("board.ts")) as { Board: typeof Board };
  const dir = mkdtempSync(join(tmpdir(), "ahub-link-upgrade-")), file = join(dir, "hub.db");
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const old = new Previous(file);
  const task = old.propose("user", { title: "Synthetic link", class: "implement" });
  const input = { taskId: task.id, taskCreated: task.created, flowRevision: task.history.length, reference };
  const declared = old.recordExecutionReference(project, input, { by: "user", at: 1 }).record;
  const original = old.executionReferencesIntegrity();
  old.close();
  const board = new Board(file);
  cleanup.push(() => board.close());
  expect(board.executionReferencesIntegrity()).toEqual(original);
  expect(board.executionReferences(project, task.id, task.created)).toEqual([declared]);
  expect(board.hasExecutionReferenceTurns()).toBe(false);

  const updated = board.update(task.id, "user", "accepted", { state: "in_progress", owner: "codex" });
  const fence = { by: "codex", at: 2, turn }, replay = { ...input, flowRevision: updated.history.length };
  expect(board.recordExecutionReference(project, replay, fence)).toEqual({ record: declared, already: true });
  const observed = board.recordExecutionReference(project, { ...replay, reference: { ...reference, id: "attempt-2" } }, fence).record;
  expect(observed).toMatchObject({ strength: "host-observed", turn });
  expect(() => parseExecutionLinkRecord({ ...observed, turn: undefined })).toThrow();
  expect(() => parseExecutionLinkRecord({ ...declared, turn })).toThrow();
  const saved = board.executionReferencesIntegrity();
  // Reproduce the actual mismatch behind the downgrade guard until the published reader supports turns.
  const previousReader = new Previous(file);
  try {
    const legacy = previousReader.executionReferencesIntegrity();
    expect(legacy.count).toBe(saved.count);
    expect(legacy.digest === saved.digest).toBe((await previousFeatures()).includes("execution_lineage_turn"));
  } finally { previousReader.close(); }
  const reopened = new Board(file);
  cleanup.push(() => reopened.close());
  expect(reopened.executionReferences(project, task.id, task.created)).toContainEqual(observed);
  expect(reopened.executionReferencesIntegrity()).toEqual(saved);
  const db = new Database(file);
  cleanup.push(() => db.close());
  const change = db.query("UPDATE execution_reference_links SET turn=? WHERE id=?");
  change.run("codex#abc.2", observed.id);
  expect(reopened.executionReferencesIntegrity().digest).not.toBe(saved.digest);
  for (const invalid of ["", "other#abc.1", "codex#" + "x".repeat(1024) + ".1"]) {
    change.run(invalid, observed.id);
    expect(() => reopened.executionReferencesIntegrity()).toThrow();
  }
});

test("#1732 only retained turns require a newer recovery target than execution_lineage", async () => {
  const previous = await previousFeatures();
  expect(previous).toContain("execution_lineage");
  // Preserve the old capability set as a negative control once N-1 itself gains support.
  const legacy = previous.filter(feature => feature !== "execution_lineage_turn");
  const f = await roadmapDaemonRig(cleanup)({ prefix: "ahub-link-recovery-", projectId: "link-recovery", opTimeoutMs: 3000, columns: "80", cliTimeoutMs: 8000 });
  const request = (targetFeatures: readonly string[], op = "inspect") => f.person.request({
    t: "recovery", op, expectedInstanceId: f.person.instanceId, targetFeatures, ...(op === "inspect" ? {} : { operationId: "link-test" }),
  });
  expect(f.person.features).toContain("execution_lineage_turn");
  const task = f.board.propose("user", { title: "Recovery fixture", class: "implement" });
  const current = f.board.update(task.id, "user", "accepted", { owner: "codex", state: "in_progress" });
  const input = { taskId: task.id, taskCreated: task.created, flowRevision: current.history.length, reference };
  f.board.recordExecutionReference(project, input, { by: "codex", at: 1 });
  const compatible = await request(previous);
  expect<boolean>(compatible.ok, compatible.error).toBe(true);
  expect(compatible.recovery.integrity.current.executionReferences).toEqual(f.board.executionReferencesIntegrity());
  f.board.recordExecutionReference(project, { ...input, reference: { ...reference, id: "attempt-2" } }, { by: "codex", at: 2, turn });
  const saved = f.board.executionReferencesIntegrity();
  for (const op of ["inspect", "prepare", "commit"]) {
    const refused = await request(legacy, op);
    expect(refused.ok).toBe(false);
    expect(refused.error).toContain("target lacks execution_lineage_turn");
    expect(refused.error).toContain("Choose a target advertising execution_lineage_turn");
    expect(refused.error).not.toContain(turn);
  }
  const supported = await request(DAEMON_FEATURES);
  expect<boolean>(supported.ok, supported.error).toBe(true);
  expect(supported.recovery.integrity.current.executionReferences).toEqual(saved);
}, 20_000);
