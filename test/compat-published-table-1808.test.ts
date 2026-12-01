import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMPAT, type CompatId } from "../src/adapters/compat.ts";
import { agentVersions, type AgentVersionRow } from "../src/cli/agents.ts";
import { latestRows, publishedCompatText, readLatestTable, type FetchText } from "../src/cli/agents-latest-table.ts";
import { runAgentsLatest } from "../src/cli/agents-latest.ts";
import { classifyPeerCommand, liveTestRefusal } from "../src/cli/identity.ts";
import { VERSION } from "../src/version.ts";

// #1808 T5 (AC6, AC7). Every network read here goes through an injected fetch: no request leaves this process and no vendor CLI is started.
const ROOT = join(import.meta.dir, "..");
const COMPAT_TABLE_PATH = "plugins/agent-hub/compat.json";
const publishedCompatTable = (release: string, table: Parameters<typeof publishedCompatText>[1] = COMPAT) => JSON.parse(publishedCompatText(release, table));
const parsePublishedTable = async (value: unknown) => readLatestTable(fetcher((value as { release?: string } | null)?.release ?? "1.2.3", value).fetchText).then(read => read, () => undefined);
const answer = (body: unknown, status = 200) => ({ ok: status === 200, status, text: async () => typeof body === "string" ? body : JSON.stringify(body) });
function fetcher(release: string, table: unknown) {
  const urls: string[] = [];
  const fetchText: FetchText = async url => {
    urls.push(url);
    if (url === "https://api.github.com/repos/STAIxBWLB/agent-hub/releases/latest") return answer({ tag_name: `v${release}`, body: "ignored" });
    if (url === `https://raw.githubusercontent.com/STAIxBWLB/agent-hub/v${release}/${COMPAT_TABLE_PATH}`) return answer(table);
    return answer("not found", 404);
  };
  return { fetchText, urls };
}
const row = (id: CompatId, version: string | undefined, state: "refused" | "trusted" | "verified" | "observed" | "unknown", executable: string | undefined = "/bin/x"): AgentVersionRow => ({ id, ...(executable ? { executable } : {}), policy: "",
  verdict: state === "refused" || state === "unknown" ? { ok: false, state, ...(version ? { version } : {}), reason: "r" } : { ok: true, state, version: version! } });

test("the build writes the committed COMPAT table as data beside the other plugin outputs", () => {
  const committed = readFileSync(join(ROOT, COMPAT_TABLE_PATH), "utf8");
  expect(committed).toBe(publishedCompatText(JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version));
  const table = JSON.parse(committed) as { schemaVersion: number; release: string; entries: Record<string, { verified: string[]; gate: string }> };
  expect(table.schemaVersion).toBe(1);
  expect(table.release).toBe(VERSION);
  expect(Object.keys(table.entries).sort()).toEqual(Object.keys(COMPAT).sort());
  for (const [id, policy] of Object.entries(COMPAT)) expect(table.entries[id]).toMatchObject({ verified: [...policy.verified], gate: policy.gate });
  expect(table.entries["claude-channel"]).toMatchObject({ referenceOnly: true });
  expect(table.entries["orca-cli"]).toMatchObject({ gate: "observe", verified: ["1.4.245", "1.4.250"] });
  // Data only: no trust note, receipt path, executable or account text is published.
  expect(committed).not.toMatch(/trustNote|receipt|docs\/verification|executable|probe/);
  expect(readdirSync(join(ROOT, "plugins/agent-hub"))).toContain("compat.json");
});

test("the published table parses back and a malformed or oversized one is refused as a whole", async () => {
  const good = publishedCompatTable("1.2.3");
  expect(await parsePublishedTable(good)).toMatchObject({ release: "1.2.3" });
  expect(await parsePublishedTable(null)).toBeUndefined();
  expect(await parsePublishedTable({ ...good, schemaVersion: 2 })).toBeUndefined();
  expect(await parsePublishedTable({ ...good, release: "latest" })).toBeUndefined();
  expect(await parsePublishedTable({ ...good, entries: { "Bad Id": { verified: [], gate: "contract" } } })).toBeUndefined();
  expect(await parsePublishedTable({ ...good, entries: { pi: { verified: ["1.0.0", 7], gate: "contract" } } })).toBeUndefined();
  expect(await parsePublishedTable({ ...good, entries: { pi: { verified: ["not a version"], gate: "contract" } } })).toBeUndefined();
  expect(await parsePublishedTable({ ...good, entries: Object.fromEntries(Array.from({ length: 65 }, (_, n) => [`id-${n}`, { verified: [], gate: "contract" }])) })).toBeUndefined();
  expect(await parsePublishedTable({ ...good, entries: { pi: { verified: Array.from({ length: 513 }, () => "1.0.0"), gate: "contract" } } })).toBeUndefined();
  expect(await parsePublishedTable({ ...good, entries: { pi: { verified: ["1.0.0"], gate: "contract", referenceOnly: false } } })).toBeUndefined();
});

