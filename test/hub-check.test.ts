import { expect, test } from "bun:test";
import { HUB_CHECK_UNAVAILABLE, buildHubCheck, markStarted, renderHubCheck, renderHubCheckUnavailable } from "../src/hub/hub-check.ts";
import { statusAttention } from "../src/cli/output.ts";
import { waitForHubCheck } from "../src/cli/start-agents-run.ts";

const base = { version: "9.9.9", controlPort: 4100 };

test("a Claude hello with launch-unverified is a downgraded link: not ok, evidence and next step named (#1798 AC2)", () => {
  const check = buildHubCheck({ ...base, peers: [
    { id: "claude", expected: "push", attached: true, pullOnly: true, evidence: "launch-unverified", queued: 7, nextStep: "ahub claude" },
    { id: "codex", expected: "push", attached: true, queued: 0 },
    { id: "kimi", expected: "pull", attached: true, pullOnly: true, queued: 2 },
  ] });
  const claude = check.peers.find(peer => peer.id === "claude")!;
  expect(claude).toMatchObject({ observed: "unverified", ok: false, evidence: "launch-unverified", queued: 7, nextStep: "ahub claude" });
  expect(check.peers.find(peer => peer.id === "codex")).toMatchObject({ observed: "push", ok: true });
  expect(check.peers.find(peer => peer.id === "kimi")).toMatchObject({ observed: "pull-only", ok: true });
  expect(check.degraded).toEqual(["claude"]);
  expect(renderHubCheck(check, ["claude", "codex"]).join("\n")).toContain("⚠ claude: unverified");
  // text and JSON carry the same data, and no field can hold task text
  expect(Object.keys(claude).sort()).toEqual(["cause", "detached", "evidence", "expected", "id", "nextStep", "observed", "ok", "pullOnly", "queued"]);
  const attention = statusAttention({ peers: { claude: { state: "idle", queued: 7 } }, hubCheck: check } as never);
  expect(attention.find(item => item.text.startsWith("claude:"))).toMatchObject({ next: "ahub claude" });
  expect(attention.map(item => item.text).join("\n")).toMatch(/unverified link \(evidence: launch-unverified\); 7 queued/);
});

test("a started agent that never attaches is pending, never OK; one that attaches tools-only is a warning (#1798 AC3)", async () => {
  const peers = (observed: "offline" | "tools-only") => buildHubCheck({ ...base, peers: [
    { id: "ghost", expected: "push", attached: false, queued: 0 },
    { id: "tool", expected: "push", attached: observed === "tools-only", pullOnly: true, evidence: "inherited-marker", queued: 1, nextStep: "ahub claude" },
  ] });
  let reads = 0, clock = 0;
  const client = { request: async () => { reads++; return { status: { hubCheck: peers("tools-only") } }; } };
  const check = await waitForHubCheck(client, [{ id: "ghost", started: true }, { id: "tool", started: true }], 2, () => clock, async ms => { clock += ms; });
  expect(reads).toBeGreaterThan(1); // it kept reading until the bound
  expect(check!.peers.find(peer => peer.id === "ghost")).toMatchObject({ observed: "pending", ok: false });
  expect(check!.pending).toEqual(["ghost"]);
  expect(check!.peers.find(peer => peer.id === "tool")).toMatchObject({ observed: "tools-only", ok: false });
  const text = renderHubCheck(check!, ["ghost", "tool"]).join("\n");
  expect(text).toContain("⚠ ghost: pending");
  expect(text).toContain("⚠ tool: tools-only");
  expect(text).not.toContain("✓");
  expect(markStarted(peers("offline"), ["ghost"]).pending).toEqual(["ghost"]);
});

test("every started agent attached: the wait returns at once and all lines are OK", async () => {
  const check = buildHubCheck({ ...base, peers: [{ id: "codex", expected: "push", attached: true, queued: 0 }] });
  let reads = 0;
  const result = await waitForHubCheck({ request: async () => { reads++; return { status: { hubCheck: check } }; } }, [{ id: "codex", started: true }], 30);
  expect(reads).toBe(1);
  expect(renderHubCheck(result!, ["codex"])).toEqual(["Hub check (agent-hub 9.9.9, control port 4100)", "  ✓ codex: push"]);
});

