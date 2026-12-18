import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board, HOST_PLAN_DEPARTURE } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { sdlcConfig } from "../src/hub/sdlc.ts";
import { Tasks } from "../src/hub/tasks.ts";
import { sdlcMessage } from "../src/hub/control/sdlc-messages.ts";
import type { ControlMessage, DaemonScope } from "../src/hub/control/scope.ts";

// #2279: the conductor's person-instructed plan departure keeps the conductor as its actor. The board's person-only rule is then proved by the
// host symbol the step passes and the marker that step puts on the receipt, so the receipt has to be recognized wherever a person's is.
const A = "a".repeat(40), closes: (() => void)[] = [];
/** The one reply a departure step whose authority ended may give: the authority is named, and the person's runnable command is named with it. */
const ENDED = "plan departure not accepted: only the person, or the configured conductor on the person's instruction in a public session, may accept it, and that grant has ended; ask the person to run ahub sdlc accept-departure <task> <head> <reason...> in a terminal";
afterEach(() => { for (const close of closes.splice(0).reverse()) close(); });

function rig(opts: { onRead?: () => void } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "ahub-departure-")), board = new Board(join(cwd, "hub.db"));
  const roster = new Set(["claude", "kimi", "codex"]), bus = new Bus({ batchMs: 0, rostered: peer => roster.has(peer) }), routing = loadRouting(cwd);
  const roles: Record<string, string[]> = { claude: ["conductor"], kimi: ["implementer"] };
  const state = { head: A, paths: ["src/a.ts", "src/extra.ts"], complete: true };
  const tasks = new Tasks({ cwd, project: "fixture", repository: "o/r", board, bus, roles, routing: () => routing, notify: () => {},
    sdlc: { config: () => sdlcConfig({ mode: "enforce", required_checks: ["gate"] }), gh: async args => {
      const issueArg = args.find(arg => arg.startsWith("issue="));
      const numbers = (arg: string) => Number(args.find(item => item.startsWith(arg))?.split("=")[1]);
      if (args.some(arg => arg.includes("createdAt lastEditedAt")))
        return { code: 0, stdout: JSON.stringify({ data: { repository: { issue: { number: numbers("number="), state: "OPEN", createdAt: "2026-10-18T00:00:00Z", lastEditedAt: "2026-10-18T01:00:00Z" } } } }) };
      // `onRead` runs inside the departure's PR read, the last await before the step's own authority is asked again.
      if (args[0] === "pr") { opts.onRead?.(); return { code: 0, stdout: JSON.stringify({ headRefOid: state.head, state: "OPEN", reviewDecision: "APPROVED", reviewRequests: [], statusCheckRollup: [{ name: "gate", conclusion: "SUCCESS" }],
        files: state.paths.map(path => ({ path, changeType: "MODIFIED" })), changedFiles: state.paths.length + (state.complete ? 0 : 1) }) }; }
      return { code: 0, stdout: JSON.stringify({ data: { repository: { pullRequest: { headRefOid: state.head, reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } },
        ...(issueArg ? { issue: { number: Number(issueArg.split("=")[1]), labels: { nodes: [], pageInfo: { hasNextPage: false } } } } : {}) } } }) };
    } } });
  const row = board.propose("user", { title: "conformance", class: "implement", plan: { paths: ["src/a.ts", "src/untouched.ts"] } });
  board.update(row.id, "user", "accepted", { state: "in_progress", owner: "codex", reviewer: "claude" });
  board.update(row.id, "codex", "done", { state: "in_review", refs: { commit: A }, sdlc: { stage: "review", repo: "o/r", issue: 1, pr: 2, localHead: A, localResult: "passed" } });
  /** The operational session `operationalCurrent` answers with; a closed tools socket turns it into a throw, as the daemon's own thunk does. */
  const live = { ok: true };
  /** The daemon scope the socket handler reads: the real Tasks instance, the configured conductor, no private turn and no PII context. */
  const scope = { config: { roles }, turns: new Map(), contextPii: () => false, operationalCurrent: () => () => { if (!live.ok) throw new Error("operational conductor authority unavailable"); }, taskOpsInFlight: 0, tasks } as unknown as DaemonScope;
  /** One `accept-departure` control message as `c` sent it; the daemon's reply is the assertion's subject. */
  const ask = (c: Record<string, unknown>) => new Promise<Record<string, unknown>>(resolve => {
    const caller = c as never;
    sdlcMessage(scope, { sock: { data: caller, readyState: 1 } as never, c: caller, msg: { op: "accept-departure", id: row.id, head: A, reason: "person asked" }, reply: resolve } as ControlMessage);
  });
  const departures = () => (tasks as unknown as { validPlanDepartures: (task: unknown) => unknown[] }).validPlanDepartures(board.get(row.id)!);
  closes.push(() => { bus.closeJournal(); board.close(); rmSync(cwd, { recursive: true, force: true }); });
  return { board, tasks, ask, departures, roster, live, id: row.id };
}

