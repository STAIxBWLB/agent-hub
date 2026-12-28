import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, linkSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { Tasks, type TasksDeps } from "../src/hub/tasks.ts";
import { projectProfile } from "../src/hub/profiles.ts";
import { Peer } from "./helpers/guidance-probe-tasks.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { authorizationMac, ReceiptChallenges, illFormed, loadScopeKey, receiptBinding, requestSha, scopeDigest, stateSha256 } from "../src/hub/private-receipts.ts";
import { RECEIPT_REQUEST_LIMIT, RECEIPT_TOO_LARGE } from "../src/hub/private-receipts.ts";
import { ControlClient } from "../src/hub/control-client.ts";
import { runReceipt, submitReceipt } from "../src/cli/receipt-command.ts";
import { receiptChallengeMessage, receiptProposeMessage, receiptShowMessage } from "../src/hub/control/receipt-messages.ts";
import type { ControlMessage, DaemonScope } from "../src/hub/control/scope.ts";

const clean: (() => void)[] = [];
afterEach(() => { for (const close of clean.splice(0).reverse()) close(); });
const KEY = "ab".repeat(32), COMMIT = "cd".repeat(32), COMMIT2 = "ef".repeat(32);

async function rig(options: { key?: string | null; label?: string; screen?: boolean; patterns?: string[]; profile?: string | null; customDev?: boolean; during?: (c: Record<string, unknown>, state: { screen: boolean }) => void } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "ahub-receipts-")), board = new Board(join(cwd, "hub.db")), bus = new Bus({ batchMs: 0 });
  clean.push(() => { bus.closeJournal(); board.close(); rmSync(cwd, { recursive: true, force: true }); });
  for (const id of ["claude", "codex"]) { const peer = new Peer(id); bus.add(peer); await peer.start(); }
  const keyPath = join(cwd, "receipt-scope.key");
  if (options.key !== null) { writeFileSync(keyPath, options.key ?? KEY, { mode: 0o600 }); chmodSync(keyPath, 0o600); }
  const state = { screen: options.screen !== false }, c: Record<string, unknown> = { role: "console", closed: false };
  const control = { calls: 0, label: options.label ?? "clear", notices: [] as string[] };
  const deps: TasksDeps = { cwd, project: "receipts", repository: "fixture/receipts", board, bus, roles: { claude: ["planner"], codex: ["implementer"] }, notify: text => { control.notices.push(text); },
    routing: () => { const base = loadRouting(cwd); return { ...base, signals: { ...base.signals, pii_screen: !state.screen ? "off" as const : "local" as const, pii_patterns: options.patterns ?? [] } }; },
    ...(options.customDev ? { profileData: { ...projectProfile("dev") } } : {}),
    piiScreen: async () => { control.calls++; options.during?.(c, state); return { label: control.label, ms: 0 } as never; } };
  const tasks = new Tasks(deps);
  const scope = { opts: { stateDir: cwd }, tasks, board, config: options.profile === null ? {} : { profile: options.profile ?? "dev" }, stopping: false, recoveryActive: () => false, taskOpsInFlight: 0, startupSpecPending: () => false, firstSpecProbe: undefined } as unknown as DaemonScope;
  const sock = { data: c, readyState: WebSocket.OPEN } as never;
  const send = (handler: (s: DaemonScope, m: ControlMessage) => void, msg: Record<string, unknown>, conn: Record<string, unknown> = c): Promise<Record<string, unknown>> =>
    new Promise(resolve => handler(scope, { sock: conn === c ? sock : { data: conn, readyState: WebSocket.OPEN } as never, c: conn as never, msg, reply: resolve }));
  const call = async (op: "receipt-propose" | "receipt-show", request: unknown, opts: { key?: string; conn?: Record<string, unknown>; bytes?: string } = {}) => {
    const conn = opts.conn ?? c, bytes = opts.bytes ?? JSON.stringify(request);
    const issued = await send(receiptChallengeMessage, { op }, conn);
    if (!issued.ok) return issued;
    const mac = authorizationMac(opts.key ?? KEY, op, issued.challenge as string, requestSha(bytes));
    return send(op === "receipt-propose" ? receiptProposeMessage : receiptShowMessage, { request: bytes, challenge: issued.challenge, mac }, conn);
  };
  const propose = (commitment = COMMIT, title = "Synthetic title", detail = "synthetic detail") => call("receipt-propose", { commitment, class: "implement", title, detail });
  return { state, cwd, board, tasks, scope, control, c, call, propose, send, keyPath };
}

test("interop vector: state hash and binding match the issue contract", () => {
  const state = stateSha256("합성 \"점검\" 📋", "first\nsecond  line");
  expect(state).toBe("477c6691cf175a1c0bb0455df16c4076710f8b3a7cbe9e9350dbaddb214b7e61");
  expect(receiptBinding("0".repeat(64), "1".repeat(64), 1800000000000, state, "test")).toBe("de0f8658a56a574f7687efe0e2a33b58f0c26c89bf8c95d54b5b110c6854757c");
});

