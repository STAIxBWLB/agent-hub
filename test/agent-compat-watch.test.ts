import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publishedCompatText } from "../src/cli/agents-latest-table.ts";
import * as policy from "../src/adapters/compat.ts";
import { COMPAT, type CompatId } from "../src/adapters/compat.ts";
import { managed } from "../scripts/compat-publish-run.ts";
import { harnessMatrix, latestVersion, runWatchCli, SOURCES, watch, type AheadCandidate } from "../scripts/agent-compat-watch.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const manifest = JSON.parse(readFileSync(new URL("../scripts/compat-receipts/manifest.json", import.meta.url), "utf8"));
const publicIds = (Object.keys(COMPAT) as CompatId[]).filter(id => SOURCES[id].kind !== "none");
const aheadFetch = async (url: string) => ({ json: async () => url.includes("api.github.com") ? { tag_name: "v9.9.9" } : { version: "9.9.9" } });

test("watch emits exact structured candidates independently of report text", async () => {
  const verdict = await watch(aheadFetch);
  expect(verdict.ahead).toEqual(publicIds.map(id => ({ id, version: "9.9.9" })));
  expect(verdict.code).toBe(3); expect(verdict.verified).toEqual([]);
  const matrix = harnessMatrix(verdict.ahead, manifest);
  const supported = publicIds.filter(id => manifest.entries[id].runnerOS.some((os: string) => ["macos", "linux"].includes(os)));
  expect(matrix.include.map(row => row.id)).toEqual(supported);
  expect(matrix.include.every(row => row.runner === "macos-latest" && row.runnerOS === "macos")).toBe(true);
  expect(matrix.include.some(row => row.id === "qwen-dual")).toBe(false);
});

test("unknown or malformed publication versions never become matrix data", async () => {
  for (const version of ["9.9.9; echo no", "../branch", "9.9.9\nahead=false", "latest", "x".repeat(65)]) {
    expect(await latestVersion({ kind: "npm", pkg: "fixture" }, async () => ({ json: async () => ({ version }) }))).toBeUndefined();
  }
  const verdict = await watch(async () => { throw Error("offline"); });
  expect(verdict.code).toBe(3); expect(verdict.ahead).toEqual([]); expect(verdict.verified).toEqual([]);
  expect(verdict.report).toContain("latest unknown, unknown");
});

test("matrix refuses unknown ids, invalid versions, duplicates and more than eight rows", () => {
  for (const rows of [[{ id: "unknown", version: "9.9.9" }], [{ id: "pi", version: "../bad" }],
    [{ id: "pi", version: "9.9.9" }, { id: "pi", version: "9.9.8" }], Array.from({ length: 9 }, () => ({ id: "pi", version: "9.9.9" }))]) {
    expect(() => harnessMatrix(rows as AheadCandidate[], manifest)).toThrow();
  }
});

test("workflow mode writes JSON step outputs and its report without parsing report prose", async () => {
  const root = mkdtempSync(join(tmpdir(), "ahub-compat-watch-")); roots.push(root);
  const report = join(root, "report.md"), output = join(root, "watch.json"), step = join(root, "github-output");
  expect(await runWatchCli(["--json", "--report", report, "--output", output, "--github-output", step], aheadFetch)).toBe(0);
  const result = JSON.parse(readFileSync(output, "utf8"));
  expect(result.schemaVersion).toBe(1); expect(result.code).toBe(3);
  const fields = Object.fromEntries(readFileSync(step, "utf8").trim().split("\n").map(line => { const at = line.indexOf("="); return [line.slice(0, at), line.slice(at + 1)]; }));
  expect(fields.ahead).toBe("true"); expect(fields.has_runners).toBe("true");
  expect(JSON.parse(fields.ahead_json!)).toEqual(result.ahead);
  expect(JSON.parse(fields.matrix!)).toEqual(result.matrix);
  expect(readFileSync(report, "utf8")).toBe(`${result.report}\n`);
});


