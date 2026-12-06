import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Bus } from "../src/hub/bus.ts";
import { DeliveryJournal } from "../src/hub/delivery-journal.ts";
import { newEnvelope, USER, type Envelope } from "../src/hub/envelope.ts";
import { BasePeer } from "../src/hub/peers.ts";
import { AcpPeer } from "../src/adapters/acp.ts";
import { REVIEWER_FALLBACK_UNCONFIRMED } from "../src/adapters/reviewer-print.ts";
import { ACP_STOPPED_BEFORE_SETTLEMENT } from "../src/hub/delivery-hints.ts";
import { SupervisionFeed, holdNoticeDelivery, type SupervisionNotice } from "../src/hub/supervision.ts";

// #1946: a local needs_review row left by an ACP session stop holds only itself; every other local needs_review row holds the peer as before.
class HoldPeer extends BasePeer {
  got: Envelope[] = [];
  async deliver(envs: Envelope[]) { this.got.push(...envs); }
  async start() { this.setState("idle"); }
  async stop() { this.setState("offline"); }
}
const settle = () => new Promise(resolve => setTimeout(resolve, 30));
async function rig(original: Envelope, reason = ACP_STOPPED_BEFORE_SETTLEMENT, holdsSelf = true) {
  const dir = mkdtempSync(join(tmpdir(), "ahub-hold-1946-"));
  const journal = new DeliveryJournal({ file: join(dir, "hub.db"), projectRoot: dir, projectId: "hold", instanceId: "t" });
  const held = journal.createDelivery({ id: "held", peer: "kimi", state: "needs_review", createdAt: original.ts, originals: [original], out: [], reason, ...(holdsSelf ? { holdsSelf: true as const } : {}) });
  const bus = new Bus({ batchMs: 0, journal }), peer = new HoldPeer("kimi"); bus.add(peer); await peer.start();
  return { bus, peer, journal, held, done: () => { bus.closeJournal(); rmSync(dir, { recursive: true, force: true }); } };
}

test("AC1 an ACP-stopped local needs_review row holds only itself: later work delivers, the held row is unchanged and never replayed", async () => {
  const r = await rig(newEnvelope(USER, "uncertain original", { to: ["kimi"] }));
  try {
    const later = newEnvelope(USER, "later work", { to: ["kimi"] });
    r.bus.publish(later); await settle();
    expect(r.peer.got.filter(e => e.kind !== "presence").map(e => e.id)).toEqual([later.id]); // plus the one held hint of the restored row
    expect(r.journal.get("held")).toEqual(r.held);
    expect(r.bus.queueSummary("kimi")).toEqual({ needsReview: 1 });
  } finally { r.done(); }
});

test("AC2 a local row carrying an invocation still holds the peer", async () => {
  const r = await rig(newEnvelope(USER, "invoke", { to: ["kimi"], kind: "invocation" }));
  try {
    r.bus.publish(newEnvelope(USER, "later work", { to: ["kimi"] })); await settle();
    expect(r.peer.got).toEqual([]);
    expect(r.bus.queueSummary("kimi").heldBy).toBe("held");
  } finally { r.done(); }
});

test("AC2b a plain local row with another reason (turn aborted, accepted-settle timeout) still holds the peer", async () => {
  for (const reason of ["turn aborted", "accepted delivery settlement timed out", "adapter failure", ACP_STOPPED_BEFORE_SETTLEMENT]) { // the exact ACP text without the host mark is just text
    const r = await rig(newEnvelope(USER, "plain", { to: ["kimi"] }), reason, false);
    try {
      r.bus.publish(newEnvelope(USER, "later work", { to: ["kimi"] })); await settle();
      expect(r.peer.got).toEqual([]);
      expect(r.bus.queueSummary("kimi").heldBy).toBe("held");
    } finally { r.done(); }
  }
});

