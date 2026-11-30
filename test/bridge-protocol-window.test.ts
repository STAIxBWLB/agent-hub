import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/hub/config.ts";
import { configApply, validateRawConfig } from "../src/hub/config-apply.ts";
import { configTier } from "../src/hub/config-tier.ts";
import { editRevisions, planConfigEdit } from "../src/hub/config-edit.ts";
import {
  BRIDGE_PROTOCOL_RELEASES, DEFAULT_BRIDGE_WINDOW, bridgeProtocolWindow, bridgeWindowSettings, negotiateProtocol,
} from "../src/hub/protocol-window.ts";
import { PROTOCOL, PROTOCOL_MIN } from "../src/hub/control-client.ts";

test("the published bridge table includes every stable protocol in the default date window", () => {
  const all = [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17] as const;
  expect(BRIDGE_PROTOCOL_RELEASES.map(([version]) => version)).toEqual([...all]);
  expect(BRIDGE_PROTOCOL_RELEASES.at(-1)?.[0]).toBe(PROTOCOL);
  const now = Date.parse("2026-11-30T12:00:00Z");
  const candidate = bridgeProtocolWindow(DEFAULT_BRIDGE_WINDOW, all[0]!, now);
  for (const v of all) expect(negotiateProtocol(candidate, { v, vMin: v })).toBe(v);
  // The calculation must not be mistaken for production admission.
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
