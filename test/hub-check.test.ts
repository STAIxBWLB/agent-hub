import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { HUB_CHECK_UNAVAILABLE, buildHubCheck, markStarted, renderHubCheck, renderHubCheckUnavailable } from "../src/hub/hub-check.ts";
import { statusAttention } from "../src/cli/output.ts";
import { hubCheckRequester, waitForHubCheck } from "../src/cli/start-agents-run.ts";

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
  expect(timeouts).toEqual([5000, 4500, 4000, 3500, 3000, 2500, 2000, 1500, 1000, 500]);
  expect(clock).toBe(5000);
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

test("zero attach wait and no-agent reads allow a one-second status reply (#1798)", async () => {
  const check = buildHubCheck({ ...base, peers: [{ id: "codex", expected: "push", attached: false, queued: 0 }] });
  for (const results of [[], [{ id: "codex", started: true }]]) {
    let clock = 0;
    const now = () => clock;
    const requester = hubCheckRequester(async timeout => {
      expect(timeout).toBe(3000);
      clock += 1000;
      return {
        async request(_message, statusTimeout) {
          expect(statusTimeout).toBe(4000);
          clock += 1000;
          return { status: { hubCheck: check } };
        },
        close() {},
      };
    }, now);
    const result = await waitForHubCheck(requester, results, 0, now);
    expect(result?.peers[0]).toMatchObject(results.length ? { observed: "pending", ok: false } : { observed: "offline" });
  }
});

test("a good pending snapshot survives a later failed read within the attach bound (#1798)", async () => {
  let clock = 0, reads = 0;
  const check = buildHubCheck({ ...base, peers: [{ id: "codex", expected: "push", attached: false, queued: 0 }] });
  const result = await waitForHubCheck({ async request(_message, timeout) {
    if (++reads === 1) return { status: { hubCheck: check } };
    expect(timeout).toBe(100);
    clock += timeout!;
    throw new Error("disconnected");
  } }, [{ id: "codex", started: true }], 0.6, () => clock, async ms => { clock += ms; });
  expect(reads).toBe(2);
  expect(result?.peers[0]).toMatchObject({ observed: "pending", ok: false });
});

test("a status request that never answers uses only the five-second read budget (#1798)", async () => {
  let reads = 0;
  const result = await waitForHubCheck({ request: () => {
    reads++;
    return new Promise(() => {});
  } }, [], 0);
  expect(result).toBeUndefined();
  expect(reads).toBe(1);
}, 10_000);