test("each input changes the binding and lone surrogates are refused", () => {
  const s = stateSha256("t", "d"), base = receiptBinding(KEY, COMMIT, 1, s, "implement");
  for (const other of [receiptBinding(KEY, COMMIT, 1, s, "test"), receiptBinding(KEY, COMMIT, 2, s, "implement"), receiptBinding(KEY, COMMIT2, 1, s, "implement"), receiptBinding("1".repeat(64), COMMIT, 1, s, "implement"), receiptBinding(KEY, COMMIT, 1, stateSha256("t", "e"), "implement")]) expect(other).not.toBe(base);
  expect(illFormed("a\ud800b")).toBe(true); expect(illFormed("\ude00")).toBe(true); expect(illFormed("📋")).toBe(false);
});

test("scope key file checks: absent, wrong mode, symlink, extra link, wrong length and uppercase all read as unavailable", async () => {
  const f = await rig({ key: null });
  expect(loadScopeKey(f.cwd)).toBeUndefined();
  writeFileSync(f.keyPath, KEY, { mode: 0o600 }); expect(loadScopeKey(f.cwd)).toBe(KEY);
  chmodSync(f.keyPath, 0o644); expect(loadScopeKey(f.cwd)).toBeUndefined(); chmodSync(f.keyPath, 0o600);
  linkSync(f.keyPath, join(f.cwd, "second")); expect(loadScopeKey(f.cwd)).toBeUndefined(); rmSync(join(f.cwd, "second"));
  writeFileSync(f.keyPath, KEY + "\n", { mode: 0o600 }); expect(loadScopeKey(f.cwd)).toBeUndefined();
  writeFileSync(f.keyPath, KEY.toUpperCase(), { mode: 0o600 }); expect(loadScopeKey(f.cwd)).toBeUndefined();
  rmSync(f.keyPath); writeFileSync(join(f.cwd, "real"), KEY, { mode: 0o600 }); symlinkSync(join(f.cwd, "real"), f.keyPath); expect(loadScopeKey(f.cwd)).toBeUndefined();
});

test("a clear explicit proposal creates one task and a receipt that the lookup repeats", async () => {
  const f = await rig();
  const made = await f.propose();
  expect(made.ok).toBe(true); expect(made.status).toBe("receipt");
  const receipt = made.receipt as { v: number; commitment: string; createdMs: number; binding: string };
  const task = f.board.get(made.task as number)!;
  expect(receipt.createdMs).toBe(task.created);
  expect(receipt.binding).toBe(receiptBinding(KEY, COMMIT, receipt.createdMs, stateSha256(task.title, task.detail), "implement"));
  expect(f.board.list()).toHaveLength(1);
  const shown = await f.call("receipt-show", { commitment: COMMIT });
  expect(shown).toMatchObject({ ok: true, status: "receipt", receipt });
  expect(await f.call("receipt-show", { commitment: COMMIT2 })).toMatchObject({ ok: true, status: "not_found" });
  expect(JSON.stringify(task)).not.toContain(COMMIT);
  expect(f.control.notices.join("\n")).not.toContain(COMMIT);
  // editing the task later (title, detail, class) leaves the receipt unchanged
  (f.board as unknown as { db: { run: (sql: string, ...args: unknown[]) => void } }).db.run("UPDATE tasks SET title = ?, detail = ?, class = ? WHERE id = ?", "changed title", "changed detail", "review", task.id);
  expect(f.board.get(task.id)!.title).toBe("changed title");
  expect(await f.call("receipt-show", { commitment: COMMIT })).toMatchObject({ ok: true, status: "receipt", receipt });
  expect(f.board.receipts.get(scopeDigest(KEY), COMMIT)?.binding).toBe(receipt.binding);
});

test("a used commitment is refused before any screen call and creates no second task", async () => {
  const f = await rig();
  await f.propose(); const before = f.control.calls;
  const again = await f.propose();
  expect(again.ok).toBe(false); expect(f.control.calls).toBe(before); expect(f.board.list()).toHaveLength(1);
});

test("two concurrent requests with one commitment leave one task and one winner", async () => {
  const f = await rig();
  const body = (title: string) => ({ commitment: COMMIT, class: "implement", title, detail: "d" });
  const [a, b] = await Promise.all([f.call("receipt-propose", body("one"), { conn: { role: "console", closed: false } }), f.call("receipt-propose", body("two"), { conn: { role: "console", closed: false } })]);
  expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1); expect(f.board.list()).toHaveLength(1);
});

test("a screen verdict that is not clear creates the task with a spent row and no receipt", async () => {
  const f = await rig({ label: "pii" });
  const made = await f.propose();
  expect(made).toMatchObject({ ok: true, status: "created_without_receipt" }); expect(f.board.list()).toHaveLength(1);
  expect(await f.call("receipt-show", { commitment: COMMIT })).toMatchObject({ ok: true, status: "spent" });
  const pattern = await rig({ patterns: ["SENTINEL_PATTERN"] });
  expect(await pattern.propose(COMMIT, "SENTINEL_PATTERN here")).toMatchObject({ ok: true, status: "created_without_receipt" });
});

test("screen off, absent key and non-dev profile refuse with nothing written", async () => {
  const off = await rig({ screen: false });
  expect((await off.propose()).ok).toBe(false); expect(off.board.list()).toHaveLength(0);
  const none = await rig({ key: null });
  expect((await none.send(receiptChallengeMessage, { op: "receipt-propose" })).ok).toBe(false);
  const custom = await rig(); (custom.scope.config as { profile: string }).profile = "research";
  expect((await custom.propose()).ok).toBe(false); expect(custom.board.list()).toHaveLength(0); expect(custom.control.calls).toBe(0);
});