test("AC6: a CLI refused here and verified in the newest release names that release; one verified nowhere says so; nothing else is advised", async () => {
  const table = publishedCompatTable("9.9.9", { ...COMPAT, pi: { ...COMPAT.pi, verified: [...COMPAT.pi.verified, "2.0.0"] } });
  const { fetchText, urls } = fetcher("9.9.9", table);
  const read = await readLatestTable(fetchText);
  expect(urls).toEqual(["https://api.github.com/repos/STAIxBWLB/agent-hub/releases/latest", `https://raw.githubusercontent.com/STAIxBWLB/agent-hub/v9.9.9/${COMPAT_TABLE_PATH}`]);
  const rows = latestRows([row("pi", "2.0.0", "refused"), row("qwen", "9.1.0", "refused"), row("kimi-review", "2.8.1", "trusted"), row("jcode", "1.0.3", "verified"), row("claude-channel", "2.1.332", "observed"), row("agy", undefined, "unknown", undefined)], read);
  expect(rows.map(item => [item.id, item.answer])).toEqual([
    ["pi", "verified in 9.9.9"], ["qwen", "not verified in any release"], ["kimi-review", "verified in 9.9.9"], ["jcode", "-"], ["claude-channel", "-"], ["agy", "-"],
  ]);
});

test("a reference-only version is never reported as verified", async () => {
  const table = (await parsePublishedTable(publishedCompatTable("9.9.9")))!;
  expect(latestRows([row("claude-channel", "2.1.332", "refused")], table)[0]!.answer).toBe("not verified in any release");
});

test("every failed read is one short sentence and never the body of the answer", async () => {
  const table = publishedCompatTable("9.9.9");
  const noRelease: FetchText = async () => answer("<html>secret body</html>", 500);
  await expect(readLatestTable(noRelease)).rejects.toThrow("could not read the newest release (api.github.com answered 500)");
  const badTag: FetchText = async () => answer({ tag_name: "nightly" });
  await expect(readLatestTable(badTag)).rejects.toThrow("the newest release has no usable version tag");
  const noTable = fetcher("9.9.9", "<html>secret body</html>");
  await expect(readLatestTable(noTable.fetchText)).rejects.toThrow("could not read compat.json of 9.9.9 (the answer is not JSON)");
  const other = fetcher("9.9.9", { ...table, release: "9.9.8" });
  await expect(readLatestTable(other.fetchText)).rejects.toThrow("compat.json of 9.9.9 names another release");
  const wrong = fetcher("9.9.9", { schemaVersion: 1, release: "9.9.9", entries: [] });
  await expect(readLatestTable(wrong.fetchText)).rejects.toThrow("is not a table this ahub can read");
  const big = fetcher("9.9.9", "x".repeat(300_000));
  await expect(readLatestTable(big.fetchText)).rejects.toThrow("larger than expected");
  for (const failing of [noRelease, badTag, noTable.fetchText]) {
    const message = await readLatestTable(failing).then(() => "", (error: Error) => error.message);
    expect(message).not.toContain("secret body");
  }
});

test("a release from before compat.json existed says there is no table and what shows the local verdicts", async () => {
  const old: FetchText = async url => url.includes("api.github.com") ? answer({ tag_name: "v0.51.0" }) : answer("404: Not Found", 404);
  await expect(readLatestTable(old)).rejects.toThrow("release 0.51.0 has no compat.json: releases before the first one that publishes it have no table, so there is nothing to compare yet; ahub agents shows the local verdicts meanwhile");
  await expect(runAgentsLatest(["--latest"], {}, message => { throw new Error(message); }, old)).rejects.toThrow("ahub agents shows the local verdicts meanwhile; nothing was changed");
  // Any other failure keeps its cause.
  const down: FetchText = async url => url.includes("api.github.com") ? answer({ tag_name: "v0.51.0" }) : answer("x", 503);
  await expect(readLatestTable(down)).rejects.toThrow("could not read compat.json of 0.51.0 (raw.githubusercontent.com answered 503)");
});

