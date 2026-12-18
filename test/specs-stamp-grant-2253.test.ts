import { expect, test } from "bun:test";
import { specsStampMessage } from "../src/hub/control/specs-stamp-messages.ts";
import type { ControlMessage, DaemonScope } from "../src/hub/control/scope.ts";
import { exactForm, instructedExecution, type InstructedExecution } from "../src/hub/instructed-exact.ts";

// #2253: the instructed child requests a grant and the hub commits the reviewed files.
const DIGEST = "a".repeat(64), HEAD = "b".repeat(40);
function rig(opts: { roles?: Record<string, string[]>; privateTurn?: boolean; pii?: boolean } = {}) {
  const logs: string[] = [];
  const scope = { config: { roles: opts.roles ?? { claude: ["conductor"], codex: ["implementer"] } }, turns: new Map(opts.privateTurn ? [["claude", { private: true }]] : []), contextPii: () => !!opts.pii, log: (line: string) => { logs.push(line); } } as unknown as DaemonScope;
  let currentOk = true;
  const grant = (peer = "claude"): InstructedExecution => ({ peer, receipt: "rcpt-9", active: true, current() { if (!currentOk) throw new Error("revoked"); } });
  const ask = (body: Record<string, unknown>, c: Record<string, unknown>, binding?: InstructedExecution) => {
    let answer: Record<string, unknown> | undefined;
    const run = () => specsStampMessage(scope, { sock: {} as never, c: c as never, msg: { t: "specs", op: "authorize", digest: DIGEST, head: HEAD, documents: 1, ...body }, reply: reply => { answer = reply; } } satisfies ControlMessage);
    if (binding) instructedExecution.run(binding, run); else run();
    return answer!;
  };
  return { scope, logs, grant, ask, revoke: () => { currentOk = false; } };
}

test("the configured conductor's current instruction is granted once per request, bounded in the log, never the console person", () => {
  const r = rig(), binding = r.grant();
  const granted = r.ask({}, { role: "console", instructed: binding }, binding);
  expect(granted).toEqual({ ok: true, peer: "claude", receipt: "rcpt-9" });
  expect(r.logs).toEqual([`specs stamp authorized: peer=claude receipt=rcpt-9 head=${HEAD} documents=1 digest=${DIGEST.slice(0, 12)}`]);
});

test("AC2: a person console, a tools peer, another peer, a revoked instruction and a stale binding are all refused", () => {
  const r = rig(), binding = r.grant();
  expect(r.ask({}, { role: "console" }).ok).toBe(false);                                   // the console person has no instruction to stand on
  expect(r.ask({}, { role: "tools", peer: "claude" }).ok).toBe(false);                    // an agent connection, even the conductor's, is not an instructed child
  expect(r.ask({}, { role: "console", instructed: binding }).ok).toBe(false);             // a binding that is not the running request's
  const other = r.grant("codex");
  expect(r.ask({}, { role: "console", instructed: other }, other)).toMatchObject({ ok: false, error: expect.stringContaining("unique configured conductor") });
  r.revoke();
  expect(r.ask({}, { role: "console", instructed: binding }, binding)).toMatchObject({ ok: false, error: expect.stringContaining("no longer current") });
  expect(r.logs).toEqual([]);
});

test("AC2: a missing or ambiguous conductor, a private turn and malformed operands are refused", () => {
  for (const roles of [{ claude: ["planner"] }, { claude: ["conductor"], kimi: ["conductor"] }] as Record<string, string[]>[]) {
    const r = rig({ roles }), binding = r.grant();
    expect(r.ask({}, { role: "console", instructed: binding }, binding).ok).toBe(false);
  }
  for (const flag of [{ privateTurn: true }, { pii: true }]) {
    const r = rig(flag), binding = r.grant();
    expect(r.ask({}, { role: "console", instructed: binding }, binding)).toMatchObject({ ok: false, error: expect.stringContaining("private turn") });
  }
  const r = rig(), binding = r.grant();
  for (const bad of [{ digest: "short" }, { head: "nothex" }, { documents: -1 }, { documents: 1.5 }, { op: "other" }]) expect(r.ask(bad, { role: "console", instructed: binding }, binding).ok).toBe(false);
});

test("the exact instructed form admits only a literal digest and plain document names, and no other stamp form", () => {
  expect(exactForm(["specs", "stamp", "--apply", DIGEST, "core", "docs/design/roadmap.md"])).toEqual({ argv: ["specs", "stamp", "--apply", DIGEST, "core", "docs/design/roadmap.md"] });
  for (const argv of [["specs", "stamp", "core"], ["specs", "stamp", "core", "--yes"], ["specs", "stamp", "--apply", "short", "core"], ["specs", "stamp", "--apply", DIGEST],
    ["specs", "stamp", "--apply", DIGEST, "../outside.md"], ["specs", "stamp", "--apply", DIGEST, "--yes", "core"], ["specs", "stamp", "--apply", DIGEST, "a b"], ["specs", "stamp-plan", "core"]]) expect(exactForm(argv), argv.join(" ")).toBeUndefined();
});
test("#2253 the receipt, digest and admission bind a single commit attempt", () => {
  const r = rig(), grant = r.grant(), c = { role: "console", instructed: grant };
  grant.stamp = null;
  expect(r.ask({}, c, grant).ok).toBe(false);
  grant.stamp = { digest: DIGEST, targets: ["core"] };
  expect(r.ask({ recheck: true }, c, grant).ok).toBe(false);
  expect(r.ask({ digest: "d".repeat(64) }, c, grant).ok).toBe(false);
  expect(r.ask({ documents: 2 }, c, grant).ok).toBe(false);
  expect(r.ask({}, c, grant).ok).toBe(true);
  expect(r.ask({}, c, grant).ok).toBe(false);
  expect(r.ask({ recheck: true, head: "e".repeat(40) }, c, grant).ok).toBe(false);
  // No repository in the rig. Even a failed final validation spends this admission.
  expect(r.ask({ recheck: true }, c, grant).ok).toBe(false);
  expect(grant.stamp.spent).toBe(true);
  expect(r.ask({ recheck: true }, c, grant).ok).toBe(false);
  expect(r.logs).toHaveLength(1);
});