test("tools, peers, instructed callers, wrong mac, reused and changed requests are refused with nothing written", async () => {
  const f = await rig();
  for (const conn of [{ role: "tools", closed: false }, { role: "peer", closed: false }, { role: "console", instructed: {}, closed: false }]) {
    const issued = await f.send(receiptChallengeMessage, { op: "receipt-propose" }, conn);
    expect(issued.ok).toBe(false);
    const direct = await f.send(receiptProposeMessage, { request: JSON.stringify({ commitment: COMMIT, class: "implement", title: "t", detail: "d" }), challenge: "x", mac: "0".repeat(64) }, conn);
    expect(direct.ok).toBe(false);
  }
  const request = { commitment: COMMIT, class: "implement", title: "t", detail: "d" }, bytes = JSON.stringify(request);
  const issued = await f.send(receiptChallengeMessage, { op: "receipt-propose" });
  const mac = authorizationMac(KEY, "receipt-propose", issued.challenge as string, requestSha(bytes));
  // a changed body after the challenge
  expect((await f.send(receiptProposeMessage, { request: bytes.replace('"t"', '"u"'), challenge: issued.challenge, mac })).ok).toBe(false);
  // the same challenge is spent even by a failed use
  expect((await f.send(receiptProposeMessage, { request: bytes, challenge: issued.challenge, mac })).ok).toBe(false);
  // wrong key
  expect((await f.call("receipt-propose", request, { key: "11".repeat(32) })).ok).toBe(false);
  // wrong operation
  const other = await f.send(receiptChallengeMessage, { op: "receipt-show" });
  expect((await f.send(receiptProposeMessage, { request: bytes, challenge: other.challenge, mac: authorizationMac(KEY, "receipt-show", other.challenge as string, requestSha(bytes)) })).ok).toBe(false);
  expect(f.board.list()).toHaveLength(0);
  expect((await f.call("receipt-propose", { ...request, owner: "codex" })).ok).toBe(false);
  expect((await f.call("receipt-propose", { ...request, class: "nope" })).ok).toBe(false);
  expect((await f.call("receipt-propose", { ...request, title: "a\ud800" }, { bytes: '{"commitment":"' + COMMIT + '","class":"implement","title":"a\\ud800","detail":"d"}' })).ok).toBe(false);
  expect(f.board.list()).toHaveLength(0);
});

test("an expired challenge is refused", () => {
  let now = 0; const challenges = new ReceiptChallenges(() => now), conn = {};
  const challenge = challenges.issue(conn, "receipt-show"), mac = authorizationMac(KEY, "receipt-show", challenge, requestSha("{}"));
  now = 61_000;
  expect(challenges.verify(conn, "receipt-show", KEY, "{}", challenge, mac)).toBe(false);
});

test("a hook failure rolls the task back and a fault after the commit asks for a lookup that finds the row", async () => {
  const f = await rig();
  const real = f.board.receipts.insert.bind(f.board.receipts);
  f.board.receipts.insert = () => { throw new Error("injected"); };
  expect((await f.propose()).ok).toBe(false); expect(f.board.list()).toHaveLength(0); expect(f.control.notices).toEqual([]);
  f.board.receipts.insert = real;
  const link = (f.tasks as unknown as { linkOnWrite: (t: unknown) => unknown });
  const original = link.linkOnWrite.bind(f.tasks);
  link.linkOnWrite = () => { throw new Error("injected after commit"); };
  const lost = await f.propose();
  expect(lost.ok).toBe(false); expect(String(lost.error)).toContain("receipt-show");
  link.linkOnWrite = original;
  expect(f.board.list()).toHaveLength(1);
  expect(await f.call("receipt-show", { commitment: COMMIT })).toMatchObject({ ok: true, status: "receipt" });
});

test("a replaced key is a new scope and the lookup says so", async () => {
  const f = await rig();
  await f.propose();
  const next = "12".repeat(32); writeFileSync(f.keyPath, next, { mode: 0o600 });
  const shown = await f.call("receipt-show", { commitment: COMMIT }, { key: next });
  expect(shown).toMatchObject({ ok: true, status: "not_found" }); expect(String(shown.note)).toContain("another scope");
  rmSync(f.keyPath);
  expect((await f.call("receipt-show", { commitment: COMMIT })).ok).toBe(false);
});

test("a project with no profile set (the default development profile) gets a receipt, while another profile is refused with its remedy", async () => {
  const unset = await rig({ profile: null });
  expect(await unset.propose()).toMatchObject({ ok: true, status: "receipt" });
  const explicit = await rig({ profile: "dev" });
  expect(await explicit.propose()).toMatchObject({ ok: true, status: "receipt" });
  const other = await rig({ profile: "research" });
  const refused = await other.propose();
  expect(refused).toMatchObject({ ok: false, definite: true }); expect(String(refused.error)).toContain("ahub task propose"); expect(other.board.list()).toHaveLength(0);
});