function feed() {
  let now = 1_000;
  const notices: SupervisionNotice[] = [];
  const f = new SupervisionFeed({ conductor: () => "claude", scope: () => "own", tasks: () => [], isPrivate: () => false, publicTitle: () => "", now: () => now, emit: n => { notices.push(n); return true; } });
  return { f, notices, tick: (ms: number) => { now += ms; } };
}

test("AC4 the hold notice tells the conductor it may run the command, repeats once after hold_notice_ms, and an invocation row stays person-only", () => {
  const { f, notices, tick } = feed();
  const cmd = "cd /x && ahub queue resolve held --revision 1 --action retry";
  expect(f.needsReview("kimi", "held", cmd, { afterMs: 5000 })).toBe(true);
  expect(notices[0]!.body).toContain("you, the conductor, may run this command exactly as printed");
  expect(notices[0]!.body).toContain(cmd);
  tick(4000); expect(f.needsReview("kimi", "held", cmd, { afterMs: 5000 })).toBe(false);
  tick(2000); expect(f.needsReview("kimi", "held", cmd, { afterMs: 5000 })).toBe(true);
  expect(notices[1]!.body).toContain("still unresolved");
  expect(notices[0]!.key).not.toEndWith(":repeat"); expect(notices[1]!.key).toEndWith(":repeat");
  expect(holdNoticeDelivery(notices[0]!.key)).toBe("held"); expect(holdNoticeDelivery(notices[1]!.key)).toBe("held"); // the repeat gets the same staleness check
  tick(60_000); expect(f.needsReview("kimi", "held", cmd, { afterMs: 5000 })).toBe(false);
  expect(notices).toHaveLength(2);
  expect(f.needsReview("kimi", "inv", cmd, { personOnly: true, afterMs: 5000 })).toBe(true);
  expect(notices[2]!.body).toContain("person-only");
  expect(f.needsReview("kimi", "wide", cmd)).toBe(true); // no options: the notice a peer-wide hold always had
  expect(notices[3]!.body).toContain("give the person this command exactly as printed");
  tick(10_000_000); expect(f.needsReview("kimi", "wide", cmd)).toBe(false);
});

test("AC3 a delivery receipt that ends needs_review lets later work through and the next delivery carries the bounded, body-free held hint", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-hold-1946-hint-"));
  const journal = new DeliveryJournal({ file: join(dir, "hub.db"), projectRoot: dir, projectId: "hold", instanceId: "h" });
  const bus = new Bus({ batchMs: 0, journal }), peer = new HoldPeer("kimi"); bus.add(peer); await peer.start();
  try {
    const first = newEnvelope(USER, "SECRET ORIGINAL BODY", { to: ["kimi"] });
    bus.publish(first); await settle();
    const row = journal.list("kimi")[0]!;
    bus.deliveryReceipt("kimi", { id: row.id, state: "needs_review", reason: ACP_STOPPED_BEFORE_SETTLEMENT, holdsSelf: true }); await settle();
    expect(journal.get(row.id)?.state).toBe("needs_review");
    const later = newEnvelope(USER, "later work", { to: ["kimi"] });
    bus.publish(later); await settle();
    const delivered = peer.got.filter(e => e.id !== first.id);
    expect(delivered.map(e => e.id)).toContain(later.id);
    const hint = delivered.find(e => e.kind === "presence");
    expect(hint?.body).toContain(row.id);
    expect(JSON.stringify(delivered)).not.toContain("SECRET ORIGINAL BODY");
  } finally { bus.closeJournal(); rmSync(dir, { recursive: true, force: true }); }
});