test("confirmed verified IDs are structured and disjoint from ahead and unknown IDs", async () => {
  let at = 0;
  const selected = publicIds[0]!;
  const result = await watch(async () => {
    const id = publicIds[at++]!;
    if (id === selected) throw Error("unreadable source");
    const source = SOURCES[id], value = COMPAT[id].verified[0];
    return { json: async () => source.kind === "github" ? { tag_name: `v${value}` } : { version: value } };
  });
  expect(result.verified).toEqual(publicIds.filter(id => id !== selected));
  expect(result.ahead).toEqual([]); expect(result.code).toBe(3);
});

// A body the publisher's own ownership() accepts: the managed block for pi 1.6.1 at a head.
const botBody = (head: string) => managed({ id: "pi", version: "1.6.1", sourceBaseSha: "c".repeat(40), head, tree: "d".repeat(40), receiptPath: "docs/verification/2026-12-06-compat-pi-1.6.1.md", receiptSha256: "e".repeat(64) });

test("#1966 AC3: the watch report shows the last bot compat PR and any open bot PR whose head was changed by hand, read through paged lists", async () => {
  const { publisherHealth, renderPublisherHealth, watch } = await import("../scripts/agent-compat-watch.ts");
  const head = "a".repeat(40), marker = botBody;
  const row = (number: number, state: string, sha: string, body: string, created: string, login = "github-actions[bot]", id = "pi", version = "1.6.1") =>
    ({ number, state, created_at: created, title: `chore(compat): verify ${id} ${version}`, user: { login, type: login === "github-actions[bot]" ? "Bot" : "User" }, head: { ref: `compat/${id}-${version}`, sha, repo: { full_name: "o/r" } }, base: { ref: "main" }, body });
  const people = (from: number, n: number) => Array.from({ length: n }, (_, i) => row(from - i, "closed", head, "", "2026-12-02T00:00:00Z", "a-person", `other-${from - i}`));
  // #1968 advisory 4: only the bot compat PR class the publisher itself refuses counts. A fork head, another title and a person's branch are not blocking.
  const fork = { ...row(6, "open", "b".repeat(40), marker(head), "2026-12-01T00:00:00Z"), head: { ref: "compat/pi-1.6.1", sha: "b".repeat(40), repo: { full_name: "someone/fork" } } };
  const openRows = [row(5, "open", "b".repeat(40), marker(head), "2026-12-01T00:00:00Z"), row(3, "open", head, marker(head), "2026-11-20T00:00:00Z", "a-person"), fork];
  // The newest bot compat PR sits behind a full page of other authors' PRs: one page of 100 would never see it.
  const allPages = [people(900, 100), [row(4, "closed", head, marker(head), "2026-11-28T10:00:00Z"), ...people(800, 3)]];
  const urls: string[] = [];
  const fetchPulls = async (url: string) => { urls.push(url); const page = Number(/[?&]page=(\d+)/.exec(url)![1]);
    return { json: async () => url.includes("state=open") ? (page === 1 ? openRows : []) : allPages[page - 1] ?? [] }; };
  const health = await publisherHealth("o/r", fetchPulls);
  expect(health).toEqual({ lastPublish: "2026-11-28", blocking: [{ number: 5, branch: "compat/pi-1.6.1", id: "pi", version: "1.6.1" }] });
  expect(urls.filter(url => url.includes("state=all")).length).toBe(2);
  // The line names the id and version the blocked PR holds back, and says the publisher still runs for the others.
  expect(renderPublisherHealth(health).join("\n")).toContain("publish refused for pi 1.6.1 by #5 (compat/pi-1.6.1)");
  expect(renderPublisherHealth(health).join("\n")).toContain("other ids and versions still publish");
  expect(await publisherHealth("o/r", async () => { throw new Error("offline"); })).toEqual({ blocking: [], unknown: true });
  expect(renderPublisherHealth({ blocking: [] }).join("\n")).toContain("last bot compat PR never; no blocking PR");
  const verdict = await watch(async () => ({ json: async () => ({}) }), new Date("2026-12-06T00:00:00Z"), health);
  expect(verdict.report).toContain("Publisher health: last bot compat PR 2026-11-28");
});