test("each invalid input names its own cause and remedy and echoes no value", async () => {
  const f = await rig(), SENTINEL = "SENTINEL_VALUE";
  const asked = async (change: Record<string, unknown>, bytes?: string) => String((await f.call("receipt-propose", { commitment: COMMIT, class: "implement", title: "t " + SENTINEL, detail: "d", ...change }, bytes ? { bytes } : {})).error);
  const texts = [
    await asked({ detail: "x".repeat(8001) }), await asked({ title: "   " }), await asked({ class: "nope" }), await asked({ title: 5 }),
    await asked({}, '{"commitment":"' + COMMIT + '","class":"implement","title":"a\\ud800","detail":"d"}'), await asked({}, '{"commitment":"' + COMMIT + '"}'),
  ];
  expect(new Set(texts).size).toBe(texts.length);
  expect(texts[0]).toContain("8000"); expect(texts[1]).toContain("empty"); expect(texts[2]).toContain("implement"); expect(texts[4]).toContain("Unicode"); expect(texts[5]).toContain("exactly");
  for (const text of texts) { expect(text).not.toContain(SENTINEL); expect(text).not.toContain(KEY); }
  expect(f.board.list()).toHaveLength(0);
  const off = await rig({ screen: false }); expect(String((await off.propose()).error)).toContain("pii_screen");
  const noKey = await rig({ key: null }); expect(String((await noKey.send(receiptChallengeMessage, { op: "receipt-propose" })).error)).toContain("0600");
  (f.scope as { stopping: boolean }).stopping = true;
  expect(String((await f.propose()).error)).toContain("ahub status");
});

const refusal = (text: string): never => { throw new Error(text); };
const hubWith = (answer: Record<string, unknown>) => ({ features: ["private_receipts"], request: async (msg: { t: string }) => msg.t === "receipt_challenge" ? { ok: true, challenge: "ab".repeat(32) } : answer }) as never;

test("the CLI tells a lost reply from a definite refusal and never suggests resubmitting before the lookup", async () => {
  const bytes = JSON.stringify({ commitment: COMMIT, class: "implement", title: "t", detail: "d" });
  for (const lost of ["no answer from the hub within 30 s", "hub connection closed", "hub request could not be sent"]) {
    const error = await submitReceipt("receipt-propose", bytes, KEY, hubWith({ ok: false, error: lost }), refusal).then(() => "", e => (e as Error).message);
    expect(error).toContain("unknown"); expect(error).toContain("receipt-show"); expect(error).toContain("before any resubmission");
  }
  const unsent = await submitReceipt("receipt-propose", bytes, KEY, { features: ["private_receipts"], request: async () => { throw new Error("socket"); } } as never, refusal).then(() => "", e => (e as Error).message);
  expect(unsent).toContain("no proposal was sent");
  const sentThenThrown = await submitReceipt("receipt-propose", bytes, KEY, { features: ["private_receipts"], request: async (msg: { t: string }) => { if (msg.t === "receipt_challenge") return { ok: true, challenge: "ab".repeat(32) }; throw new Error("socket"); } } as never, refusal).then(() => "", e => (e as Error).message);
  expect(sentThenThrown).toContain("receipt-show");
  const definite = await submitReceipt("receipt-propose", bytes, KEY, hubWith({ ok: false, definite: true, error: "title is empty: give a non-empty title" }), refusal).then(() => "", e => (e as Error).message);
  expect(definite).toBe("title is empty: give a non-empty title");
  const noFeature = await submitReceipt("receipt-propose", bytes, KEY, { features: [], request: async () => ({}) } as never, refusal).then(() => "", e => (e as Error).message);
  expect(noFeature).toContain("restart");
});

test("a customized development profile is refused before any model call, with the profile named", async () => {
  const f = await rig({ customDev: true });
  const refused = await f.propose();
  expect(refused).toMatchObject({ ok: false, definite: true }); expect(String(refused.error)).toContain("built-in development profile");
  expect(f.control.calls).toBe(0); expect(f.board.list()).toHaveLength(0);
});

test("a hub with no key proposes exactly like one with a key: same history, notices and model calls", async () => {
  const shape = async (key: string | null) => {
    const f = await rig({ key });
    const task = await f.tasks.propose("user", { title: "Ordinary", detail: "d", class: "implement" });
    const row = f.board.get(task.id)!;
    return { events: row.history.map(h => h.event), state: row.state, notices: f.control.notices.length, calls: f.control.calls, rows: f.board.list().length };
  };
  expect(await shape(null)).toEqual(await shape(KEY));
});

test("the session closing or the screen turning off during the awaited screen refuses and writes nothing", async () => {
  const closed = await rig({ during: c => { c.closed = true; } });
  const a = await closed.propose();
  expect(a.ok).toBe(false); expect(String(a.error)).toContain("session closed");
  expect(closed.board.list()).toHaveLength(0); expect(closed.board.receipts.get(scopeDigest(KEY), COMMIT)).toBeUndefined();
  const off = await rig({ during: (_c, state) => { state.screen = false; } });
  const b = await off.propose();
  expect(b.ok).toBe(false); expect(String(b.error)).toContain("PII screen stopped being active");
  expect(off.board.list()).toHaveLength(0); expect(off.board.receipts.get(scopeDigest(KEY), COMMIT)).toBeUndefined();
});

