import { afterEach, expect, test } from "bun:test";
import { renderStatus, statusAttention } from "../src/cli/output.ts";
import { mkdirSync, appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { continuationStop, resumeCriteria, type ResumeSnapshot } from "../src/hub/checkpoint-resume.ts";
import { PiContinuationRecovery } from "../src/hub/pi-continuation-recovery.ts";
import { newEnvelope, type Envelope } from "../src/hub/envelope.ts";
import type { Task } from "../src/hub/board-types.ts";
import type { CriteriaReceipt } from "../src/hub/criteria-receipt.ts";

const head = "a".repeat(40);
const receipt: CriteriaReceipt = { id: "checks", head, criteria: ["A", "B", "C", "D"].map(id =>
  ({ id, result: "verified", required: true, refs: ["sha256:" + "1".repeat(64)] })) };
const before: ResumeSnapshot = { task: 1, created: 2, goalRevision: 3, ownerGeneration: 4, sessionGeneration: "old",
  head, attempt: 1, remaining: 3, dependencies: [1, 2, 3].map(id => ({ id, state: "approved", head })) };
const declarations = new Map([["A", [1]], ["B", [1]], ["C", [1, 2]], ["D", [3]]]);

test("steering revalidates only criteria with declared unchanged inputs on this head", () => {
  const steer = (...ids: number[]) => ({ ...before, goalRevision: 5, attempt: 2, remaining: 2,
    dependencies: before.dependencies.map(dep => ids.includes(dep.id) ? { ...dep, head: "b".repeat(40) } : dep) });
  const retained = (now: ResumeSnapshot) => resumeCriteria(before, now, receipt, declarations).filter(c => c.retained).map(c => c.id);
  expect(retained(steer(1))).toEqual(["D"]);
  expect(retained(steer(3))).toEqual(["A", "B", "C"]);
  expect(retained(steer(1, 3))).toEqual([]);
  expect(retained({ ...before, dependencies: before.dependencies.slice(1) })).toEqual(["D"]);
  for (const patch of [{ ownerGeneration: 7 }, { sessionGeneration: "replacement" }, { task: 2 }, { created: 9 }, { head: null }, { goalRevision: null }])
    expect(retained({ ...before, ...patch })).toEqual([]);
  expect(resumeCriteria(before, before, receipt).map(c => c.reason)).toEqual(Array(4).fill("undeclared"));
  expect(resumeCriteria(before, before, { ...receipt, head: "c".repeat(40) }, declarations).every(c => c.reason === "stale")).toBe(true);
  const unknown = { ...before, dependencies: before.dependencies.map(dep => ({ ...dep, head: null })) };
  expect(resumeCriteria(unknown, unknown, receipt, declarations).some(c => c.retained)).toBe(false);
});

test("cancel, person hold, exhaustion and unchanged failure stop further attempts", () => {
  const state = { cancelled: false, held: false, remaining: 1, previousFailure: "old", failure: "new" };
  expect(continuationStop(state)).toBeUndefined();
  expect(continuationStop({ ...state, cancelled: true })).toBe("cancelled");
  expect(continuationStop({ ...state, held: true })).toBe("held");
  expect(continuationStop({ ...state, remaining: 0 })).toBe("exhausted");
  expect(continuationStop({ ...state, failure: "old" })).toBe("repeated");
});

const roots: string[] = [];
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "pi-resume-"));
  roots.push(dir);
  const task: Task = { id: 1, title: "Pi recovery", detail: "", class: "implement", created: 2, updated: 2,
    owner: "pi", reviewer: null, state: "in_progress", signals: [], rejections: 0, history: [],
    refs: { commit: head }, sdlc: { stage: "build", criteria: receipt } };
  const sent: Envelope[] = [];
  const ports = { get: () => task, acceptance: () => 4, private: () => false, session: () => "session",
    delivery: (): string | undefined => undefined, publish: (env: Envelope) => { sent.push(env); return ["pi"]; } };
  const open = () => new PiContinuationRecovery(dir, ports);
  const publish = (store: PiContinuationRecovery, limit = 1) => store.publish(task, 4, "session", limit, newEnvelope("hub", "fixture", { refs: { task: "1" } }));
  return { dir, file: join(dir, "pi-continuations.json"), task, ports, sent, open, publish };
}

