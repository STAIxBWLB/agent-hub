import { expect, test } from "bun:test";
import { managed } from "../scripts/compat-publish-run.ts";
import { publisherState } from "../scripts/agent-compat-watch.ts";
import { pullsUnknown, readOpenPulls } from "../scripts/compat-prepare.ts";

// #2473 E1: preparation reads the same complete pull inventory as publication, reduced to what planning uses; past a bound it is unknown and nothing is prepared.
const base = "c".repeat(40), tree = "d".repeat(40), sha256 = "e".repeat(64);
const merged = (number: number, id: string, version: string) => ({ number, state: "closed", merged_at: "2026-12-01T00:00:00Z", created_at: "2026-12-01T00:00:00Z", title: `chore(compat): verify ${id} ${version}`,
  user: { login: "github-actions[bot]", type: "Bot" }, head: { ref: `compat/${id}-${version}`, sha: "a".repeat(40), repo: { full_name: "o/r" } }, base: { ref: "main" },
  body: managed({ id, version, sourceBaseSha: base, head: "a".repeat(40), tree, receiptPath: `docs/verification/2026-12-06-compat-${id}-${version}.md`, receiptSha256: sha256 }) });
const pages = (closed: unknown[]) => async (url: string) => ({ json: async () => { const page = Number(/[?&]page=(\d+)/.exec(url)?.[1] ?? 1);
  return /state=all/.test(url) ? closed.slice((page - 1) * 100, page * 100) : []; } });

test("an id whose latest merged PR lies past many other bot PRs is still forwarded, and only each member's newest merged PR is", async () => {
  const rows: unknown[] = Array.from({ length: 150 }, (_, i) => merged(1000 - i, "pi", `1.0.${150 - i}`));
  rows.push(merged(5, "qwen", "3.0.0"));
  const state = await publisherState("o/r", pages(rows));
  expect(state.complete).toBe(true);
  expect(state.open.map(row => [row.id, row.version, row.state])).toEqual([["pi", "1.0.150", "merged"], ["qwen", "3.0.0", "merged"]]);
});

test("63 and 64 other forwarded rows: the reader keeps all of them at the boundary and reports unknown one past it", () => {
  const manifest = { pi: {}, qwen: {} } as never;
  const pi = (count: number) => Array.from({ length: count }, (_, i) => ({ number: 100 + i, id: "pi", version: `1.0.${i}`, branch: `compat/pi-1.0.${i}`, state: "open" }));
  const qwen = { number: 900, id: "qwen", version: "3.0.0", branch: "compat/qwen-3.0.0", state: "merged" };
  expect(readOpenPulls({ openPulls: [...pi(63), qwen] }, manifest)).toHaveLength(64);
  expect(readOpenPulls({ openPulls: [...pi(63), qwen] }, manifest).at(-1)!.number).toBe(900);
  expect(pullsUnknown({ openPulls: [...pi(63), qwen] })).toBe(false);
  expect(pullsUnknown({ openPulls: [...pi(64), qwen] })).toBe(true);
  expect(readOpenPulls({ openPulls: [...pi(64), qwen] }, manifest)).toEqual([]);
});

test("a history past the read bound is unknown: nothing is forwarded and preparation is told so", async () => {
  const page = Array.from({ length: 100 }, (_, i) => merged(2000 + i, "pi", `2.0.${i}`));
  const state = await publisherState("o/r", async (url: string) => ({ json: async () => /state=all/.test(url) ? page : [] }));
  expect(state.complete).toBe(false);
  expect(state.open).toEqual([]);
  expect(pullsUnknown({ openPullsUnknown: true, openPulls: [{ number: 1 }] })).toBe(true);
  expect(readOpenPulls({ openPullsUnknown: true, openPulls: [{ number: 1, id: "pi", version: "1.0.0", branch: "compat/pi-1.0.0" }] }, { pi: {} } as never)).toEqual([]);
  expect(pullsUnknown({ openPulls: Array.from({ length: 65 }, () => ({})) })).toBe(true);
  expect(pullsUnknown({ openPulls: [] })).toBe(false);
});