test("up reports an unreachable check separately from a successful start and keeps results after a reconnect (#1798)", async () => {
  const source = readFileSync(new URL("../src/cli/main.ts", import.meta.url), "utf8");
  const helpers = source.slice(source.indexOf("async function upHubCheck("), source.indexOf("/**\n * CLI output standard v1"));
  const up = readFileSync(new URL("../src/cli/commands/up.ts", import.meta.url), "utf8");
  const begin = up.indexOf("    // #1798: --wait");
  const body = up.slice(begin, up.lastIndexOf("}"));
  const compiled = new Bun.Transpiler({ loader: "ts" }).transformSync(`
    async function invoke(ports) {
      const { args, console, process, connect, startProjectAgents, takeStartResults, hubCheckRequester, waitForHubCheck,
        renderHubCheck, renderHubCheckUnavailable, HUB_CHECK_UNAVAILABLE, warn } = ports;
      const unattendedEnv = false, liveTest = false, recoveryLauncherCurrent = undefined, cwd = ".", stateDir = ".";
      const caller = { role: "console" }, identity = caller;
      const registeredProject = () => ({}), startProject = async () => ({ controlPort: 4100 }), terminalText = String;
      const effectiveStartAgents = () => ({ agents: ["codex", "kimi"] }), loadConfig = () => ({ start: { agents: [] } }), hubHome = () => ".";
      ${helpers}
      ${body}
    }
  `);
  const invoke = new Function(`${compiled}; return invoke;`)() as (ports: Record<string, unknown>) => Promise<void>;
  const check = buildHubCheck({ ...base, peers: ["codex", "kimi"].map(id => ({ id, expected: "push", attached: false, queued: 0 })) });
  for (const json of [false, true]) for (const recovers of [false, true]) {
    let clock = 0, connections = 0, started = false, closes = 0;
    const stdout: string[] = [], stderr: string[] = [];
    await invoke({
      args: ["--wait", "0", "--no-console", ...(json ? ["--json"] : [])],
      console: { log: (value: string) => stdout.push(value) },
      process: { env: {}, stdin: {}, stdout: {}, stderr: { write: (value: string) => stderr.push(value) } },
      warn: (value: string) => stderr.push(value),
      startProjectAgents: async () => { started = true; return ["codex: requested"]; },
      takeStartResults: () => [{ id: "codex", started: true }, { id: "kimi", started: false, refusal: { cause: "terminal unavailable" } }],
      connect: async (timeout: number) => {
        expect(started).toBe(true);
        if (++connections === 1 && recovers) {
          expect(timeout).toBe(3000);
          clock += timeout;
          throw new Error("hub connect timed out");
        }
        if (!recovers) throw new Error("hub unavailable");
        expect(timeout).toBe(1500);
        return { request: async () => ({ status: { hubCheck: check } }), close: () => { closes++; } };
      },
      hubCheckRequester: (connect: Parameters<typeof hubCheckRequester>[0]) => hubCheckRequester(connect, () => clock),
      waitForHubCheck: (client: Parameters<typeof waitForHubCheck>[0], results: Parameters<typeof waitForHubCheck>[1], wait: number) =>
        waitForHubCheck(client, results, wait, () => clock, async ms => { clock += ms; }),
      renderHubCheck, renderHubCheckUnavailable, HUB_CHECK_UNAVAILABLE,
    });
    expect(connections).toBe(recovers ? 2 : 10);
    expect(closes).toBe(recovers ? 1 : 0);
    expect(stderr.join("\n")).not.toContain("default agents were not started");
    if (json) {
      expect(stdout).toHaveLength(1);
      const value = JSON.parse(stdout[0]!).hubCheck;
      if (!recovers) expect(value).toEqual(HUB_CHECK_UNAVAILABLE);
      else expect(value.peers).toMatchObject([{ id: "codex", observed: "pending", ok: false }, { id: "kimi", observed: "refused", ok: false }]);
    } else if (!recovers) {
      expect(stdout).toContain(renderHubCheckUnavailable()[0]!);
    } else {
      expect(stdout.join("\n")).toContain("codex: pending");
      expect(stdout.join("\n")).toContain("kimi: refused");
    }
    expect(stdout.join("\n")).not.toMatch(/✓ (codex|kimi)/);
  }
});

test("a started peer with no row remains pending until a later read sees its attachment (#1798)", async () => {
  let clock = 0, reads = 0;
  const missing = buildHubCheck({ ...base, peers: [] });
  const attached = buildHubCheck({ ...base, peers: [{ id: "codex", expected: "push", attached: true, queued: 0 }] });
  const result = await waitForHubCheck({ request: async () => ({ status: { hubCheck: ++reads === 3 ? attached : missing } }) },
    [{ id: "codex", started: true }], 3, () => clock, async ms => { clock += ms; });
  expect(reads).toBe(3);
  expect(result?.peers[0]).toMatchObject({ id: "codex", observed: "push", ok: true });
});

test("a missing started peer consumes the attach wait and zero wait still reads once (#1798)", async () => {
  const missing = buildHubCheck({ ...base, peers: [] });
  for (const wait of [3, 0]) {
    let clock = 0, reads = 0;
    const result = await waitForHubCheck({ request: async () => { reads++; return { status: { hubCheck: missing } }; } },
      [{ id: "codex", started: true }], wait, () => clock, async ms => { clock += ms; });
    expect(clock).toBe(wait * 1000);
    expect(reads).toBe(wait === 0 ? 1 : 6);
    expect(result?.peers[0]).toMatchObject({ id: "codex", observed: "pending", ok: false, nextStep: "ahub codex" });
  }
});


test("pending links get a command, preserving an existing command and leaving ordinary offline peers alone (#1798)", () => {
  const check = buildHubCheck({ ...base, peers: [
    { id: "codex", expected: "push", attached: false, queued: 0, nextStep: "ahub codex" },
    { id: "kimi", expected: "pull", attached: false, starting: true, queued: 0, nextStep: "ahub kimi --mode tui" },
    { id: "claude", expected: "push", attached: false, queued: 0, nextStep: "ahub claude" },
  ] });
  const marked = markStarted(check, ["codex", "kimi"]);
  expect(marked.peers[0]).toMatchObject({ observed: "pending", nextStep: "ahub codex" });
  expect(marked.peers[1]).toMatchObject({ observed: "pending", expected: "pull", nextStep: "ahub kimi --mode tui" });
  expect(marked.peers[2]).toEqual(check.peers[2]);
  expect(marked.peers[2]).not.toHaveProperty("nextStep");
});
