import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { Tasks } from "../src/hub/tasks.ts";
import { BasePeer } from "../src/hub/peers.ts";
import { checkOverlay, loadRouting, parseRouting, routingText } from "../src/hub/routing.ts";
import { sdlcConfig } from "../src/hub/sdlc.ts";
import { isTriageEndpoint, TriageAdec, } from "../src/hub/adec-triage.ts";

type TriageAdecMode = "off" | "shadow" | "enforce";
// #1936: adec evidence (current and ko on every decision row, outcome labels) and the triage enforce switch.
const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

interface Seen { url: string; body: any }
/** A loopback fake of adec's `/v1/systemone` and `/v1/shadow/label`; `answer` builds the systemone reply. */
function fakeAdec(answer: (body: any) => Response | object) {
  const seen: Seen[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const body = await req.json();
    seen.push({ url: new URL(req.url).pathname, body });
    if (new URL(req.url).pathname === "/v1/shadow/label") return Response.json({ ok: true });
    const out = answer(body);
    return out instanceof Response ? out : Response.json(out);
  } });
  cleanup.push(() => server.stop(true));
  return { seen, endpoint: `http://127.0.0.1:${server.port}/v1/systemone` };
}
const reply = (choice: string | null, abstain = false, id = "dec-1") => ({ answers: { decision: { choice } }, adec: { id, abstain } });

function triage(endpoint: string, mode: TriageAdecMode) { return new TriageAdec({ mode: () => mode, endpoint: () => endpoint, log: () => {} }); }

test("AC1 a triage decision request carries current, ko and pii, and the question id", async () => {
  const adec = fakeAdec(() => reply("plan"));
  const t = triage(adec.endpoint, "shadow");
  const answer = await t.ask({ title: "문서 정리", detail: "", current: "implement", pii: true });
  expect(answer).toEqual({ cls: "plan", id: "dec-1" });
  expect(adec.seen[0]!.body.adec).toEqual({ questionId: "ahub.triage.v1", pii: true, current: "implement", tags: ["ko"] });
  await t.ask({ title: "plain english", detail: "", current: undefined, pii: false });
  expect(adec.seen[1]!.body.adec).toEqual({ questionId: "ahub.triage.v1", tags: [] });
});

test("off sends nothing, and a down, slow, abstaining or malformed adec is no answer", async () => {
  const adec = fakeAdec(() => reply("plan"));
  expect(await triage(adec.endpoint, "off").ask({ title: "t", detail: "", current: "plan", pii: false })).toEqual({});
  expect(adec.seen).toEqual([]);
  expect(await triage("http://127.0.0.1:9/v1/systemone", "shadow").ask({ title: "t", detail: "", current: "plan", pii: false })).toEqual({});
  const abstain = fakeAdec(() => reply(null, true, "dec-9"));
  expect(await triage(abstain.endpoint, "enforce").ask({ title: "t", detail: "", current: "plan", pii: false })).toEqual({ abstain: true, id: "dec-9" });
  const bad = fakeAdec(() => new Response("not json", { status: 200 }));
  expect(await triage(bad.endpoint, "shadow").ask({ title: "t", detail: "", current: "plan", pii: false })).toEqual({});
  const outside = fakeAdec(() => reply("deploy"));
  expect((await triage(outside.endpoint, "shadow").ask({ title: "t", detail: "", current: "plan", pii: false })).cls).toBeUndefined();
  const slow = fakeAdec(() => new Promise(() => {}) as never);
  const quick = new TriageAdec({ mode: () => "shadow", endpoint: () => slow.endpoint, log: () => {}, timeoutMs: 50 });
  expect(await quick.ask({ title: "t", detail: "", current: "plan", pii: false })).toEqual({});
});

test("AC3 a settled class is posted as the label of the decision it was asked under, with id and class only", async () => {
  const adec = fakeAdec(() => reply("plan", false, "dec-7"));
  const t = triage(adec.endpoint, "shadow");
  await t.settled("never asked", "", "plan");
  expect(adec.seen).toEqual([]);
  await t.ask({ title: "secret title", detail: "secret detail", current: "plan", pii: false });
  await t.settled("secret title", "secret detail", "implement");
  expect(adec.seen[1]).toEqual({ url: "/v1/shadow/label", body: { id: "dec-7", label: "implement" } });
  await t.settled("secret title", "secret detail", "implement");
  expect(adec.seen.length).toBe(2); // posted once
  const down = triage("http://127.0.0.1:9/v1/systemone", "shadow");
  await down.settled("x", "", "plan"); // never throws
});