test("#804 exception: an unconfirmed reviewer-fallback row keeps the peer-wide hold, an ACP-stopped row does not", async () => {
  const fallback = await rig(newEnvelope(USER, "review request", { to: ["kimi"], kind: "review" }), `${REVIEWER_FALLBACK_UNCONFIRMED}no verdict recorded for task #1`, false);
  try {
    fallback.bus.publish(newEnvelope(USER, "next request", { to: ["kimi"] })); await settle();
    expect(fallback.peer.got).toEqual([]);
    expect(fallback.bus.queueSummary("kimi").heldBy).toBe("held");
  } finally { fallback.done(); }
  const plain = await rig(newEnvelope(USER, "review request", { to: ["kimi"], kind: "review" }));
  try {
    const next = newEnvelope(USER, "next request", { to: ["kimi"] });
    plain.bus.publish(next); await settle();
    expect(plain.peer.got.filter(e => e.kind !== "presence").map(e => e.id)).toEqual([next.id]);
    expect(plain.bus.queueSummary("kimi").heldBy).toBeUndefined();
  } finally { plain.done(); }
});

test("AC3 a plain needs_review row restored from the journal gets the held hint on the first delivery after the peer attaches", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-hold-1946-restored-"));
  const options = { file: join(dir, "hub.db"), projectRoot: dir, projectId: "hold", instanceId: "r" };
  const first = new DeliveryJournal(options);
  const row = first.createDelivery({ id: "old-held", peer: "kimi", state: "needs_review", createdAt: Date.now() - 60_000, originals: [newEnvelope(USER, "SECRET OLD BODY", { to: ["kimi"] })], out: [], reason: ACP_STOPPED_BEFORE_SETTLEMENT, holdsSelf: true });
  first.close();
  const bus = new Bus({ batchMs: 0, journal: new DeliveryJournal(options) }), peer = new HoldPeer("kimi"); bus.add(peer); await peer.start();
  try {
    const later = newEnvelope(USER, "later work", { to: ["kimi"] });
    bus.publish(later); await settle();
    expect(peer.got.map(e => e.id)).toContain(later.id);
    const hint = peer.got.find(e => e.kind === "presence");
    expect(hint?.body).toContain(row.id);
    expect(JSON.stringify(peer.got)).not.toContain("SECRET OLD BODY");
  } finally { bus.closeJournal(); rmSync(dir, { recursive: true, force: true }); }
});

test("AC3 a controlled restore() also names a self-held row on the first delivery, and a second preface leaves exactly one hint", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-hold-1946-controlled-"));
  const options = { file: join(dir, "hub.db"), projectRoot: dir, projectId: "hold", instanceId: "c" };
  const journal = new DeliveryJournal(options);
  const bus = new Bus({ batchMs: 0, journal });
  const row = journal.createDelivery({ id: "ctl-held", peer: "kimi", state: "needs_review", createdAt: Date.now() - 60_000, originals: [newEnvelope(USER, "SECRET CTL BODY", { to: ["kimi"] })], out: [], reason: ACP_STOPPED_BEFORE_SETTLEMENT, holdsSelf: true });
  bus.restore(bus.snapshot(false));
  const peer = new HoldPeer("kimi"); bus.add(peer); await peer.start();
  try {
    (bus as unknown as { prefaceHeld(peer: string): void }).prefaceHeld("kimi"); // a reattach before the next delivery
    (bus as unknown as { prefaceHeld(peer: string): void }).prefaceHeld("kimi");
    const later = newEnvelope(USER, "later work", { to: ["kimi"] });
    bus.publish(later); await settle();
    expect(peer.got.map(e => e.id)).toContain(later.id);
    const hints = peer.got.filter(e => e.kind === "presence").map(e => e.body).join("\n\n");
    expect(hints).toContain(row.id);
    expect(hints.match(/Held hub deliveries:/g)).toHaveLength(1);
    expect(hints.split(row.id).length - 1).toBe(1);
    expect(JSON.stringify(peer.got)).not.toContain("SECRET CTL BODY");
  } finally { bus.closeJournal(); rmSync(dir, { recursive: true, force: true }); }
});