test("the commitment and the scope key appear in no table but the receipt table, and in no error or notice", async () => {
  const f = await rig({ label: "pii" });
  const texts: string[] = [];
  await f.propose(); texts.push(String((await f.propose()).error));
  texts.push(String((await f.call("receipt-propose", { commitment: COMMIT2, class: "nope", title: "t", detail: "d" })).error), String((await f.call("receipt-show", { commitment: COMMIT2 }, { key: "11".repeat(32) })).error));
  const db = (f.board as unknown as { db: { query: (sql: string) => { all: () => Record<string, unknown>[] } } }).db;
  for (const { name } of db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name <> 'receipt_rows' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]) {
    const dump = JSON.stringify(db.query(`SELECT * FROM "${name}"`).all());
    expect(dump, name).not.toContain(COMMIT); expect(dump, name).not.toContain(KEY);
  }
  for (const text of [...texts, ...f.control.notices]) { expect(text).not.toContain(COMMIT); expect(text).not.toContain(KEY); }
});

test("ordinary creation paths write no receipt row", async () => {
  const f = await rig();
  await f.tasks.propose("user", { title: "Plain", detail: "d", class: "implement" });
  await f.tasks.propose("user", { title: "Backlog", detail: "d", class: "plan", backlog: true });
  await f.tasks.propose("codex", { title: "Claimed without a class", detail: "d", owner: "codex" });
  const count = (f.board as unknown as { db: { query: (sql: string) => { get: () => { n: number } } } }).db.query("SELECT count(*) AS n FROM receipt_rows").get().n;
  expect(count).toBe(0);
});

for (const stage of ["screenedTask", "assignOwner"]) test("a fault in " + stage + " after the commit asks for a lookup, and the row survives reopening the board", async () => {
  const f = await rig();
  (f.tasks as unknown as Record<string, unknown>)[stage] = () => { throw new Error("injected"); };
  const lost = await f.propose();
  expect(lost.ok).toBe(false); expect(String(lost.error)).toContain("receipt-show"); expect(lost.definite).toBeUndefined();
  const reopened = new Board(join(f.cwd, "hub.db"));
  try { expect(reopened.receipts.get(scopeDigest(KEY), COMMIT)).toBeDefined(); expect(reopened.list()).toHaveLength(1); } finally { reopened.close(); }
  expect(await f.call("receipt-show", { commitment: COMMIT })).toMatchObject({ ok: true, status: "receipt" });
});

test("the CLI sends nothing without a terminal confirmation, from an agent, or without redirected input", async () => {
  const sent: unknown[] = [], connect = async () => { sent.push("connect"); return { features: ["private_receipts"], request: async () => ({ ok: false }), close() {} } as never; };
  const input = JSON.stringify({ commitment: COMMIT });
  const dir = mkdtempSync(join(tmpdir(), "ahub-cli-")); writeFileSync(join(dir, "receipt-scope.key"), KEY, { mode: 0o600 }); clean.push(() => rmSync(dir, { recursive: true, force: true }));
  const attempt = (role: string, confirm: boolean, redirected = true) => runReceipt("receipt-show", role, dir, connect, refusal, () => confirm, { read: async () => input, redirected }).then(() => "", e => (e as Error).message);
  expect(await attempt("console", false)).toContain("Not confirmed");
  expect(await attempt("tools", true)).toContain("person's own console command");
  expect(await attempt("console", true, false)).toContain("redirected stdin");
  expect(sent).toEqual([]);
});