test("AC6: the command writes nothing, admits nothing, and prints through its own output", async () => {
  const home = mkdtempSync(join(tmpdir(), "ahub-agents-latest-"));
  const previous = process.env.AGENTHUB_HOME;
  process.env.AGENTHUB_HOME = home;
  const before = readdirSync(home);
  const lines: string[] = [];
  const log = console.log;
  console.log = (text?: unknown) => { lines.push(String(text)); };
  try {
    const { fetchText } = fetcher("9.9.9", publishedCompatTable("9.9.9"));
    await runAgentsLatest(["--latest", "--json"], {}, message => { throw new Error(message); }, fetchText);
    const json = JSON.parse(lines.join("\n")) as { release: string; agents: { id: string; answer: string }[] };
    expect(json.release).toBe("9.9.9");
    expect(json.agents.map(item => item.id).sort()).toEqual(Object.keys(COMPAT).sort());
    expect(readdirSync(home)).toEqual(before); // no trust record, no state: nothing was written
    expect(agentVersions({}).every(item => item.verdict.state !== "trusted")).toBe(true);
    await expect(runAgentsLatest(["--latest", "--bogus"], {}, message => { throw new Error(message); }, fetchText)).rejects.toThrow("usage: ahub agents --latest [--json]");
    await expect(runAgentsLatest(["--latest"], {}, message => { throw new Error(message); }, async () => answer("down", 503))).rejects.toThrow("ahub agents --latest: could not read the newest release (api.github.com answered 503); nothing was changed");
  } finally {
    console.log = log;
    if (previous === undefined) delete process.env.AGENTHUB_HOME; else process.env.AGENTHUB_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  }
});

test("AC6: agent shells are refused, in every spelling, and the delegated live-test form is refused too", () => {
  for (const args of [["--latest"], ["--latest", "--json"], ["--json", "--latest"]]) {
    expect(classifyPeerCommand("agents", args)).toBe("console");
    expect(liveTestRefusal("agents", args)).toBe(true);
  }
  expect(classifyPeerCommand("agents", ["--json"])).toBe("allowed");
  expect(liveTestRefusal("agents", ["--json"])).toBe(false);
});

// AC7: no hub path imports the network reader. The daemon reaches `src/cli/agents.ts` for its drift probe, so the reader lives in a file that only the command wrapper imports.
function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? sources(join(dir, entry.name)) : /\.(ts|js|mjs)$/.test(entry.name) ? [join(dir, entry.name)] : []);
}
test("AC7: only src/cli/commands/agents.ts imports the --latest reader, and the daemon-side files make no request for it", () => {
  const importers = sources(join(ROOT, "src")).filter(file => /agents-latest/.test(readFileSync(file, "utf8")) && !/src\/cli\/agents-latest(-table)?\.ts$/.test(file));
  expect(importers.map(file => file.slice(ROOT.length + 1)).sort()).toEqual(["src/cli/commands/agents.ts"]);
  for (const file of ["src/cli/agents.ts", "src/cli/agents-output.ts", "src/hub/agent-drift.ts"]) {
    const text = readFileSync(join(ROOT, file), "utf8");
    expect(text, file).not.toMatch(/\bfetch\(|api\.github\.com|raw\.githubusercontent|agents-latest/);
  }
  const daemon = readFileSync(join(ROOT, "src/hub/daemon.ts"), "utf8");
  expect(daemon).not.toMatch(/agents-latest|raw\.githubusercontent|releases\/latest/);
});

test("AC7: the drift probe the daemon uses makes no network request", async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => { calls++; throw new Error("network is not allowed here"); }) as unknown as typeof fetch;
  const dir = mkdtempSync(join(tmpdir(), "ahub-latest-no-net-"));
  mkdirSync(join(dir, "bin"));
  try {
    const { agentVersionsAsync } = await import("../src/cli/agents.ts");
    const rows = await agentVersionsAsync(Object.fromEntries(Object.keys(COMPAT).map(id => [id, [join(dir, "bin", "missing")]])) as Partial<Record<CompatId, readonly string[]>>);
    expect(rows).toHaveLength(Object.keys(COMPAT).length);
    expect(calls).toBe(0);
  } finally { globalThis.fetch = original; rmSync(dir, { recursive: true, force: true }); }
});
