import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/hub/config.ts";
import { configApply, validateRawConfig } from "../src/hub/config-apply.ts";
import { configTier } from "../src/hub/config-tier.ts";
import { editRevisions, planConfigEdit } from "../src/hub/config-edit.ts";
import {
  BRIDGE_PROTOCOL_RELEASES, DEFAULT_BRIDGE_WINDOW, bridgeProtocolWindow, bridgeWindowSettings, negotiateProtocol,
} from "../src/hub/protocol-window.ts";
import { ControlClient, PROTOCOL, PROTOCOL_MIN } from "../src/hub/control-client.ts";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";
import { realPath } from "../src/hub/project.ts";
import { renderStatus, renderStatusDefault } from "../src/cli/output.ts";

test("the published bridge table includes every stable protocol in the default date window", () => {
  const all = [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17] as const;
  expect(BRIDGE_PROTOCOL_RELEASES.map(([version]) => version)).toEqual([...all]);
  expect(BRIDGE_PROTOCOL_RELEASES.at(-1)?.[0]).toBe(PROTOCOL);
  const now = Date.parse("2026-11-30T12:00:00Z");
  const candidate = bridgeProtocolWindow(DEFAULT_BRIDGE_WINDOW, all[0]!, now);
  for (const v of all) expect(negotiateProtocol(candidate, { v, vMin: v })).toBe(v);
  const promised = bridgeProtocolWindow(DEFAULT_BRIDGE_WINDOW, 16, now);
  for (const v of all.filter(version => version >= promised.vMin)) {
    expect(negotiateProtocol({ v: PROTOCOL, vMin: PROTOCOL_MIN }, { v, vMin: v })).toBe(v);
  }
  // The historical rows below the policy floor do not confer support.
  expect(bridgeProtocolWindow(DEFAULT_BRIDGE_WINDOW, PROTOCOL_MIN, now)).toEqual({ v: 17, vMin: 16 });
});

test("the bridge candidate uses the newest release date and the count independently", () => {
  const oldest = 4, now = Date.parse("2026-11-03T00:00:00Z");
  expect(bridgeProtocolWindow(bridgeWindowSettings({ bridge_window_days: 2, bridge_window_min: 0 }), oldest, now)).toEqual({ v: 17, vMin: 16 });
  expect(bridgeProtocolWindow(bridgeWindowSettings({ bridge_window_days: 2, bridge_window_min: 0 }), oldest, now + 1)).toEqual({ v: 17, vMin: 17 });
  expect(bridgeProtocolWindow(bridgeWindowSettings({ bridge_window_days: 0, bridge_window_min: 3 }), oldest, now)).toEqual({ v: 17, vMin: 14 });
  expect(bridgeProtocolWindow(bridgeWindowSettings({ bridge_window_days: 0, bridge_window_min: 0 }), oldest, now)).toEqual({ v: 17, vMin: 17 });
  expect(bridgeProtocolWindow(bridgeWindowSettings({ bridge_window_days: 365, bridge_window_min: 40 }), 14, now)).toEqual({ v: 17, vMin: 14 });
});

test("bridge window settings validate the closed block and nonnegative whole numbers", () => {
  expect(bridgeWindowSettings(undefined)).toEqual({ bridge_window_days: 90, bridge_window_min: 3 });
  expect(bridgeWindowSettings({ bridge_window_min: 0 })).toEqual({ bridge_window_days: 90, bridge_window_min: 0 });
  for (const bad of [null, [], { floor: 14 }]) expect(() => bridgeWindowSettings(bad)).toThrow("accepts only");
  for (const key of ["bridge_window_days", "bridge_window_min"]) for (const bad of [-1, 1.5, "3", null, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => bridgeWindowSettings({ [key]: bad })).toThrow(`upgrade.${key} must be a nonnegative integer`);
  }
});

