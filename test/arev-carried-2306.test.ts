import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendPacketEvent, gateReport, readLedger, buildPacket, packetSettings, recordReview } from "@staix/agent-review/core";
import { arevGateCause, carriedBlockingIds } from "../src/hub/arev-carried.ts";
import { reviewGit } from "./helpers/review-fixture.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "ahub-arev-carried-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const git = reviewGit(dir, "throw");
  git("init", "-q", "-b", "main");
  writeFileSync(join(dir, "REVIEW.md"), "# Review\n");
  writeFileSync(join(dir, "item.ts"), "export const value = 0;\n");
  git("add", "."); git("commit", "-qm", "base");
  git("update-ref", "refs/remotes/origin/main", "main");
  const base = git("rev-parse", "HEAD");
  git("checkout", "-qb", "work");
  writeFileSync(join(dir, "item.ts"), "export const value = 1;\n");
  git("add", "."); git("commit", "-qm", "first review head");
  const earlier = git("rev-parse", "HEAD");
  writeFileSync(join(dir, "item.ts"), "export const value = 2;\n");
  git("add", "."); git("commit", "-qm", "approved head");
  const head = git("rev-parse", "HEAD");
  const finding = { id: "bugs:carried", term: "bugs" as const, severity: "blocking" as const, origin: "introduced" as const,
    disposition: "open" as const, path: "item.ts", text: "private finding text" };
  const record = (sha: string, findings: Array<typeof finding>) => {
    const packet = buildPacket(dir, { kind: "range", base, head: sha, pr: 7 });
    appendPacketEvent(dir, packet, packetSettings(dir, packet));
    const units = packet.packet.units.map(unit => unit.path);
    recordReview(dir, {
      v: 1, packet: { id: packet.packet.id, subject: { head: sha, pr: 7 } },
      reviewer: { id: "kimi", modelFamily: "kimi", model: "test", started: "self", sameFamilyFallback: false, implementer: "codex" },
      coverage: { reviewed: units, skipped: [] }, findings,
      verdict: findings.length ? "changes_requested" : "approved", call: { ok: true },
    }, { label: "fixture", implementer: "codex" });
  };
  record(earlier, [finding]);
  record(head, []);
  return { dir, head, earlier, finding, record };
}

test("T1 carried eligibility requires the exact blocking gate summary and earlier same-PR evidence", () => {
  const { dir, head, earlier, finding } = fixture();
  const events = readLedger(dir), gate = gateReport(dir, { head, pr: 7 });
  expect(gate).toMatchObject({ ok: false, verdict: "approved", open: [`blocking findings are open: ${finding.id}`] });
  expect(carriedBlockingIds(events, head, 7, [finding.id], gate.open)).toEqual([finding.id]);
  expect(carriedBlockingIds(events, head, 7, [], gate.open)).toEqual([]); // empty open list plus an open gate is not evidence
  expect(carriedBlockingIds(events, head, 7, [finding.id], [...gate.open, "the reviewer call failed"])).toEqual([]);
  expect(carriedBlockingIds(events, head, undefined, [finding.id], gate.open)).toEqual([]);
  expect(earlier).not.toBe(head);
  expect(carriedBlockingIds(events, head, 8, [finding.id], gate.open)).toEqual([]);
  expect(carriedBlockingIds([...events].reverse(), head, 7, [finding.id], gate.open)).toEqual([]);
});

test("T1 a current-head finding, mixed gate causes and malformed summaries fail closed", () => {
  const { dir, head, finding, record } = fixture();
  record(head, [finding]);
  const events = readLedger(dir), gate = gateReport(dir, { head, pr: 7 });
  expect(carriedBlockingIds(events, head, 7, [finding.id], gate.open)).toEqual([]);
  expect(carriedBlockingIds(events, head, 7, [finding.id], [`blocking findings are open: ${finding.id}, `])).toEqual([]);
  expect(carriedBlockingIds(events, head, 7, [finding.id, "compliance:other"], gate.open)).toEqual([]);
});

test.each([
  ["coverage:src/a.ts was skipped; review it in a new record", "coverage:src/a.ts was skipped"],
  ["the reviewer call failed: arbitrary prose", "the recorded review call failed"],
  ["the record reviewed no path; review the head again", "the record reviewed no path"],
  ["the record names no implementer, so independence cannot be checked", "the record names no implementer"],
  ["the reviewer x's model family (unknown) is unknown, so independence cannot be checked", "the reviewer model family is unknown"],
  ["the reviewer x declares a same-family fallback and REVIEW.md does not set same_family", "the reviewer is not independent of the implementer"],
  ["the reviewer x is the implementer", "the reviewer is not independent of the implementer"],
  ["record made against merge base x", "the record was made against another merge base"],
  ["record subject is workspace", "the record subject is not a range or PR review"],
  ["unsupported claim bugs:x is open", "an unsupported claim is open"],
  ["no record for head x", "no record exists for the head"],
  ["REVIEW.md cannot be read at the merge base", "REVIEW.md cannot be read at the merge base"],
  ["blocking findings are open: bugs:x", "blocking findings remain open"],
  ["review stopped for PR 7 after 5 heads with open blocking findings; person decides", "the AREV review rounds have stopped"],
])("T3 maps known gate line %s", (line, expected) => expect(arevGateCause(line)).toBe(expected));

test("T3 unknown gate text stays a fixed fallback", () => {
  expect(arevGateCause("an unrecognized line with private text")).toBe("the AREV gate is open for another reason");
});