test("#1968 advisory 3: a publisher-health read past its page bound is unknown, never a truncated publish date", async () => {
  const { publisherHealth, renderPublisherHealth } = await import("../scripts/agent-compat-watch.ts");
  const head = "a".repeat(40), marker = botBody(head);
  const person = (number: number) => ({ number, state: "closed", created_at: "2026-12-02T00:00:00Z", title: "other", user: { login: "a-person" },
    head: { ref: `old/${number}`, sha: head, repo: { full_name: "o/r" } }, base: { ref: "main" }, body: "" });
  const pages = (count: number) => Array.from({ length: count }, (_, i) => person(i + 1));
  const bounded = async (url: string) => { const page = Number(/[?&]page=(\d+)/.exec(url)![1]); return { json: async () => pages(100) }; };
  // 25 full pages with no bot compat PR: the newest one may sit past the bound, so the health is unknown and the read stops there.
  let fetched = 0; const counting = async (url: string) => { fetched++; return bounded(url); };
  const health = await publisherHealth("o/r", counting);
  expect(health).toEqual({ blocking: [], unknown: true }); expect(fetched).toBe(50);
  expect(renderPublisherHealth(health).join("\n")).toContain("2,500-PR list bound");
  // The same bound cut only the open list: the newest bot PR is found, and the health is still unknown rather than blocking-free.
  const openTruncated = async (url: string) => url.includes("state=open")
    ? { json: async () => pages(100) }
    : { json: async () => (Number(/[?&]page=(\d+)/.exec(url)![1]) === 1 ? [{ number: 4, state: "closed", created_at: "2026-11-28T10:00:00Z", title: "chore(compat): verify pi 1.6.1",
      user: { login: "github-actions[bot]" }, head: { ref: "compat/pi-1.6.1", sha: head, repo: { full_name: "o/r" } }, base: { ref: "main" }, body: marker }] : []) };
  expect(await publisherHealth("o/r", openTruncated)).toEqual({ blocking: [], unknown: true });
  // Just inside the bound — a short 25th page — is a complete read, not unknown.
  const complete = async (url: string) => { const page = Number(/[?&]page=(\d+)/.exec(url)![1]); return { json: async () => (page < 25 ? pages(100) : pages(7)) }; };
  expect(await publisherHealth("o/r", complete)).toEqual({ blocking: [] });
});

test("#1968 advisory 4: a same-repo bot compat PR with a changed title or base stops the publisher for every id and is reported as such", async () => {
  const { publisherHealth, renderPublisherHealth } = await import("../scripts/agent-compat-watch.ts");
  const head = "a".repeat(40), marker = botBody(head);
  const bot = (over: Record<string, unknown>) => ({ number: 8, state: "open", created_at: "2026-12-01T00:00:00Z", title: "chore(compat): verify pi 1.6.1", user: { login: "github-actions[bot]", type: "Bot" },
    head: { ref: "compat/pi-1.6.1", sha: head, repo: { full_name: "o/r" } }, base: { ref: "main" }, body: marker, ...over });
  const read = (open: unknown[]) => publisherHealth("o/r", async (url: string) => ({ json: async () => url.includes("state=open") ? open : [bot({ state: "closed" })] }));
  for (const over of [{ title: "chore(compat): verify pi 9.9.9" }, { base: { ref: "release" } }]) {
    const health = await read([bot(over)]);
    expect(health.blocking).toEqual([{ number: 8, branch: "compat/pi-1.6.1", id: "pi", version: "1.6.1", wide: "bot-provenance" }]);
    const line = renderPublisherHealth(health).join("\n");
    expect(line).toContain("every id and version by #8"); expect(line).toContain("bot-provenance"); expect(line).not.toContain("still publish");
  }
  // A body edited outside the managed block, or a duplicated META, fails the publisher's own ownership() even though its marker head still matches.
  for (const body of [`${botBody(head)}\nedited by hand`.replace("Refs #888", "Refs #889"), botBody(head).replace("Refs #888 and #1248.", "Refs #888."), `${botBody(head)}\n<!-- agent-compat-publisher:v1 {} -->`]) {
    const marked = await read([bot({ body })]);
    expect(marked.blocking).toEqual([{ number: 8, branch: "compat/pi-1.6.1", id: "pi", version: "1.6.1", wide: "bot-marker" }]);
    const line = renderPublisherHealth(marked).join("\n");
    expect(line).toContain("every id and version by #8"); expect(line).toContain("bot-marker"); expect(line).not.toContain("still publish");
  }
  // A person's PR and a fork head are neither class, and an intact bot PR blocks nothing.
  expect((await read([bot({ user: { login: "a-person", type: "User" }, title: "other" }), bot({ head: { ref: "compat/pi-1.6.1", sha: head, repo: { full_name: "x/fork" } }, title: "other" }), bot({})])).blocking).toEqual([]);
});