for (const stop of ["intent", "effect", "receipt"]) test("Pi crash after " + stop + " never blindly replays an operation", () => {
  const { dir, file, open, task, publish, sent, ports } = fixture();
  const effect = join(dir, "fake-effects");
  const child = Bun.spawnSync([process.execPath, "-e", `
    import { appendFileSync } from "node:fs";
    import { PiContinuationRecovery } from "./src/hub/pi-continuation-recovery.ts";
    import { newEnvelope } from "./src/hub/envelope.ts";
    const t = ${JSON.stringify(task)};
    const store = new PiContinuationRecovery(${JSON.stringify(dir)}, {
      get: () => t, acceptance: () => 4, private: () => false, session: () => "session", delivery: () => undefined,
      publish: () => {
        if ("${stop}" === "intent") process.exit(42);
        appendFileSync(${JSON.stringify(effect)}, "x");
        if ("${stop}" === "effect") process.exit(42);
        return ["pi"];
      }
    });
    if (store.publish(t, 4, "session", 1, newEnvelope("hub", "private prompt"))) process.exit(42);
  `]);
  expect(child.exitCode, child.stderr.toString()).toBe(42);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(readFileSync(file, "utf8")).not.toContain("private prompt");
  const recovered = open();
  expect(publish(recovered)).toBe(false);
  expect(sent).toHaveLength(0);
  expect(existsSync(effect) ? readFileSync(effect, "utf8").length : 0).toBe(stop === "intent" ? 0 : 1);
  if (stop === "effect") {
    appendFileSync(effect, "x"); // Unguarded control repeats the same provider effect.
    expect(readFileSync(effect, "utf8")).toBe("xx");
  }
  if (stop !== "receipt") {
    expect(recovered.status().held).toEqual([{ task: 1, used: 1 }]);
    recovered.offer("pi");
    const id = sent[0]!.body.split(" ").at(-1)!;
    ports.delivery = () => "needs_review";
    expect(recovered.acknowledge("pi", id)).toBe(false);
    expect(open().status().held).toHaveLength(1);
    ports.delivery = () => undefined;
    expect(recovered.acknowledge("pi", id)).toBe(true);
    expect(recovered.acknowledge("pi", id)).toBe(false);
  }
  expect(open().status().held).toEqual([]);
  expect(open().used(task, 4)).toBe(1);
});

test("rejected publication releases the slot, an uncertain one holds across acceptance and approval until cancellation", () => {
  const { ports, open, publish, task } = fixture();
  const store = open();
  ports.publish = () => [];
  expect(publish(store)).toBe(false);
  expect(store.used(task, 4)).toBe(0);
  ports.publish = () => { throw new Error("lost"); };
  expect(publish(store)).toBe(false);
  expect(store.status().held).toHaveLength(1);
  task.state = "approved";
  store.changed(task);
  expect(open().status().held).toEqual([]);
  task.state = "in_progress";
  expect(open().status().held).toHaveLength(1);
  ports.acceptance = () => 5;
  expect(store.publish(task, 5, "session", 2, newEnvelope("hub", "again"))).toBe(false);
  task.state = "cancelled";
  store.changed(task);
  expect(open().status().held).toEqual([]);
});

test("a repeated ceiling spends no more slots without new information and old successes cannot reset later work", () => {
  const { open, publish, task, sent } = fixture();
  const store = open();
  expect(publish(store, 3)).toBe(true);
  expect(sent[0]!.body).toContain("Check again: A, B, C, D");
  const { success } = store.turn("pi", sent);
  expect(publish(store, 3)).toBe(false);
  task.refs.commit = "b".repeat(40);
  expect(publish(store, 3)).toBe(true);
  success();
  expect(open().used(task, 4)).toBe(2);
  store.turn("pi", sent).success();
  expect(open().used(task, 4)).toBe(0);
});

test("Pi recovery binds a turn launched inside publish to the same durable operation", () => {
  const { open, ports, publish, task } = fixture();
  const store = open();
  let success!: () => void;
  ports.publish = env => {
    success = store.turn("pi", [env]).success;
    return ["pi"];
  };
  expect(publish(store)).toBe(true);
  expect(open().used(task, 4)).toBe(1);
  success();
  expect(open().used(task, 4)).toBe(0);
});

test("reservation replaces previous acceptances and restores them after known non-delivery", () => {
  const { open, ports, publish, task, file } = fixture();
  const store = open(), send = ports.publish;
  expect(publish(store)).toBe(true);
  const original = JSON.parse(readFileSync(file, "utf8"));
  ports.acceptance = () => 5;
  const next = () => store.publish(task, 5, "session", 1, newEnvelope("hub", "next", { refs: { task: "1" } }));
  let reserved: unknown;
  ports.publish = () => { reserved = JSON.parse(readFileSync(file, "utf8")); return []; };
  expect(next()).toBe(false);
  expect(reserved).toMatchObject([{ ownerGeneration: 5, state: "reserved", attempt: 1 }]);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(original);
  expect(open().used(task, 4)).toBe(1);
  ports.delivery = () => "needs_review";
  expect(next()).toBe(false);
  ports.delivery = () => undefined;
  ports.publish = send;
  expect(next()).toBe(true);
  expect(open().used(task, 4)).toBe(0);
  expect(open().used(task, 5)).toBe(1);
});