test("AC4 the switch is off by default, validated, and only routing.toml sets it", () => {
  const base = routingText(process.cwd());
  expect(parseRouting(base).inference).toEqual({ triage_adec: "off", triage_adec_endpoint: "http://127.0.0.1:8740/v1/systemone", task_model: "off", task_model_endpoint: "http://127.0.0.1:8740/v1/systemone" });
  expect(parseRouting(`${base}\n[inference]\ntriage_adec = "enforce"\n`).inference.triage_adec).toBe("enforce");
  expect(() => parseRouting(`${base}\n[inference]\ntriage_adec = "auto"\n`)).toThrow("triage_adec must be");
  expect(() => parseRouting(`${base}\n[inference]\ntriage_adec_endpoint = "http://example.com/v1/systemone"\n`)).toThrow("loopback");
  expect(() => parseRouting(`${base}\n[inference]\nenforce = true\n`)).toThrow("not a key");
  expect(() => checkOverlay({ inference: { triage_adec: "enforce" } })).toThrow();
  expect(isTriageEndpoint("http://127.0.0.1:8740/v1/systemone")).toBe(true);
  expect(isTriageEndpoint("http://localhost:8740/v1/systemone")).toBe(false);
});

class Idle extends BasePeer { async deliver() {} async start() { this.setState("idle"); } async stop() {} }
async function rig(adecMode: TriageAdecMode, endpoint: string, hubClass: "implement" | undefined = "implement", onCampus = true, pii = false) {
  const dir = mkdtempSync(join(tmpdir(), "ahub-adec-evidence-"));
  mkdirSync(join(dir, ".agenthub"));
  writeFileSync(join(dir, ".agenthub", "routing.toml"), readFileSync(join(import.meta.dir, "../templates/routing.toml"), "utf8").replace('pii_screen = "off"', pii ? 'pii_screen = "local"' : 'pii_screen = "off"'));
  const bus = new Bus({ batchMs: 0 });
  for (const id of ["claude", "codex", "kimi"]) { const peer = new Idle(id); bus.add(peer); await peer.start(); }
  const board = new Board(join(dir, "hub.db"));
  const adec = new TriageAdec({ mode: () => adecMode, endpoint: () => endpoint, log: () => {} });
  const tasks = new Tasks({ board, bus, routing: () => loadRouting(dir), cwd: dir, project: "agent-hub", notify: () => {},
    triage: { classify: async () => hubClass, onCampus: async () => onCampus, adec },
    ...(pii ? { piiScreen: async () => ({ label: "pii" as const, category: "name", ms: 1 }) } : {}),
    sdlc: { config: () => sdlcConfig({ mode: "advise" }), gh: async () => ({ code: 1, stdout: "" }) } });
  cleanup.push(() => { tasks.stopCiWatchers(); tasks.stopQueuePressureRechecks(); bus.closeJournal(); board.close(); rmSync(dir, { recursive: true, force: true }); });
  return { tasks, board };
}

test("AC2 shadow leaves the board class exactly the hub model's on a recorded set; enforce only follows a non-abstaining answer", async () => {
  const titles = ["add a feature", "write the plan", "update the docs", "문서 정리"];
  const adec = fakeAdec(body => reply(body.state.includes("plan") ? "plan" : "review"));
  const shadow = await rig("shadow", adec.endpoint);
  const off = await rig("off", adec.endpoint);
  for (const title of titles) {
    const a = await shadow.tasks.propose("claude", { title });
    const b = await off.tasks.propose("claude", { title });
    expect(a.class).toBe(b.class);
    expect(a.class).toBe("implement");
  }
  await Bun.sleep(100); // shadow is asked after the board write, so the proposal never waits for adec
  expect(adec.seen.length).toBe(titles.length);
  expect(adec.seen.every(entry => entry.body.adec.current === "implement")).toBe(true);
  const enforce = await rig("enforce", adec.endpoint);
  expect((await enforce.tasks.propose("claude", { title: "write the plan" })).class).toBe("plan");
  const quiet = fakeAdec(() => reply(null, true));
  const fallOpen = await rig("enforce", quiet.endpoint);
  expect((await fallOpen.tasks.propose("claude", { title: "write the plan" })).class).toBe("implement");
  const down = await rig("enforce", "http://127.0.0.1:9/v1/systemone");
  expect((await down.tasks.propose("claude", { title: "write the plan" })).class).toBe("implement");
});