test("every refusal and failure the two commands can print names a cause and a next step and echoes no request value", async () => {
  const SENTINEL = "SENTINEL_VALUE", texts: [string, string][] = [];
  const daemon = async (name: string, f: Awaited<ReturnType<typeof rig>>, run: () => Promise<Record<string, unknown>>) => { const reply = await run(); expect(reply.ok, name).toBe(false); texts.push([name, String(reply.error)]); };
  const ask = (f: Awaited<ReturnType<typeof rig>>, change: Record<string, unknown>, bytes?: string) => f.call("receipt-propose", { commitment: COMMIT, class: "implement", title: "t " + SENTINEL, detail: "d " + SENTINEL, ...change }, bytes ? { bytes } : {});
  const f = await rig();
  await daemon("tool caller", f, () => f.send(receiptChallengeMessage, { op: "receipt-propose" }, { role: "tools", closed: false }));
  await daemon("unknown operation", f, () => f.send(receiptChallengeMessage, { op: "other" }));
  await daemon("wrong key", f, () => f.call("receipt-propose", { commitment: COMMIT, class: "implement", title: "t", detail: "d" }, { key: "11".repeat(32) }));
  await daemon("detail limit", f, () => ask(f, { detail: SENTINEL.repeat(1000) }));
  await daemon("empty title", f, () => ask(f, { title: "  " }));
  await daemon("bad class", f, () => ask(f, { class: SENTINEL }));
  await daemon("non-string", f, () => ask(f, { title: 5 }));
  await daemon("unicode", f, () => ask(f, {}, '{"commitment":"' + COMMIT + '","class":"implement","title":"a\\ud800","detail":"d"}'));
  await daemon("malformed", f, () => ask(f, {}, '{"commitment":"' + COMMIT + '"}'));
  await f.propose(COMMIT2); await daemon("reused commitment", f, () => ask(f, { commitment: COMMIT2 }));
  const real = f.board.receipts.get.bind(f.board.receipts);
  f.board.receipts.get = () => { throw new Error(SENTINEL); };
  await daemon("show store failure", f, () => f.call("receipt-show", { commitment: COMMIT }));
  await daemon("propose store failure", f, () => ask(f, {}));
  f.board.receipts.get = real;
  (f.scope as { stopping: boolean }).stopping = true; await daemon("recovery or shutdown", f, () => ask(f, {})); (f.scope as { stopping: boolean }).stopping = false;
  const noKey = await rig({ key: null }); await daemon("no key", noKey, () => noKey.send(receiptChallengeMessage, { op: "receipt-propose" }));
  const screenOff = await rig({ screen: false }); await daemon("screen off", screenOff, () => screenOff.propose());
  const custom = await rig({ customDev: true }); await daemon("custom profile", custom, () => custom.propose());
  const other = await rig({ profile: "research" }); await daemon("other profile", other, () => other.propose());
  const gone = await rig({ during: c => { c.closed = true; } }); await daemon("session closed", gone, () => gone.propose());
  const stopped = await rig({ during: (_c, state) => { state.screen = false; } }); await daemon("screen stopped", stopped, () => stopped.propose());
  const hook = await rig(); hook.board.receipts.insert = () => { throw new Error(SENTINEL); }; await daemon("hook failure", hook, () => hook.propose());
  const lost = await rig(); (lost.tasks as unknown as Record<string, unknown>).screenedTask = () => { throw new Error(SENTINEL); }; await daemon("fault after commit", lost, () => lost.propose());
  // the CLI side
  const bytes = JSON.stringify({ commitment: COMMIT, class: "implement", title: "t " + SENTINEL, detail: "d" });
  const cli = async (name: string, operation: "receipt-propose" | "receipt-show", hub: unknown) => { const text = await submitReceipt(operation, bytes, KEY, hub as never, refusal).then(() => "", e => (e as Error).message); expect(text, name).not.toBe(""); texts.push([name, text]); };
  const challengeThen = (answer: unknown) => ({ features: ["private_receipts"], request: async (msg: { t: string }) => { if (msg.t === "receipt_challenge") return { ok: true, challenge: "ab".repeat(32) }; if (answer instanceof Error) throw answer; return answer; } });
  await cli("no feature", "receipt-propose", { features: [], request: async () => ({}) });
  await cli("challenge timeout", "receipt-propose", { features: ["private_receipts"], request: async () => ({ ok: false, error: "no answer from the hub within 30 s" }) });
  await cli("challenge throws", "receipt-show", { features: ["private_receipts"], request: async () => { throw new Error(SENTINEL); } });
  await cli("propose connection closed", "receipt-propose", challengeThen({ ok: false, error: "hub connection closed" }));
  await cli("propose request throws", "receipt-propose", challengeThen(new Error(SENTINEL)));
  await cli("propose no error text", "receipt-propose", challengeThen({ ok: false }));
  await cli("show connection closed", "receipt-show", challengeThen({ ok: false, error: "hub connection closed" }));
  await cli("show request throws", "receipt-show", challengeThen(new Error(SENTINEL)));
  const dir = mkdtempSync(join(tmpdir(), "ahub-cli-table-")); clean.push(() => rmSync(dir, { recursive: true, force: true }));
  const run = (role: string, state: string, confirm: boolean, redirected: boolean, input = JSON.stringify({ commitment: COMMIT, class: "implement", title: "t", detail: "d" })) =>
    runReceipt("receipt-propose", role, state, async () => { throw new Error("must not connect"); }, refusal, () => confirm, { read: async () => input, redirected }).then(() => "", e => (e as Error).message);
  texts.push(["cli agent", await run("tools", dir, true, true)], ["cli no redirect", await run("console", dir, true, false)], ["cli bad request", await run("console", dir, true, true, "{}")], ["cli no key", await run("console", dir, true, true)]);
  writeFileSync(join(dir, "receipt-scope.key"), KEY, { mode: 0o600 });
  texts.push(["cli declined", await run("console", dir, false, true)]);
  const NEXT = /\b(run|check|ask|use|send|give|choose|create|shorten|remove|set|retry|restart|rerun)\b/i;
  for (const [name, text] of texts) {
    expect(text.length, name).toBeGreaterThan(40);
    expect(text, name).toMatch(NEXT);
    for (const secret of [SENTINEL, COMMIT, COMMIT2, KEY]) expect(text, name).not.toContain(secret);
  }
  expect(new Set(texts.map(row => row[1])).size).toBeGreaterThan(texts.length - 8);
});

type Rig = Awaited<ReturnType<typeof rig>>;
const viaDaemon = (f: Rig, seen: { last?: Record<string, unknown> }) => ({ features: ["private_receipts"], request: async (msg: { t: string }) => {
  const handler = msg.t === "receipt_challenge" ? receiptChallengeMessage : msg.t === "receipt_propose" ? receiptProposeMessage : receiptShowMessage;
  return seen.last = await f.send(handler, msg as never);
} }) as never;
const body = JSON.stringify({ commitment: COMMIT, class: "implement", title: "Real daemon", detail: "d" });