test("#2466 T3 dispatch refuses partial pairs and shell input before watching and selects one verified version", async () => {
  const root = mkdtempSync(join(tmpdir(), "dispatch-")); roots.push(root);
  const file = join(root, "result");
  let reads = 0;
  const dispatch = (id: string, value: string) => runWatchCli(["--output", file, "--github-output", join(root, "output")], async () => { reads++; throw Error(); }, { id, version: value });
  for (const [id, value] of [["missing", "1.0.0"], ["pi", ""], ["", "1.0.0"], ["pi;id", "1.0.0"], ["pi", "1.0.0$(id)"], ["pi", "1.2"], ["pi", "1.2.3-.."]] as const)
    expect(await dispatch(id, value)).toBe(1);
  expect(await dispatch("pi", "1.11.0")).toBe(0);
  expect(reads).toBe(0);
  expect(JSON.parse(readFileSync(file, "utf8")).matrix.include).toEqual([expect.objectContaining({ id: "pi", version: "1.11.0" })]);
});

test("#2466 single receipt checks the known id at selection and again at matrix construction", async () => {
  const root = mkdtempSync(join(tmpdir(), "watch-policy-")); roots.push(root);
  const known = spyOn(policy, "isCompatId");
  try {
    const file = join(root, "result");
    const version = COMPAT.pi.verified.at(-1)!;
    expect(await runWatchCli(["--output", file], async () => { throw Error("unexpected lookup"); }, { id: "pi", version })).toBe(0);
    expect(known.mock.calls.filter(([id]) => id === "pi")).toHaveLength(2);
    expect(JSON.parse(readFileSync(file, "utf8")).ahead).toEqual([{ id: "pi", version }]);
  } finally { known.mockRestore(); }
});

test("#2466 the watch reports the dispatch refusal and next step without echoing input", async () => {
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    const pair = { id: "pi", version: "PRIVATE_BAD_VERSION" };
    expect(await runWatchCli([], async () => { throw Error("unexpected lookup"); }, pair)).toBe(1);
    expect(error.mock.calls).toEqual([["Dispatch refused because the version is not exact. Next time enter a version such as 1.2.3 without a prefix or range."]]);
  } finally { error.mockRestore(); }
});

// #2473 E4: the tagged table is independent of every upstream candidate and of the tracker's publication policy.
const releaseTag = "0.42.0";
const releaseTable = () => JSON.parse(publishedCompatText(releaseTag)) as {
  release: string; entries: Record<string, { verified: string[]; gate: string; referenceOnly?: true }>;
};
function watchFixture(table: unknown, drift = false) {
  const reads: string[] = [];
  let index = 0;
  const fetchImpl = async (url: string, init?: { headers?: Record<string, string> }) => {
    if (url.includes("/pulls?")) return Response.json([]);
    if (url.includes("/STAIxBWLB/agent-hub/")) {
      reads.push(url);
      if (init?.headers?.authorization || init?.headers?.Authorization) throw Error("credential on public release read");
      if (url.endsWith("/releases/latest")) return Response.json({ tag_name: "v" + releaseTag });
      return table instanceof Response ? table : Response.json(table);
    }
    const id = publicIds[index++]!;
    const version = drift ? "99.99.99" : COMPAT[id].verified[0];
    return Response.json(SOURCES[id].kind === "github" ? { tag_name: "v" + version } : { version });
  };
  return { reads, fetchImpl };
}