test("the refused-hello Attention item has a next step", () => {
  const attention = statusAttention({ peers: { jcode: { state: "idle", queued: 0, refusedHello: { at: 1, pid: 4242 } } } } as never);
  expect(attention.find(item => item.text.includes("jcode:"))).toMatchObject({ next: "ps -p 4242 -o pid,command" });
});

test("a refused agent is a warning with its refusal and next step, never OK or pending, and is not waited for; a started one that never attaches is pending (#1798)", async () => {
  const check = buildHubCheck({ ...base, peers: [
    { id: "kimi", expected: "push", attached: false, queued: 0 },
    { id: "codex", expected: "push", attached: false, queued: 0 },
  ] });
  let reads = 0, clock = 0;
  const result = await waitForHubCheck({ request: async () => { reads++; return { status: { hubCheck: check } }; } },
    [{ id: "kimi", started: false, refusal: { cause: "Kimi uses its own TUI (pull-only)", nextStep: "ahub kimi" } }, { id: "codex", started: true }], 3, () => clock, async ms => { clock += ms; });
  expect(result!.peers.find(peer => peer.id === "kimi")).toMatchObject({ observed: "refused", ok: false, cause: "Kimi uses its own TUI (pull-only)", nextStep: "ahub kimi" });
  expect(result!.peers.find(peer => peer.id === "codex")).toMatchObject({ observed: "pending", ok: false });
  expect(result!.pending).toEqual(["codex"]);
  const text = renderHubCheck(result!, ["kimi", "codex"]).join("\n");
  expect(text).toContain("⚠ kimi: refused, Kimi uses its own TUI (pull-only); next: ahub kimi");
  expect(text).toContain("⚠ codex: pending");
  expect(text).not.toContain("✓");
  // Only the refused agent: nothing to wait for, one read.
  reads = 0; clock = 0;
  await waitForHubCheck({ request: async () => { reads++; return { status: { hubCheck: check } }; } }, [{ id: "kimi", started: false, refusal: { cause: "x" } }], 30, () => clock, async ms => { clock += ms; });
  expect(reads).toBe(1);
});

test("a failing or empty status read is retried until the deadline, each read is capped by the time left, and no check is an explicit unavailable result (#1798)", async () => {
  let clock = 0; const timeouts: number[] = [];
  const failing = { request: async (_m: Record<string, unknown>, timeoutMs?: number) => { timeouts.push(timeoutMs ?? -1); throw new Error("no answer"); } };
  const none = await waitForHubCheck(failing, [{ id: "codex", started: true }], 2, () => clock, async ms => { clock += ms; });
  expect(none).toBeUndefined();
  expect(timeouts.length).toBeGreaterThan(1);
  expect(Math.max(...timeouts)).toBeLessThanOrEqual(2000);
  expect(renderHubCheckUnavailable()).toEqual(["Hub check: ⚠ the hub check could not be read from the hub; next: ahub status"]);
  expect(HUB_CHECK_UNAVAILABLE).toEqual({ unavailable: true, cause: "the hub check could not be read from the hub", nextStep: "ahub status" });
  // A reply with no hubCheck (an older hub) is retried the same way, then recovers.
  let reads = 0; clock = 0;
  const check = buildHubCheck({ ...base, peers: [{ id: "codex", expected: "push", attached: true, queued: 0 }] });
  const late = await waitForHubCheck({ request: async () => ({ status: ++reads < 3 ? {} : { hubCheck: check } }) }, [{ id: "codex", started: true }], 5, () => clock, async ms => { clock += ms; });
  expect(late!.peers[0]).toMatchObject({ id: "codex", ok: true });
});

test("the expected link is not the observed one: a push peer that drops to pull-only raises Attention, a pull-by-design form does not (#1798 AC2)", () => {
  const check = buildHubCheck({ ...base, peers: [
    { id: "codex", expected: "push", attached: true, pullOnly: true, evidence: "unreported", queued: 3, nextStep: "ahub codex" },
    { id: "agy", expected: "pull", attached: true, pullOnly: true, queued: 1, nextStep: "ahub agy" },
  ] });
  expect(check.peers.find(peer => peer.id === "codex")).toMatchObject({ observed: "unverified", ok: false, nextStep: "ahub codex" });
  expect(check.peers.find(peer => peer.id === "agy")).toMatchObject({ observed: "pull-only", ok: true });
  expect(check.degraded).toEqual(["codex"]);
});