test("escalation clears its original published rows across acceptances but preserves later operations", () => {
  const { file, open, publish, task, ports } = fixture();
  expect(publish(open())).toBe(true);
  const [a] = JSON.parse(readFileSync(file, "utf8"));
  const b = { ...a, ownerGeneration: 5, operation: newEnvelope("hub", "other").id };
  writeFileSync(file, JSON.stringify([a, b]));
  const store = open();
  const clear = store.onEscalated(task);
  expect(open().used(task, 4)).toBe(1);
  expect(open().used(task, 5)).toBe(1);
  clear();
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual([]);
  expect(publish(store)).toBe(true);
  const late = store.onEscalated(task);
  ports.acceptance = () => 5;
  expect(store.publish(task, 5, "session", 1, newEnvelope("hub", "replacement"))).toBe(true);
  late();
  expect(open().used(task, 5)).toBe(1);
});

test("Pi recovery keeps identity and privacy checks without pinning the launch acceptance", () => {
  const { open, ports, publish, task, sent } = fixture();
  const store = open();
  expect(publish(store)).toBe(true);
  const turn = store.turn("pi", sent);
  ports.acceptance = () => 5;
  expect(turn.matchesFailure(task, "session", false)).toBe(true);
  expect(turn.matchesFailure({ ...task, owner: "other" }, "session", false)).toBe(false);
  expect(turn.matchesFailure({ ...task, created: 3 }, "session", false)).toBe(false);
  expect(store.turn("pi", []).matchesFailure(task, "session", false)).toBe(false);
  ports.private = () => true;
  expect(turn.matchesFailure(task, "session", false)).toBe(false);
  turn.success();
  expect(store.used(task, 4)).toBe(1);
  ports.private = () => false;
  ports.session = () => "replacement";
  expect(turn.matchesFailure(task, "replacement", false)).toBe(false);
  expect(turn.matchesFailure(task, undefined, false)).toBe(false);
  expect(turn.matchesFailure(task, undefined, true)).toBe(true);
  expect(turn.matchesFailure(task, "replacement", true)).toBe(false);
  turn.success();
  expect(open().used(task, 4)).toBe(1);
});

test("Pi recovery keeps a slot acknowledged during a mixed inspection and task turn", () => {
  const { open, ports, publish, task, sent } = fixture();
  const store = open(), send = ports.publish;
  ports.publish = () => { throw new Error("uncertain"); };
  expect(publish(store)).toBe(false);
  ports.publish = send;
  store.offer("pi");
  const ordinary = newEnvelope("hub", "task", { refs: { task: "1" } });
  const turn = store.turn("pi", [ordinary, ...sent]);
  expect(store.acknowledge("pi", sent[0]!.body.split(" ").at(-1)!)).toBe(true);
  turn.success();
  expect(open().used(task, 4)).toBe(1);
  store.turn("pi", [ordinary]).success();
  expect(open().used(task, 4)).toBe(0);
});

test("unreadable or malformed Pi state holds work without overwriting evidence", () => {
  const { file, publish, open } = fixture();
  for (const bad of ["{", "null", "[{}]"]) {
    writeFileSync(file, bad);
    const store = open();
    expect(store.status().unavailable).toBe(true);
    expect(publish(store)).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(bad);
  }
});

for (const failure of ["unreadable", "malformed", "failed write"] as const) test("Pi continuation status explains " + failure + " recovery", () => {
  const { file, open, publish } = fixture();
  if (failure === "malformed") writeFileSync(file, "[{}]");
  if (failure === "unreadable") mkdirSync(file);
  const store = open();
  if (failure === "failed write") mkdirSync(file);
  expect(publish(store)).toBe(false);
  const data = { peers: {}, piContinuations: store.status() };
  expect(data.piContinuations).toMatchObject({ unavailable: true, failure });
  const detail = renderStatus(data, 220).flat().map(cell => cell.text).join("");
  const warning = statusAttention(data).map(item => item.text).join(" ");
  for (const text of [detail, warning]) {
    expect(text).toContain(failure);
    expect(text).toContain("pi-continuations.json");
    expect(text).toContain("hub state directory");
    expect(text).toMatch(/inspect earlier effects.*repair.*restart the daemon/i);
  }
});
