import { afterEach, expect, test } from "bun:test";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appendPacketEvent, buildPacket, gateReport, ledgerPath, packetSettings, readLedger, recordReview, Refusal, resolveFinding } from "@staix/agent-review/core";
import { recordHubReview, type HubReviewRecord } from "../src/hub/review-ledger.ts";
import { reviewBriefFixture, reviewScratch } from "./helpers/review-fixture.ts";

const cleanup: (() => void)[] = [];
const savedHome = process.env.AGENTHUB_HOME;
afterEach(() => {
  if (savedHome === undefined) delete process.env.AGENTHUB_HOME;
  else process.env.AGENTHUB_HOME = savedHome;
  for (const close of cleanup.splice(0).reverse()) close();
});

const pr = 42, id = "bugs:off-by-one", base = "origin/main";

function reclassifiedThread() {
  const scratch = reviewScratch(cleanup);
  process.env.AGENTHUB_HOME = scratch("review-replay-home-");
  const { dir, head, git } = reviewBriefFixture(scratch, "packet");
  const packetFor = (sha: string) => buildPacket(dir, { kind: "range", base, head: sha, pr });
  const bundle = packetFor(head);
  appendPacketEvent(dir, bundle, packetSettings(dir, bundle));
  const reviewed = (sha: string) => packetFor(sha).packet.units.map(unit => unit.path);
  const report = (origin: "introduced" | "pre_existing", severity: "blocking" | "advisory") => recordReview(dir, {
    v: 1, packet: { id: bundle.packet.id, subject: { head, pr } },
    reviewer: { id: "kimi", modelFamily: "kimi", model: "fixture", started: "self", sameFamilyFallback: false, implementer: "codex" },
    coverage: { reviewed: reviewed(head), skipped: [] }, verdict: "changes_requested", call: { ok: true },
    findings: [
      { id, term: "bugs", severity, origin, disposition: "open", text: "One extra iteration." },
      // A rejection must include a blocking severity. Unrelated pre-existing debt never obliges an approval.
      { id: "bugs:prior-debt", term: "bugs", severity: "blocking", origin: "pre_existing", disposition: "open", text: "Existing debt." },
    ],
  }, { label: "fixture", implementer: "codex" });
  const next = () => {
    git("checkout", "-q", "work");
    writeFileSync(join(dir, "src/b.ts"), "export const b = 5;\n");
    git("commit", "-qam", "address review");
    const sha = git("rev-parse", "HEAD");
    git("checkout", "-q", "main");
    return sha;
  };
  const approval = (sha: string): HubReviewRecord => ({
    task: 7, head: sha, pr, reviewer: "claude", family: "claude", implementer: "codex", implementerFamily: "codex",
    verdict: "approved", findings: [], unmet: [], coverage: { reviewed: reviewed(sha) }, person: false,
  });
  return { dir, head, report, next, approval, target: { cwd: dir, base, privatePath: () => false } };
}

for (const kind of ["pre_existing", "advisory"] as const) for (const advance of [false, true]) {
  test(`#2315 open blocker reported as ${kind} still needs evidence at the ${advance ? "new" : "same"} head`, () => {
    const f = reclassifiedThread();
    f.report("introduced", "blocking");
    if (kind === "advisory") f.report("introduced", "advisory");
    else f.report("pre_existing", "blocking");
    const approval = f.approval(advance ? f.next() : f.head);
    // Both histories have one known obligation. Check the actual approval before any later settle can mask an omission.
    const record: typeof recordReview = (cwd, raw, options) => {
      const answer = (raw as { findings: { id: string; disposition: string; evidence?: string[] }[] }).findings.find(x => x.id === id);
      if (answer?.disposition !== "fixed" || !answer.evidence?.length) throw new Refusal(id, "supply evidence in the approval");
      return recordReview(cwd, raw, options);
    };
    const submit = () => recordHubReview(approval, { ...f.target, record }, "4.0.0");
    expect(submit().kind).toBe("recorded");
    const ledger = readLedger(f.dir);
    expect(ledger.filter(event => event.type === "resolve")).toHaveLength(0);
    const latest = ledger.findLast(event => event.type === "record");
    expect(latest?.record.findings).toMatchObject([{ id, origin: "introduced", severity: "blocking", disposition: "fixed", evidence: ["hub task 7 review by claude"] }]);
    expect(gateReport(f.dir, { head: approval.head, pr }).ok).toBe(true);
    expect(submit().kind).toBe("unchanged");
    expect(readLedger(f.dir)).toEqual(ledger);
  });
}