test("the CLI prints every real daemon refusal in full, unchanged, and a lost reply keeps its whole cause", async () => {
  const cases: [string, (f: Rig) => void, Parameters<typeof rig>[0], "receipt-propose" | "receipt-show"][] = [
    ["screen off", () => {}, { screen: false }, "receipt-propose"],
    ["custom profile", () => {}, { customDev: true }, "receipt-propose"],
    ["other profile", () => {}, { profile: "research" }, "receipt-propose"],
    ["no key", () => {}, { key: null }, "receipt-propose"],
    ["no key at lookup", () => {}, { key: null }, "receipt-show"],
    ["screen stops mid-proposal", () => {}, { during: (_c, state) => { state.screen = false; } }, "receipt-propose"],
    ["session closes mid-proposal", () => {}, { during: c => { c.closed = true; } }, "receipt-propose"],
    ["recovery holds mutations", f => { (f.scope as { stopping: boolean }).stopping = true; }, {}, "receipt-propose"],
    ["lookup store failure", f => { f.board.receipts.get = () => { throw new Error("x"); }; }, {}, "receipt-show"],
  ];
  for (const [name, arrange, options, operation] of cases) {
    const f = await rig(options), seen: { last?: Record<string, unknown> } = {};
    arrange(f);
    const message = await submitReceipt(operation, operation === "receipt-show" ? JSON.stringify({ commitment: COMMIT }) : body, KEY, viaDaemon(f, seen), refusal).then(() => "", e => (e as Error).message);
    expect(seen.last?.ok, name).toBe(false);
    expect(message, name).toBe(String(seen.last!.error));
    expect(message.length, name).toBeGreaterThan(40);
  }
  // a transport failure keeps the whole cause up to the cap, then the lookup instruction
  const long = "cause ".repeat(60).trim();
  const lost = await submitReceipt("receipt-show", JSON.stringify({ commitment: COMMIT }), KEY, { features: ["private_receipts"], request: async (msg: { t: string }) => msg.t === "receipt_challenge" ? { ok: true, challenge: "ab".repeat(32) } : { ok: false, error: long } } as never, refusal).then(() => "", e => (e as Error).message);
  expect(lost).toContain(long); expect(lost).toContain("receipt-show again");
});

test("a read-back failure after the commit still answers once, with the lookup and no definite flag", async () => {
  const f = await rig(), real = f.board.receipts.get.bind(f.board.receipts);
  let reads = 0;
  f.board.receipts.get = (scopeId: string, commitment: string) => { if (++reads > 1) throw new Error("injected read"); return real(scopeId, commitment); };
  const answer = await f.propose();
  expect(answer.ok).toBe(false); expect(String(answer.error)).toContain("receipt-show"); expect(answer.definite).toBeUndefined();
  f.board.receipts.get = real;
  expect(f.board.list()).toHaveLength(1);
  expect(await f.call("receipt-show", { commitment: COMMIT })).toMatchObject({ ok: true, status: "receipt" });
});

// #2597 follow-up: the byte limit must admit the 8000 character detail in any script.
test("a detail of 8000 Korean characters is accepted and 8001 gets the daemon's own refusal", async () => {
  const f = await rig();
  const korean = "가".repeat(8000);
  expect(Buffer.byteLength(JSON.stringify({ commitment: COMMIT, class: "implement", title: "t", detail: korean }))).toBeGreaterThan(16 * 1024);
  expect(await f.propose(COMMIT, "t", korean)).toMatchObject({ ok: true, status: "receipt" });
  expect(f.board.list().find(task => task.detail === korean)).toBeDefined();
  const over = await f.propose("12".repeat(32), "t", "가".repeat(8001));
  expect(over).toMatchObject({ ok: false, definite: true }); expect(String(over.error)).toContain("8000"); expect(String(over.error)).not.toContain("가");
});

test("#2645 the receipt handler creates a task with 8000 JSON-escaped characters", async () => {
  const f = await rig();
  const escaped = "\u0001".repeat(8000), title = "\u0001".repeat(300);                  // six bytes a character once escaped
  const body = { commitment: COMMIT2, class: "implement", title, detail: escaped };
  const request = JSON.stringify(body);
  const made = await f.call("receipt-propose", body, { bytes: request });
  expect(made).toMatchObject({ ok: true, status: "receipt" });
  expect(f.board.get(made.task as number)).toMatchObject({ title, detail: escaped });
  expect(Buffer.byteLength(request)).toBeLessThanOrEqual(RECEIPT_REQUEST_LIMIT);
});

test("an oversized request gets its own message, names the limit, echoes nothing and sends nothing", async () => {
  const sent: string[] = [], connect = async () => { sent.push("connect"); return { features: ["private_receipts"], request: async () => ({ ok: false }), close() {} } as never; };
  const dir = mkdtempSync(join(tmpdir(), "ahub-cli-big-")); writeFileSync(join(dir, "receipt-scope.key"), KEY, { mode: 0o600 }); clean.push(() => rmSync(dir, { recursive: true, force: true }));
  const big = JSON.stringify({ commitment: COMMIT, class: "implement", title: "SECRETTITLE", detail: "가".repeat(30000) });
  expect(Buffer.byteLength(big)).toBeGreaterThan(RECEIPT_REQUEST_LIMIT);
  for (const input of [big, null]) {
    const message = await runReceipt("receipt-propose", "console", dir, connect, refusal, () => true, { read: async () => input, redirected: true }).then(() => "", e => (e as Error).message);
    expect(message).toBe(RECEIPT_TOO_LARGE);
    expect(message).toContain(String(RECEIPT_REQUEST_LIMIT)); expect(message).not.toContain("SECRETTITLE"); expect(message).not.toContain("가");
  }
  expect(sent).toEqual([]);
});