test("AC2 a PII task off campus asks neither the hub model nor adec; on campus adec is told pii", async () => {
  const adec = fakeAdec(() => reply("plan"));
  const off = await rig("enforce", adec.endpoint, undefined, false, true);
  await off.tasks.propose("claude", { title: "update the record", detail: "her new phone" }).catch(() => {});
  expect(adec.seen).toEqual([]);
  const on = await rig("shadow", adec.endpoint, "implement", true, true);
  await on.tasks.propose("claude", { title: "update the record", detail: "her new phone" }).catch(() => {});
  await Bun.sleep(100);
  expect(adec.seen.length).toBe(1);
  expect(adec.seen[0]!.body.adec.pii).toBe(true);
});

test("a down adec writes no shadow note, and a real abstain is recorded as one", async () => {
  const down = await rig("shadow", "http://127.0.0.1:9/v1/systemone");
  const task = await down.tasks.propose("claude", { title: "write the plan" });
  await Bun.sleep(150);
  expect(JSON.stringify(down.board.get(task.id) ?? {})).not.toContain("adec shadow");
  const quiet = fakeAdec(() => reply(null, true));
  const abstain = await rig("shadow", quiet.endpoint);
  const t2 = await abstain.tasks.propose("claude", { title: "write the plan" });
  await Bun.sleep(150);
  expect(JSON.stringify(abstain.board.get(t2.id) ?? {})).toContain("adec abstain beside implement");
});

test("#1976 approval before a shadow reply labels the right decision exactly once", async () => {
  const pending = [Promise.withResolvers<Response>(), Promise.withResolvers<Response>()];
  const labels: unknown[] = [];
  let index = 0;
  const endpoint = "http://127.0.0.1:8740/v1/systemone";
  const t = new TriageAdec({ mode: () => "shadow", endpoint: () => endpoint, log: () => {},
    fetch: (async (url, init) => {
      if (url === endpoint) return pending[index++]!.promise;
      labels.push(JSON.parse(String(init?.body)));
      return Response.json({ ok: true });
    }) as typeof fetch });
  const question = { title: "same", detail: "private text", pii: true, current: "implement" as const };
  const first = t.ask(question, 1), second = t.ask(question, 2);
  await t.settled(question.title, question.detail, "plan", 1);
  await t.settled(question.title, question.detail, "plan", 1);
  expect(labels).toEqual([]);
  pending[1]!.resolve(Response.json(reply("implement", false, "second")));
  await second;
  expect(labels).toEqual([]);
  pending[0]!.resolve(Response.json(reply(null, true, "first")));
  await first;
  await t.settled(question.title, question.detail, "test", 2);
  await t.settled(question.title, question.detail, "plan", 1);
  expect(labels).toEqual([{ id: "first", label: "plan" }, { id: "second", label: "test" }]);
});

test("#1976 a failed shadow question cannot label a future one, and switching off suppresses a late label", async () => {
  let mode: TriageAdecMode = "shadow";
  const endpoint = "http://127.0.0.1:8740/v1/systemone";
  let response = Promise.withResolvers<Response>();
  const labels: unknown[] = [];
  const t = new TriageAdec({ mode: () => mode, endpoint: () => endpoint, log: () => {},
    fetch: (async (url, init) => {
      if (url === endpoint) return response.promise;
      labels.push(init?.body);
      return Response.json({ ok: true });
    }) as typeof fetch });
  const q = { title: "t", detail: "", pii: false, current: undefined };
  const failed = t.ask(q);
  await t.settled("t", "", "plan");
  response.resolve(new Response("failed", { status: 500 }));
  await failed;
  response = Promise.withResolvers<Response>();
  const next = t.ask(q);
  response.resolve(Response.json(reply("test", false, "fresh")));
  await next;
  expect(labels).toEqual([]);
  response = Promise.withResolvers<Response>();
  const last = t.ask({ ...q, title: "off" });
  await t.settled("off", "", "test");
  mode = "off";
  response.resolve(Response.json(reply("test", false, "disabled")));
  await last;
  expect(labels).toEqual([]);
});