for (const drift of [false, true]) {
  test(`#2473 pending versions use the latest published tag with upstream drift=${drift}`, async () => {
    const table = releaseTable();
    const pending = table.entries.pi!.verified.splice(0, 2);
    // The latest Pi version is present. Both earlier missing versions still need a release.
    const { fetchImpl, reads } = watchFixture(table, drift);
    const result = await watch(fetchImpl);
    expect(reads).toEqual(["https://api.github.com/repos/STAIxBWLB/agent-hub/releases/latest",
      `https://raw.githubusercontent.com/STAIxBWLB/agent-hub/v${releaseTag}/plugins/agent-hub/compat.json`]);
    expect(result.report).toContain(`Verified on main, missing from agent-hub ${releaseTag}`);
    expect(result.report).toContain(`- \`pi\` ${pending.join(", ")}\n`);
    expect(result.report).toContain("A patch release of agent-hub delivers these versions");
    expect(result.code).toBe(drift ? 3 : 0);
    expect(result.ahead).toEqual(drift ? publicIds.map(id => ({ id, version: "99.99.99" })) : []);
    expect(result.verified).toEqual(drift ? [] : publicIds);
  });
}

test("#2473 matching tables and install references have no pending versions", async () => {
  const table = releaseTable();
  for (const [id, entry] of Object.entries(table.entries)) if (entry.referenceOnly) delete table.entries[id];
  const { report } = await watch(watchFixture(table).fetchImpl);
  expect(report).toContain(`No pending CLI verifications for agent-hub ${releaseTag}.`);
  expect(report).not.toContain("A patch release");
});

test("#2473 a new id and a release-only install reference are missing verifications", async () => {
  const table = releaseTable();
  delete table.entries.agy;
  table.entries["kimi-acp"]!.referenceOnly = true;
  const { report } = await watch(watchFixture(table).fetchImpl);
  for (const id of ["agy", "kimi-acp"] as const) expect(report).toContain(`- \`${id}\` ${COMPAT[id].verified.join(", ")}\n`);
});

test("#2473 missing, malformed and misbound release data stay unknown and disclose no response text", async () => {
  for (const bad of [new Response("CANARY", { status: 404 }), new Response("CANARY"), { ...releaseTable(), release: "9.9.9" },
    { ...releaseTable(), entries: { pi: { verified: ["CANARY"], gate: "contract" } } }]) {
    const result = await watch(watchFixture(bad).fetchImpl);
    expect(result.code).toBe(0);
    expect(result.report).toContain("Pending CLI verifications are unknown");
    expect(result.report).not.toContain("No pending CLI verifications");
    expect(result.report).not.toContain("CANARY");
    expect(result.report).not.toContain("A patch release");
  }
});

test("#2473 the workflow report carries release gaps without adding proof candidates", async () => {
  const root = mkdtempSync(join(tmpdir(), "compat-release-")); roots.push(root);
  const report = join(root, "report.md"), output = join(root, "watch.json"), step = join(root, "github-output");
  const table = releaseTable();
  delete table.entries.pi;
  expect(await runWatchCli(["--report", report, "--output", output, "--github-output", step], watchFixture(table).fetchImpl)).toBe(0);
  const result = JSON.parse(readFileSync(output, "utf8"));
  expect(result.report).toContain("A patch release of agent-hub delivers these versions");
  expect(readFileSync(report, "utf8")).toBe(result.report + "\n");
  expect(result.matrix.include).toEqual([]);
  expect(readFileSync(step, "utf8")).toContain("ahead=false\n");
});