test("the byte limit is exact: a request of 65,536 bytes reaches the confirmation and one byte more is refused first, across scripts and astral characters", async () => {
  const sent: string[] = [], connect = async () => { sent.push("connect"); return { features: ["private_receipts"], request: async () => ({ ok: false }), close() {} } as never; };
  const dir = mkdtempSync(join(tmpdir(), "ahub-cli-edge-")); writeFileSync(join(dir, "receipt-scope.key"), KEY, { mode: 0o600 }); clean.push(() => rmSync(dir, { recursive: true, force: true }));
  const asked = (input: string) => runReceipt("receipt-propose", "console", dir, connect, refusal, () => false, { read: async () => input, redirected: true }).then(() => "", e => (e as Error).message);
  for (const detail of ["가".repeat(8000), "a".repeat(8000), "😀".repeat(4000), "é日😀".repeat(2600)]) {
    const base = JSON.stringify({ commitment: COMMIT, class: "implement", title: "t", detail });
    const exact = base + " ".repeat(RECEIPT_REQUEST_LIMIT - Buffer.byteLength(base));
    expect(Buffer.byteLength(exact)).toBe(RECEIPT_REQUEST_LIMIT);
    expect(await asked(exact)).toContain("Not confirmed");                       // past the byte check and the exact-keys check
    expect(await asked(exact + " ")).toBe(RECEIPT_TOO_LARGE);
  }
  expect(sent).toEqual([]);
});

test("the control transport carries an 8000 character request and a near-cap escaped request byte for byte", async () => {
  const seen: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0,
    fetch(request, owner) { return owner.upgrade(request) ? undefined : new Response("no"); },
    websocket: { message(ws, data) {
      const message = JSON.parse(String(data));
      if (message.t === "hello") return void ws.send(JSON.stringify({ rid: message.rid, t: "welcome", projectId: "p", instanceId: "i", cwd: root, protocol: message.v, features: ["private_receipts"] }));
      seen.push(message.request); ws.send(JSON.stringify({ rid: message.rid, ok: true, t: message.t, echo: message.request }));
    } } });
  const root = mkdtempSync(join(tmpdir(), "ahub-receipt-wire-"));
  writeFileSync(join(root, "control-token"), "t\n"); writeFileSync(join(root, "status.json"), JSON.stringify({ controlPort: server.port, cwd: root, projectId: "p", instanceId: "i" }));
  clean.push(() => { server.stop(true); rmSync(root, { recursive: true, force: true }); });
  const client = await ControlClient.connect(root, { role: "console", projectRoot: root }, 1000); clean.push(() => client.close());
  const requests = [JSON.stringify({ commitment: COMMIT, class: "implement", title: "t", detail: "가".repeat(8000) }),
    JSON.stringify({ commitment: COMMIT, class: "implement", title: "\u0001".repeat(300), detail: "\u0001".repeat(8000) })];
  expect(Buffer.byteLength(requests[1]!)).toBeGreaterThan(48000); expect(Buffer.byteLength(requests[1]!)).toBeLessThanOrEqual(RECEIPT_REQUEST_LIMIT);
  for (const request of requests) {
    const reply = await client.request({ t: "receipt_propose", request, challenge: "x", mac: "0".repeat(64) });
    expect(reply.echo).toBe(request);
  }
  expect(seen).toEqual(requests);
});

test("real redirected stdin: an over-limit multibyte request in several chunks gets the oversize message before any confirmation, connection or write", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "ahub-cli-stdin-")); clean.push(() => rmSync(cwd, { recursive: true, force: true }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(AGENTHUB|ORCA|CLAUDE|CODEX|JCODE)/.test(name))) as Record<string, string>;
  const bytes = Buffer.from(JSON.stringify({ commitment: COMMIT, class: "implement", title: "SECRETTITLE", detail: "가".repeat(30000) }), "utf8");
  expect(bytes.length).toBeGreaterThan(RECEIPT_REQUEST_LIMIT);
  for (const operation of ["receipt-propose", "receipt-show"]) {
    const child = Bun.spawn(["bun", join(import.meta.dir, "../src/cli/main.ts"), "task", operation], { cwd, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    // Chunks of 7001 bytes: no chunk boundary falls on a character boundary, and the limit is crossed part way through.
    try { for (let at = 0; at < bytes.length; at += 7001) { child.stdin.write(bytes.subarray(at, at + 7001)); await child.stdin.flush(); } child.stdin.end(); } catch { /* the reader stopped early, which is the point */ }
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code, operation).not.toBe(0);
    expect(err, operation).toContain(RECEIPT_TOO_LARGE); expect(out, operation).toBe("");
    expect(err, operation).not.toContain("SECRETTITLE"); expect(err, operation).not.toContain("yes");     // no confirmation prompt
    expect(existsSync(join(cwd, ".agenthub")), operation).toBe(false);                                     // no project, hub or state was touched
  }
});
