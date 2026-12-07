import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Bus } from "../src/hub/bus.ts";
import { DeliveryJournal } from "../src/hub/delivery-journal.ts";
import { newEnvelope, USER, type Envelope } from "../src/hub/envelope.ts";
import { BasePeer } from "../src/hub/peers.ts";
import { ACP_STOPPED_BEFORE_SETTLEMENT } from "../src/hub/delivery-hints.ts";

// #1994 advisory (AREV, PR #1994): `ahub queue resolve` wrote the resolution and the held hint it invalidates in two transactions, so a storage
// failure between them committed the resolution and left the stale hint. A self-held row is used because a plain local row holds the peer
// peer-wide, and the hint only exists where later work can still be delivered.

class HoldPeer extends BasePeer {
  got: Envelope[] = [];
  async deliver(envs: Envelope[]) { this.got.push(...envs); }
  async start() { this.setState("idle"); }
  async stop() { this.setState("offline"); }
}

function rig() {
  const dir = mkdtempSync(join(tmpdir(), "ahub-resolve-1994-"));
  const journal = new DeliveryJournal({ file: join(dir, "hub.db"), projectRoot: dir, projectId: "resolve", instanceId: "t" });
  const original = newEnvelope(USER, "held body", { to: ["kimi"] });
  journal.createDelivery({ id: "held", peer: "kimi", state: "needs_review", createdAt: original.ts, originals: [original], out: [], reason: ACP_STOPPED_BEFORE_SETTLEMENT, holdsSelf: true });
  const bus = new Bus({ batchMs: 0, journal }), peer = new HoldPeer("kimi");
  const preface = (): string => (bus as unknown as { prefaces: Map<string, { body: string }> }).prefaces.get("kimi")?.body ?? "";
  return {
    journal, bus, peer, preface,
    open: async () => { bus.add(peer); await peer.start(); (bus as unknown as { prefaceHeld(peer: string): void }).prefaceHeld("kimi"); },
    done: () => { bus.closeJournal(); rmSync(dir, { recursive: true, force: true }); },
  };
}

test("#1994 the resolution and the held hint it invalidates are one transaction", async () => {
  const r = rig();
  await r.open();
  try {
    expect(r.preface()).toContain("Held hub deliveries: 1"); // the pending hint names the row a resolve is about to settle
    const persist = r.journal.persistBus.bind(r.journal);
    const writes: number[] = [];
    r.journal.persistBus = (...args) => { writes.push(Date.now()); return persist(...args); };
    r.bus.resolveDelivery("held", r.journal.get("held")!.revision, "discard", "the person settled it");
    expect(writes).toHaveLength(1); // one write: two would leave the resolution committed if the hint write failed
    expect(r.journal.resolution("held")?.action).toBe("discard");
    expect(r.preface()).not.toContain("Held hub deliveries"); // and the hint that invalidated it is gone with it
  } finally { r.done(); }
});

test("#1994 a storage failure in that one write rolls back the resolution and leaves the pending hint", async () => {
  const r = rig();
  await r.open();
  try {
    r.journal.persistBus = () => { throw new Error("fixture storage failure"); };
    expect(() => r.bus.resolveDelivery("held", r.journal.get("held")!.revision, "discard", "the person settled it")).toThrow("delivery journal unavailable");
    // Neither write is visible: the row carries no resolution, and the hint still names the row it named before.
    r.journal.persistBus = r.journal.persistBus.bind(r.journal);
    expect(r.journal.resolution("held")).toBeUndefined();
    expect(r.journal.get("held")?.state).toBe("needs_review");
    expect(r.preface()).toContain("Held hub deliveries: 1");
  } finally { r.done(); }
});

for (const failWrite of [false, true]) {
  test(`a surviving held hint does not consume pending outcomes before commit (failure: ${failWrite})`, async () => {
    const r = rig();
    const peer = "kimi";
    const remaining = newEnvelope(USER, "another held original", { to: [peer] });
    r.journal.createDelivery({
      id: "remaining", peer, state: "needs_review", createdAt: remaining.ts,
      originals: [remaining], out: [], holdsSelf: true,
    });
    await r.open();

    const original = newEnvelope(USER, "queued audit original", { to: [peer] });
    const audit = { id: "pending-audit", peer, state: "discarded" as const, createdAt: original.ts, originals: [original], out: [] };
    const pending = (r.bus as unknown as { pendingOutcomes: (typeof audit)[] }).pendingOutcomes;
    const persist = r.journal.persistBus.bind(r.journal);
    const transaction = r.journal.transaction.bind(r.journal);
    try {
      const before = r.preface();
      expect(before).toContain("Held hub deliveries: 2");
      pending.push(audit);
      let writes = 0;
      r.journal.persistBus = (...args) => {
        writes++;
        return persist(...args);
      };
      if (failWrite) {
        let outermost = true;
        r.journal.transaction = run => transaction(() => {
          const outer = outermost;
          outermost = false;
          const result = run();
          if (outer) throw new Error("fixture outer transaction failure");
          return result;
        });
      }

      const resolve = () => r.bus.resolveDelivery("held", r.journal.get("held")!.revision, "discard", "operator dismissed hold");
      if (failWrite) {
        expect(resolve).toThrow("fixture outer transaction failure");
        expect(r.journal.resolution("held")).toBeUndefined();
        expect(r.preface()).toBe(before);
        expect(r.journal.get(audit.id)).toBeUndefined();
        expect(pending).toEqual([audit]);
      } else {
        resolve();
        expect(r.journal.resolution("held")?.action).toBe("discard");
        expect(r.preface()).toContain("Held hub deliveries: 1");
        expect(r.journal.get(audit.id)?.state).toBe("discarded");
        expect(pending).toEqual([]);
      }
      expect(writes).toBe(1);
    } finally {
      r.journal.transaction = transaction;
      r.journal.persistBus = persist;
      r.done();
    }
  });
}