// The tracker states why a write did not happen; a clean run adds nothing.
test("the tracker notes name a withheld inventory and each refused member set, and a clean run adds nothing", async () => {
  const { publicationNotes } = await import("../scripts/compat-publish-run.ts");
  expect(publicationNotes({})).toBe("");
  expect(publicationNotes({ refused: [] })).toBe("");
  expect(publicationNotes({ withheld: "pull-inventory-unknown" })).toBe("\nPull-request writes were withheld because the pull request inventory could not be read in full (pull-inventory-unknown); any rows below are the last available evidence, so check the pull inventory before rerunning.\n");
  expect(publicationNotes({ refused: [{ ids: ["pi", "qwen"], version: "99.0.0", refusal: "bundle-plan" }, { ids: ["qwen"], version: "98.0.0", refusal: "bundle-plan" }] }))
    .toBe("\nPull-request write refused for pi+qwen 99.0.0 (bundle-plan): the live state changed since preparation; the next run prepares it.\nPull-request write refused for qwen 98.0.0 (bundle-plan): the live state changed since preparation; the next run prepares it.\n");
});

test("the notes are appended to the report file, and a clean run leaves it byte-identical", async () => {
  const { appendNotes, publicationNotes } = await import("../scripts/compat-publish-run.ts");
  const { mkdtempSync, readFileSync, rmSync, writeFileSync } = await import("node:fs"), { tmpdir } = await import("node:os"), { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "ahub-notes-")), file = join(dir, "report.md");
  try {
    writeFileSync(file, "report\n");
    appendNotes(file, publicationNotes({})); expect(readFileSync(file, "utf8")).toBe("report\n");
    appendNotes(file, publicationNotes({ withheld: "pull-inventory-unknown" }));
    expect(readFileSync(file, "utf8")).toBe(`report\n${publicationNotes({ withheld: "pull-inventory-unknown" })}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// A value-taking flag never swallows the next flag, so `--notes --dry-run` cannot turn a dry run into a writing one.
test("the publisher's arguments refuse a missing, empty or option-shaped value and --notes with --retain-rows, dry or validate-only runs, before any request", async () => {
  const { parsePublisherArguments } = await import("../scripts/compat-publish-run.ts");
  const base = ["--prepared", "p", "--source-base", "a".repeat(40)];
  expect(() => parsePublisherArguments([...base, "--notes", "--dry-run"])).toThrow("arguments");
  expect(() => parsePublisherArguments([...base, "--notes", "--validate-only"])).toThrow("arguments");
  expect(() => parsePublisherArguments([...base, "--notes"])).toThrow("arguments");
  expect(() => parsePublisherArguments([...base, "--notes", ""])).toThrow("arguments");
  expect(() => parsePublisherArguments(["--prepared", "--dry-run", "--source-base", "x"])).toThrow("arguments");
  expect(() => parsePublisherArguments(["--retain-rows", "r.md", "--notes", "n.md"])).toThrow("arguments");
  expect(() => parsePublisherArguments([...base, "--notes", "n.md", "--dry-run"])).toThrow("arguments");
  expect(() => parsePublisherArguments([...base, "--notes", "n.md", "--validate-only"])).toThrow("arguments");
  const ok = parsePublisherArguments([...base, "--notes", "n.md"]);
  expect(ok).toEqual({ fields: { "--prepared": "p", "--source-base": "a".repeat(40), "--notes": "n.md" }, dryRun: false, validateOnly: false });
  expect(parsePublisherArguments([...base, "--dry-run"]).dryRun).toBe(true);
});

// The watcher's inventory is the publisher's own query, so both sides agree on where the ceiling is: 10,000 PRs in all (open and closed together).
test("1 open + 9,998 closed PRs is complete; 1 open + 9,999 closed is not", async () => {
  const bots = (count: number) => Array.from({ length: count }, (_, i) => ({ number: 100 + i, user: { login: "someone" }, head: { ref: `feature/${i}` } }));
  const withTotal = (total: number) => async (url: string) => ({ json: async () => {
    const page = Number(/[?&]page=(\d+)/.exec(url)?.[1] ?? 1), start = (page - 1) * 100;
    return /state=all/.test(url) ? bots(total).slice(start, start + 100) : [];
  } });
  expect((await publisherState("o/r", withTotal(9_999))).complete).toBe(true);
  const past = await publisherState("o/r", withTotal(10_000));
  expect(past.complete).toBe(false); expect(past.open).toEqual([]);
});