test("#2279 the conductor's departure through the control socket keeps the conductor as its actor and is read back as accepted", async () => {
  const r = rig();
  expect(await r.ask({ role: "tools", peer: "claude" })).toEqual({ ok: true });
  const entry = r.board.get(r.id)!.history.at(-1)!;
  expect(entry).toMatchObject({ by: "claude", event: "plan departure accepted" });
  expect(entry.planDeparture).toMatchObject({ conductorRun: true, head: A, paths: ["src/a.ts", "src/extra.ts"] });
  expect(entry.note).toContain("run by the conductor on the person's instruction");
  // The read path counts it: neither the public view nor the conformance read falls back to `by === user`.
  expect((r.tasks.publicView(r.board.get(r.id)!) as { planDepartureAccepted?: boolean }).planDepartureAccepted).toBe(true);
  expect(r.departures()).toHaveLength(1);
  // So does the invalidation path: a changed plan no longer matches the accepted scope, and the same receipt stops counting.
  r.board.update(r.id, "codex", "accepted", { plan: { paths: ["src/a.ts"] } });
  expect(r.departures()).toHaveLength(0);
});

// #2279: the departure's PR read and reason screen both await, so the step asks its own authority again before minting the receipt. A roster drop
// during the read leaves the conductor nothing to record, and the receipt that would have named it is never written.
test("#2279 a conductor dropped from the roster while the PR is read writes no departure receipt", async () => {
  const r = rig({ onRead: () => { r.roster.delete("claude"); } }), before = JSON.stringify(r.board.get(r.id));
  await expect(r.tasks.acceptPlanDeparture("claude", r.id, A, "person asked"))
    .rejects.toThrow("only the person or the current configured conductor may accept a plan departure");
  expect(r.departures()).toHaveLength(0);
  expect(JSON.stringify(r.board.get(r.id))).toBe(before);
});

// #2284: the same roster drop through the control handler. The handler asks the session and the step's own grant, so the caller hears which
// authority ended and the command the person can run, never the canned task-evidence wording that would blame the PR read.
test("#2284 a roster drop during the readback is answered as the ended grant through the control handler", async () => {
  const r = rig({ onRead: () => { r.roster.delete("claude"); } }), before = JSON.stringify(r.board.get(r.id));
  expect(await r.ask({ role: "tools", peer: "claude" })).toEqual({ ok: false, error: ENDED });
  expect(r.departures()).toHaveLength(0);
  expect(JSON.stringify(r.board.get(r.id))).toBe(before);
});

// #2284: a tools socket that closes while the PR is read ends the same grant. The fence travels into Tasks, so the receipt is refused at the write
// rather than minted for a session that no longer stands.
test("#2284 a conductor session closed during the readback is answered as the ended grant and writes no receipt", async () => {
  const r = rig({ onRead: () => { r.live.ok = false; } }), before = JSON.stringify(r.board.get(r.id));
  expect(await r.ask({ role: "tools", peer: "claude" })).toEqual({ ok: false, error: ENDED });
  expect(r.departures()).toHaveLength(0);
  expect(JSON.stringify(r.board.get(r.id))).toBe(before);
});

test("#2279 only the step's own symbol and marker admit a conductor-actor receipt, and a non-conductor is refused before the board", async () => {
  const r = rig(), before = JSON.stringify(r.board.get(r.id));
  const receipt = { generation: "g", repo: "o/r", pr: 2, head: A, revision: 0, fingerprint: "f", paths: ["src/a.ts", "src/extra.ts"] };
  expect(await r.ask({ role: "tools", peer: "kimi" })).toEqual({ ok: false, error: "only the console user or the configured conductor may run this SDLC step; ask the person to run it in a terminal" });
  // A tool call that names the conductor as actor is refused without the symbol the step passes.
  expect(() => r.board.update(r.id, "claude", "plan departure accepted", {}, "forged", { planDeparture: { ...receipt, conductorRun: true } })).toThrow("plan departure acceptance is person-only");
  // The symbol alone is not enough: the receipt must also carry the marker the step itself sets.
  expect(() => r.board.update(r.id, "claude", "plan departure accepted", {}, "forged", { planDeparture: receipt }, undefined, undefined, undefined, HOST_PLAN_DEPARTURE)).toThrow("plan departure acceptance is person-only");
  expect(JSON.stringify(r.board.get(r.id))).toBe(before);
});