test("bridge settings merge across layers, validate at startup and require a tier-two restart", () => {
  const root = mkdtempSync(join(tmpdir(), "ahub-bridge-settings-"));
  try {
    const dir = join(root, ".agenthub");
    mkdirSync(dir);
    writeFileSync(join(dir, "config.json"), JSON.stringify({ upgrade: { bridge_window_days: 45 } }));
    const local = join(dir, "config.local.json");
    writeFileSync(local, JSON.stringify({ upgrade: { bridge_window_min: 1 } }));
    expect(loadConfig(root).upgrade).toEqual({ bridge_window_days: 45, bridge_window_min: 1 });
    for (const key of ["bridge_window_days", "bridge_window_min"]) {
      expect(configTier("config.local.json", ["upgrade", key])).toEqual({ tier: 2 });
      expect(configApply(`upgrade.${key}`)).toMatchObject({ applies: "restart" });
      expect(() => validateRawConfig({ upgrade: { [key]: -1 } })).toThrow(`upgrade.${key}`);
    }
    const preview = planConfigEdit(root, {
      file: "config.local.json", revision: editRevisions(root)["config.local.json"],
      set: [{ path: ["upgrade", "bridge_window_min"], value: 2 }],
    }, (_file, next) => validateRawConfig(JSON.parse(next!)));
    expect(preview).toMatchObject({
      ok: true, diff: [{ path: "upgrade.bridge_window_min", tier: 2, before: 1, after: 2, applies: "restart" }],
    });
    writeFileSync(local, JSON.stringify({ upgrade: { bridge_window_min: "wide" } }));
    expect(() => loadConfig(root)).toThrow("upgrade.bridge_window_min");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const scenario of [
  { label: "default", settings: DEFAULT_BRIDGE_WINDOW, minimum: 16, limited: false },
  { label: "narrowed", settings: { bridge_window_days: 0, bridge_window_min: 0 }, minimum: 17, limited: false },
  { label: "days reduced", settings: { ...DEFAULT_BRIDGE_WINDOW, bridge_window_days: 30 }, minimum: 16, limited: false },
  { label: "days widened", settings: { ...DEFAULT_BRIDGE_WINDOW, bridge_window_days: 365 }, minimum: 16, limited: true },
  { label: "count widened", settings: { ...DEFAULT_BRIDGE_WINDOW, bridge_window_min: 40 }, minimum: 16, limited: true },
  { label: "both widened", settings: { bridge_window_days: 365, bridge_window_min: 40 }, minimum: 16, limited: true },
]) test(`the ${scenario.label} bridge window governs descriptor, welcome and status`, async () => {
  const cwd = realPath(mkdtempSync(join(tmpdir(), "ahub-bridge-admission-")));
  const stateDir = join(cwd, "state");
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined, client: ControlClient | undefined;
  try {
    daemon = await startDaemon({ cwd, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
      config: { ...DEFAULT_CONFIG, upgrade: scenario.settings,
        memory: { ...DEFAULT_CONFIG.memory, enabled: false }, pi: { ...DEFAULT_CONFIG.pi, enabled: false } } });
    const descriptor = JSON.parse(readFileSync(join(stateDir, "status.json"), "utf8"));
    expect(descriptor).toMatchObject({
      protocol: scenario.minimum, protocolMin: scenario.minimum, protocolMax: 17, bridgeProtocolFloorLimited: scenario.limited,
    });
    const token = readFileSync(join(stateDir, "control-token"), "utf8").trim();
    const hello = (version?: unknown) => new Promise<{ protocol?: number; protocolMin?: number; protocolMax?: number; closeCode?: number }>((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${daemon!.port}`);
      const timer = setTimeout(() => { socket.close(); reject(new Error("fixture bridge hello timed out")); }, 1500);
      const finish = (result: Parameters<typeof resolve>[0]) => {
        clearTimeout(timer);
        resolve(result);
        socket.close();
      };
      socket.onopen = () => socket.send(JSON.stringify({ t: "hello", rid: "fixture-hello", token, role: "tools", peer: "claude", v: version }));
      socket.onmessage = event => finish(JSON.parse(String(event.data)));
      socket.onclose = event => finish({ closeCode: event.code });
    });
    if (scenario.label === "default") {
      expect(await hello()).toEqual({ closeCode: 4426 });
      expect(await hello("fixture-malformed-wire-version")).toEqual({ closeCode: 4426 });
      const log = readFileSync(join(stateDir, "hub.log"), "utf8");
      expect(log).toContain("refused tools claude: wire version 1; hub accepts 16–17; update the agent-hub plugin");
      expect(log).toContain("refused tools claude: bridge wire offer invalid; hub accepts 16–17; update the agent-hub plugin");
      expect(log).not.toContain("fixture-malformed-wire-version");
    }
    expect(await hello(15)).toEqual({ closeCode: 4426 });
    if (scenario.minimum === 16) expect(await hello(16)).toMatchObject({ protocol: 16, protocolMin: 16, protocolMax: 17 });
    else {
      expect(await hello(16)).toEqual({ closeCode: 4426 });
      const log = readFileSync(join(stateDir, "hub.log"), "utf8");
      expect(log).toContain("refused tools claude: bridge wire offer 16–16; hub accepts 17–17; check upgrade.bridge_window_days and upgrade.bridge_window_min");
      expect(log).toContain("refused tools claude: bridge wire offer 15–15; hub accepts 17–17; update the agent-hub plugin");
    }
    expect(await hello(17)).toMatchObject({ protocol: 17, protocolMin: scenario.minimum, protocolMax: 17 });

    client = await ControlClient.connect(stateDir, { role: "console", projectRoot: cwd });
    const { status } = await client.request({ t: "status" });
    expect(status).toMatchObject({ protocolMin: scenario.minimum, protocolMax: 17, bridgeProtocolFloorLimited: scenario.limited });
    for (const render of [renderStatusDefault, renderStatus]) {
      const text = render(status).flat().map(span => span.text).join("");
      expect(text).toContain(`${scenario.minimum} to 17`);
      expect(text.includes("settings stop at the implemented floor 16")).toBe(scenario.limited);
    }
  } finally {
    client?.close();
    await daemon?.stop();
    rmSync(cwd, { recursive: true, force: true });
  }
}, 10_000);