test("a receipt that only carries the ACP stop text keeps the peer-wide hold: a channel receipt or an ACP prompt error cannot lift the fence", async () => {
  for (const failureCause of [undefined, "push error", "adapter refused"] as const) {
    const dir = mkdtempSync(join(tmpdir(), "ahub-hold-1946-spoof-"));
    const journal = new DeliveryJournal({ file: join(dir, "hub.db"), projectRoot: dir, projectId: "hold", instanceId: "s" });
    const bus = new Bus({ batchMs: 0, journal }), peer = new HoldPeer("kimi"); bus.add(peer); await peer.start();
    try {
      bus.publish(newEnvelope(USER, "first", { to: ["kimi"] })); await settle();
      const row = journal.list("kimi")[0]!;
      bus.deliveryReceipt("kimi", { id: row.id, state: "needs_review", reason: ACP_STOPPED_BEFORE_SETTLEMENT, ...(failureCause ? { failureCause } : {}) }); await settle();
      expect(journal.get(row.id)?.holdsSelf).toBeUndefined();
      const later = newEnvelope(USER, "later work", { to: ["kimi"] });
      bus.publish(later); await settle();
      expect(peer.got.map(e => e.id)).not.toContain(later.id);
      expect(bus.queueSummary("kimi").heldBy).toBe(row.id);
    } finally { bus.closeJournal(); rmSync(dir, { recursive: true, force: true }); }
  }
});

test("a real AcpPeer.stop() mid-turn leaves a row that holds only itself, and the mark survives a journal reopen", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-hold-1946-acp-"));
  const options = { file: join(dir, "hub.db"), projectRoot: dir, projectId: "hold", instanceId: "a" };
  const journal = new DeliveryJournal(options);
  const bus = new Bus({ batchMs: 0, journal }), acp = new AcpPeer("kimi", { cmd: ["bun", join(import.meta.dir, "fakes/acp-server.ts")], cwd: process.cwd(), env: { FAKE_ACP_DELAY_MS: "5000" } });
  bus.add(acp); await acp.start();
  try {
    bus.publish(newEnvelope(USER, "slow work", { to: ["kimi"] }));
    for (let i = 0; i < 100 && acp.state !== "busy"; i++) await new Promise(resolve => setTimeout(resolve, 20));
    expect(acp.state).toBe("busy");
    await acp.stop();
    const row = journal.list("kimi").find(r => r.state === "needs_review")!;
    expect(row).toBeDefined();
    expect(row.reason).toBe(ACP_STOPPED_BEFORE_SETTLEMENT);
    expect(row.holdsSelf).toBe(true);
    expect(bus.queueSummary("kimi").heldBy).toBeUndefined();
    const reopened = new DeliveryJournal(options);
    expect(reopened.get(row.id)?.holdsSelf).toBe(true);
    reopened.close();
  } finally { bus.closeJournal(); rmSync(dir, { recursive: true, force: true }); }
});

class SteerAcp extends AcpPeer {
  adopt(env: Envelope, deliveryId: string) { this.adoptIntoTurn(this.currentTurn(), [env], deliveryId); }
}

test("an unrequested AcpPeer.stop() marks the main row and an accepted steer, and later work is not held", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-hold-1946-steer-"));
  const journal = new DeliveryJournal({ file: join(dir, "hub.db"), projectRoot: dir, projectId: "hold", instanceId: "t" });
  const bus = new Bus({ batchMs: 0, journal }), acp = new SteerAcp("kimi", { cmd: ["bun", join(import.meta.dir, "fakes/acp-server.ts")], cwd: process.cwd(), env: { FAKE_ACP_DELAY_MS: "5000" } });
  bus.add(acp); await acp.start();
  try {
    bus.publish(newEnvelope(USER, "slow work", { to: ["kimi"] }));
    for (let i = 0; i < 100 && acp.state !== "busy"; i++) await new Promise(resolve => setTimeout(resolve, 20));
    expect(acp.state).toBe("busy");
    const steer = newEnvelope(USER, "steer me", { to: ["kimi"] });
    const steerRow = journal.createDelivery({ id: "steer-row", peer: "kimi", state: "dispatching", createdAt: Date.now(), originals: [steer], out: [] });
    (bus as unknown as { activeDeliveries: Map<string, string> }).activeDeliveries.set(steerRow.id, "kimi");
    acp.adopt(steer, steerRow.id);
    expect(journal.get(steerRow.id)?.state).toBe("accepted");
    await acp.stop();
    const rows = journal.list("kimi").filter(r => r.state === "needs_review");
    expect(rows).toHaveLength(2);
    expect(rows.every(r => r.holdsSelf === true)).toBe(true);
    expect(bus.queueSummary("kimi").heldBy).toBeUndefined();
  } finally { bus.closeJournal(); rmSync(dir, { recursive: true, force: true }); }
});

