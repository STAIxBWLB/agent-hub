import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/hub/board.ts";
import { ControlClient, DAEMON_FEATURES } from "../src/hub/control-client.ts";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";
import { readRestartSnapshot, writeRestartSnapshot, type RestartSnapshot } from "../src/hub/restart.ts";
import { USER } from "../src/hub/envelope.ts";
import { campaignHash, parseResearchCampaign } from "../src/hub/research-campaign.ts";
import { isolatedHubRoot, seedResearchDraft } from "./helpers/research-recovery.ts";

async function fixture(options: { draft?: boolean; approved?: boolean; dropped?: boolean; files?: Record<string, unknown> } = {}) {
  const { root, stateDir, configDir, dispose } = isolatedHubRoot("ahub-study-recovery-", options.files);
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined, client: ControlClient | undefined;
  const close = async () => {
    try { client?.close(); await daemon?.stop(); }
    finally { dispose(); }
  };
  let expectedResearch: ReturnType<Board["researchIntegrity"]> | undefined, expectedDispatch: ReturnType<Board["researchDispatchIntegrity"]> | undefined;
  try {
    if (options.draft || options.approved) {
      const board = new Board(join(stateDir, "hub.db"));
      try {
        const { parent } = seedResearchDraft(board, root);
        if (options.approved) {
          const activated = board.activateCampaign("rc-000000000001", 1, root, USER, 2, [{ unitId: "discovery", create: { title: "Study unit discovery", class: "implement", signals: [] } }], board.get(parent.id)!.history.length, false, { eligibleOwners: undefined });
          if (options.dropped) board.recordResearchDroppedOffer(activated.bindings[0]!.taskId, "local");
        }
        expectedResearch = board.researchIntegrity();
        expectedDispatch = board.researchDispatchIntegrity();
      } finally { board.close(); }
    }
    daemon = await startDaemon({ cwd: root, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, configWatch: false,
      config: { ...DEFAULT_CONFIG, roster: {}, batch_ms: 0,
        memory: { ...DEFAULT_CONFIG.memory, enabled: false, native: false }, snapshots: { ...DEFAULT_CONFIG.snapshots, enabled: false }, inference: { ...DEFAULT_CONFIG.inference, enabled: false },
        mlx: { ...DEFAULT_CONFIG.mlx, enabled: false }, pi: { ...DEFAULT_CONFIG.pi, enabled: false, auto_start: false }, research: { ...DEFAULT_CONFIG.research, enabled: false },
        task_sweep: { ...DEFAULT_CONFIG.task_sweep, enabled: false }, approvals: { ...DEFAULT_CONFIG.approvals, notify: false } } });
    client = await ControlClient.connect(stateDir, { role: "console", projectRoot: root });
    const status = (await client.request({ t: "status" })).status;
    return { root, configDir, client, status, expectedResearch, expectedDispatch, withoutResearch: status.features.filter((feature: string) => feature !== "research_dispatch"), close };
  } catch (error) { await close(); throw error; }
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const request = (f: Fixture, op: string, targetFeatures?: readonly string[]) => f.client.request({ t: "recovery", op, operationId: "research-capability",
  expectedInstanceId: f.status.instanceId, ...(targetFeatures === undefined ? {} : { targetFeatures }) });
const inspect = async (f: Fixture) => (await f.client.request({ t: "recovery", op: "inspect", expectedInstanceId: f.status.instanceId })).recovery;

test("research_dispatch is advertised but an empty legacy project remains recoverable", async () => {
  expect(DAEMON_FEATURES).toContain("research_dispatch");
  const f = await fixture();
  try { expect(await request(f,"prepare",f.withoutResearch)).toMatchObject({ok:true}); }
  finally { await f.close(); }
},20_000);

test("even a pre-dispatch campaign refuses an older target before prepare, commit or target inspect effects", async () => {
  const f=await fixture({draft:true});
  try {
    expect(f.withoutResearch).toContain("research_records");
    for (const op of ["prepare","commit","inspect"]) {
      expect(await request(f,op,f.withoutResearch)).toMatchObject({ok:false,error:expect.stringContaining("research_dispatch")});
      expect((await inspect(f)).phase).toBeUndefined();
    }
    expect(await request(f,"prepare",f.status.features)).toMatchObject({ok:true});
  } finally { await f.close(); }
},20_000);

test("a persisted dropped study offer is part of the dispatch integrity a real daemon reports for recovery", async () => {
  const plain = await fixture({ approved: true });
  let withoutRow: string;
  try { await request(plain, "prepare", plain.status.features); withoutRow = (await inspect(plain)).integrity.current.researchDispatch.digest; expect(plain.expectedDispatch!.digest).toBe(withoutRow); }
  finally { await plain.close(); }
  const f = await fixture({ approved: true, dropped: true });
  try {
    await request(f, "prepare", f.status.features);
    const current = (await inspect(f)).integrity.current;
    expect(current.researchDispatch).toEqual(f.expectedDispatch);                      // the daemon computed it over the stored row
    expect(current.researchDispatch.digest).not.toBe(withoutRow);                      // and the row changes it
    expect(await request(f, "prepare", f.status.features)).toMatchObject({ ok: true, recovery: { phase: "prepared", integrity: { current: { researchDispatch: f.expectedDispatch } } } });
  } finally { await f.close(); }
}, 30_000);

test("research_dropped_offers is its own recovery label: a stored row refuses a target without it and accepts one with it", async () => {
  expect(DAEMON_FEATURES).toContain("research_dropped_offers");
  const f = await fixture({ approved: true, dropped: true });
  try {
    const withoutLabel = f.status.features.filter((feature: string) => feature !== "research_dropped_offers");
    expect(withoutLabel).toContain("research_dispatch");                              // a main-era target: knows the older floor, not this one
    for (const op of ["prepare", "commit", "inspect"]) {
      expect(await request(f, op, withoutLabel), op).toMatchObject({ ok: false, error: "target lacks research_dropped_offers; persisted study re-offers require a supporting daemon" });
      expect((await inspect(f)).phase).toBeUndefined();                               // refused before any recovery effect
    }
    expect(await request(f, "prepare", f.withoutResearch)).toMatchObject({ ok: false, error: expect.stringContaining("research_dispatch") });   // the older floor still refuses first
    expect(await request(f, "prepare", f.status.features)).toMatchObject({ ok: true, recovery: { phase: "prepared" } });
  } finally { await f.close(); }
}, 30_000);

test("without a stored dropped-offer row a target lacking research_dropped_offers is still accepted", async () => {
  const f = await fixture({ approved: true });
  try {
    const withoutLabel = f.status.features.filter((feature: string) => feature !== "research_dropped_offers");
    expect(await request(f, "prepare", withoutLabel)).toMatchObject({ ok: true });
  } finally { await f.close(); }
}, 30_000);