test("#2315 a thread resolution before a later advisory keeps the original blocker settled", () => {
  const f = reclassifiedThread();
  f.report("introduced", "blocking");
  resolveFinding(f.dir, id, { head: f.head, pr, as: "fixed", person: false, evidence: ["covered by the boundary test"] });
  f.report("introduced", "advisory");
  expect(recordHubReview(f.approval(f.next()), f.target, "4.0.0").kind).toBe("recorded");
  const ledger = readLedger(f.dir);
  expect(ledger.findLast(event => event.type === "record")?.record.findings).toEqual([]);
  expect(ledger.filter(event => event.type === "resolve")).toHaveLength(1);
});

test("#2315 a resolution delegated for a prior record cannot answer the next approval", () => {
  const f = reclassifiedThread();
  f.report("introduced", "blocking");
  const prior = readLedger(f.dir).findLast(event => event.type === "record")!;
  // The installed contract-2 writer predates delegation. Seed that later event only in this isolated fixture.
  const event = {
    v: 1, type: "resolve", at: new Date().toISOString(), head: f.head, pr, finding: id, as: "fixed", by: "agent",
    delegation: { instruction: "fixture", digest: "a".repeat(64), project: "fixture", revision: f.head, record: prior.id },
  };
  appendFileSync(ledgerPath(f.dir), JSON.stringify(event) + "\n");
  const approval = f.approval(f.next());
  expect(recordHubReview(approval, f.target, "4.0.0").kind).toBe("recorded");
  const ledger = readLedger(f.dir);
  expect(ledger.findLast(row => row.type === "record")?.record.findings).toMatchObject([
    { id, disposition: "fixed", evidence: ["hub task 7 review by claude"] },
  ]);
  expect(ledger.filter(row => row.type === "resolve")).toHaveLength(1);
  expect(recordHubReview(approval, f.target, "4.0.0").kind).toBe("unchanged");
  expect(readLedger(f.dir)).toEqual(ledger);
});

for (const kind of ["pre_existing", "advisory"] as const) {
  test(`#2315 person approval settles a blocker still open after ${kind} reclassification once`, () => {
    const f = reclassifiedThread();
    f.report("introduced", "blocking");
    if (kind === "advisory") f.report("introduced", "advisory");
    else f.report("pre_existing", "blocking");
    expect(gateReport(f.dir, { head: f.head, pr }).ok).toBe(false);
    const approval = { ...f.approval(f.head), person: true, reviewer: "user", family: "human" };
    const submit = () => recordHubReview(approval, f.target, "4.0.0");
    expect(submit()).toEqual({ kind: "resolved", count: 1 });
    const ledger = readLedger(f.dir);
    expect(ledger.filter(e => e.type === "record")).toHaveLength(2);
    expect(ledger.filter(e => e.type === "resolve")).toMatchObject([
      { finding: id, pr, head: f.head, by: "person", as: "fixed", evidence: ["hub task 7 review by user"] },
    ]);
    expect(gateReport(f.dir, { head: f.head, pr }).ok).toBe(true);
    expect(submit()).toEqual({ kind: "unchanged" });
    expect(readLedger(f.dir)).toEqual(ledger);
  });
}

for (const advance of [false, true]) {
  test(`#2315 a later resolution overrides the standing answer on a ${advance ? "new" : "same"} head retry`, () => {
    const f = reclassifiedThread();
    f.report("introduced", "blocking");
    const head = advance ? f.next() : f.head;
    const approval = f.approval(head);
    approval.findings = [{ id, pass: "bugs", severity: "important", disposition: "fixed" }];
    const submit = () => recordHubReview(approval, f.target, "4.0.0");
    expect(submit().kind).toBe("recorded");
    for (let round = 0; round < 2; round++) {
      resolveFinding(f.dir, id, { head, pr, as: "false_positive", person: false, evidence: ["later interpretation"] });
      expect(submit()).toEqual({ kind: "resolved", count: 1 });
      const ledger = readLedger(f.dir);
      expect(ledger.at(-1)).toMatchObject({ type: "resolve", finding: id, pr, head, as: "fixed", evidence: ["hub task 7 review by claude"] });
      expect(submit()).toEqual({ kind: "unchanged" });
      expect(readLedger(f.dir)).toEqual(ledger);
    }
  });
}