test("a held row resolved before the next delivery is gone from the pending held hint", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-hold-1946-resolved-"));
  const journal = new DeliveryJournal({ file: join(dir, "hub.db"), projectRoot: dir, projectId: "hold", instanceId: "h" });
  const bus = new Bus({ batchMs: 0, journal }), peer = new HoldPeer("kimi"); bus.add(peer); await peer.start();
  try {
    bus.publish(newEnvelope(USER, "SECRET ORIGINAL BODY", { to: ["kimi"] })); await settle();
    const row = journal.list("kimi")[0]!;
    bus.deliveryReceipt("kimi", { id: row.id, state: "needs_review", reason: ACP_STOPPED_BEFORE_SETTLEMENT, holdsSelf: true }); await settle();
    bus.resolveDelivery(row.id, journal.get(row.id)!.revision, "discard", "operator settled it"); await settle();
    const before = peer.got.length;
    const later = newEnvelope(USER, "later work", { to: ["kimi"] });
    bus.publish(later); await settle();
    const delivered = peer.got.slice(before);
    expect(delivered.map(e => e.id)).toContain(later.id);
    expect(JSON.stringify(delivered)).not.toContain(row.id);
  } finally { bus.closeJournal(); rmSync(dir, { recursive: true, force: true }); }
});

test("holdNoticeDelivery reads the delivery id after a peer id that contains a colon (delivery ids are UUIDs, never colons)", () => {
  expect(holdNoticeDelivery("x:hold:claude:work:row-1")).toBe("row-1");
  expect(holdNoticeDelivery("x:hold:claude:work:row-1:repeat")).toBe("row-1");
  expect(holdNoticeDelivery("x:hold:kimi:a-b:c")).toBe("c");
});

test("a resolved held row stays out of the held hint after a hub restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-hold-1946-restart-"));
  const options = { file: join(dir, "hub.db"), projectRoot: dir, projectId: "hold", instanceId: "h" };
  let bus = new Bus({ batchMs: 0, journal: new DeliveryJournal(options) }), peer = new HoldPeer("kimi"); bus.add(peer); await peer.start();
  try {
    bus.publish(newEnvelope(USER, "SECRET ORIGINAL BODY", { to: ["kimi"] })); await settle();
    const row = bus.queueList("kimi", true)[0]!;
    bus.deliveryReceipt("kimi", { id: row.id, state: "needs_review", reason: ACP_STOPPED_BEFORE_SETTLEMENT, holdsSelf: true }); await settle();
    bus.resolveDelivery(row.id, bus.queueList("kimi", true).find(r => r.id === row.id)!.revision, "discard", "operator settled it");
    bus.closeJournal();
    bus = new Bus({ batchMs: 0, journal: new DeliveryJournal(options) }); peer = new HoldPeer("kimi"); bus.add(peer); await peer.start();
    const later = newEnvelope(USER, "later work", { to: ["kimi"] });
    bus.publish(later); await settle();
    expect(peer.got.map(e => e.id)).toContain(later.id);
    expect(JSON.stringify(peer.got)).not.toContain(row.id);
  } finally { bus.closeJournal(); rmSync(dir, { recursive: true, force: true }); }
});
