import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realPath } from "../src/hub/project.ts";
import { startDaemon, DEFAULT_CONFIG } from "../src/hub/daemon.ts";
import { ControlClient } from "../src/hub/control-client.ts";
import { startHookNotice, type StartHookReading } from "../src/cli/launch-check.ts";

// #1798 T3: the display-only `thisLaunch` field on a tools connection's plain `status`. It labels a start-hook notice and decides nothing.
async function until(check: () => boolean, tries = 400) {
  for (let i = 0; i < tries && !check(); i++) await Bun.sleep(5);
  expect(check()).toBe(true);
}
const config = { ...DEFAULT_CONFIG, batch_ms: 0, memory: { ...DEFAULT_CONFIG.memory, enabled: false }, inference: { ...DEFAULT_CONFIG.inference, enabled: false } };

async function rig() {
  const dir = realPath(mkdtempSync(join(tmpdir(), "ahub-launch-check-")));
  const daemon = await startDaemon({ cwd: dir, stateDir: dir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0, config });
  const open: ControlClient[] = [];
  const keep = (client: ControlClient) => { open.push(client); return client; };
  return { dir, daemon, keep, close: async () => { for (const client of open) client.close(); await daemon.stop(); rmSync(dir, { recursive: true, force: true }); } };
}
const channel = (f: Awaited<ReturnType<typeof rig>>, launchId?: string, extra: Record<string, unknown> = {}) =>
  ControlClient.connect(f.dir, { role: "peer", peer: "claude", channel: true, ...(launchId ? { launchId } : {}), ...extra }).then(f.keep);
const hook = (f: Awaited<ReturnType<typeof rig>>, launchId?: string, extra: Record<string, unknown> = {}) =>
  ControlClient.connect(f.dir, { role: "tools", peer: "claude", ...(launchId ? { launchId } : {}), ...extra }).then(f.keep);
const status = async (client: ControlClient) => (await client.request({ t: "status" })).status;

test("thisLaunch is true only for the launch the peer's current channel socket attached with (a, b)", async () => {
  const f = await rig();
  try {
    await channel(f, "launch-one");
    await until(() => f.daemon.bus.peers.get("claude")?.state === "idle");
    const same = await status(await hook(f, "launch-one"));
    expect(same.thisLaunch).toBe(true);
    expect(same.hubCheck.peers.find((row: { id: string }) => row.id === "claude").observed).toBeDefined();
    // (b) an earlier launch is still attached; a hook of a new launch must not be told it is the same session.
    const other = await status(await hook(f, "launch-two"));
    expect(other.thisLaunch).toBe(false);
    // The comparison is the launch id, not "attached": the row itself is the same for both requesters.
    expect(other.hubCheck).toEqual(same.hubCheck);
  } finally { await f.close(); }
});

test("a new launch that attaches while the hook waits ends as verified (c)", async () => {
  const f = await rig();
  try {
    await channel(f, "launch-old");
    await until(() => f.daemon.bus.peers.get("claude")?.state === "idle");
    const hookClient = await hook(f, "launch-new");
    expect((await status(hookClient)).thisLaunch).toBe(false);
    await channel(f, "launch-new");
    await until(() => f.daemon.bus.peers.get("claude")?.state === "idle");
    await Bun.sleep(50);
    expect((await status(hookClient)).thisLaunch).toBe(true);
  } finally { await f.close(); }
});

test("a tools-only link with the same launch id keeps the row's warning (d)", async () => {
  const f = await rig();
  try {
    await channel(f, "launch-tools-only", { channel: false });
    await until(() => f.daemon.bus.peers.get("claude")?.state === "idle");
    const reading = await status(await hook(f, "launch-tools-only"));
    expect(reading.thisLaunch).toBe(true);
    const row = reading.hubCheck.peers.find((item: { id: string }) => item.id === "claude");
    expect(row.ok).toBe(false);
    const read = async (): Promise<StartHookReading> => ({ hubCheck: reading.hubCheck, thisLaunch: reading.thisLaunch });
    const notice = await startHookNotice("claude", read, "matched", 200);
    expect(notice.ok).toBe(false);
    expect(notice.line).toContain("⚠");
    expect(notice.line).not.toContain("✓");
  } finally { await f.close(); }
});

test("the field is absent for every requester that is not a tools connection of its own named peer (e)", async () => {
  const f = await rig();
  try {
    await channel(f, "launch-one");
    await until(() => f.daemon.bus.peers.get("claude")?.state === "idle");
    // no launch id
    expect("thisLaunch" in await status(await hook(f))).toBe(false);
    // a console connection
    expect("thisLaunch" in await status(f.keep(await ControlClient.connect(f.dir, { role: "console" })))).toBe(false);
    // a minted session: a tools hello that names the peer with a session id is not the peer's current session
    const minted = await hook(f, "launch-one", { session: "side-session" });
    expect("thisLaunch" in await status(minted)).toBe(false);
    // a standby: a second channel socket for the same peer holds a launch id but is not the current socket
    const standby = await channel(f, "launch-standby", { retainStandby: true });
    expect(standby).toBeDefined();
    const standbyReading = await status(await hook(f, "launch-standby"));
    expect(standbyReading.thisLaunch).not.toBe(true);
  } finally { await f.close(); }
});

test("no launch id appears in a status reply or the status file, and hubCheck is the same for every requester (f)", async () => {
  const f = await rig();
  try {
    const canary = "canary-launch-id-1798";
    await channel(f, canary);
    await until(() => f.daemon.bus.peers.get("claude")?.state === "idle");
    const asHook = await status(await hook(f, canary));
    const asConsole = await status(f.keep(await ControlClient.connect(f.dir, { role: "console" })));
    expect(JSON.stringify(asHook)).not.toContain(canary);
    expect(JSON.stringify(asConsole)).not.toContain(canary);
    expect(readFileSync(join(f.dir, "status.json"), "utf8")).not.toContain(canary);
    expect(asHook.hubCheck).toEqual(asConsole.hubCheck);
  } finally { await f.close(); }
});

test("a status read records no native session, turn or facts (display only)", async () => {
  const f = await rig();
  try {
    await channel(f, "launch-one");
    await until(() => f.daemon.bus.peers.get("claude")?.state === "idle");
    const before = existsSync(join(f.dir, "claude-session.json"));
    await status(await hook(f, "launch-one"));
    expect(existsSync(join(f.dir, "claude-session.json"))).toBe(before);
    expect(f.daemon.bus.stateOf("claude")).toBe("idle");
  } finally { await f.close(); }
});

test("a reading without the field is never reported as OK (g)", async () => {
  const f = await rig();
  try {
    await channel(f, "launch-one");
    await until(() => f.daemon.bus.peers.get("claude")?.state === "idle");
    const reading = await status(await hook(f, "launch-one"));
    const older: StartHookReading = { hubCheck: reading.hubCheck }; // an older hub sends no thisLaunch
    const notice = await startHookNotice("claude", async () => older, "matched", 200);
    expect(notice.ok).toBe(false);
    expect(notice.line).toContain("could not be verified");
    expect(notice.line).not.toContain("✓");
  } finally { await f.close(); }
});
