import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { effectivePermission, type EffectivePermissionInput } from "../src/hub/permission-mode.ts";
import { permissionLine } from "../src/cli/status-lines.ts";
import { definitionOf } from "../src/adapters/registry.ts";

const builtin = (id: string) => definitionOf(id)!;
const at = (id: string, input: Omit<EffectivePermissionInput, "peer" | "definition"> = {}) =>
  effectivePermission({ peer: id, definition: builtin(id), ...input });

// An external ACP module: it declares its own native mode map and, optionally, its own grant text.
const external = (permission: { genericAcp?: { modes?: Record<string, string> }; grants?: Record<string, string>; unmanaged?: string }) =>
  ({ permission, trust: { onPrem: false, hubSandboxed: false } });

test("#2339 AC1: a declared mode shows the declaration's own text, its native map and the declared sandbox", () => {
  expect(at("qwen", { form: "headless", mode: "ask" })).toMatchObject({
    mode: "ask", source: "permission.grants.ask", sandbox: "none", text: builtin("qwen").permission.grants!.ask, unattended: false,
  });
  expect(at("qwen", { form: "headless", mode: "never-ask" })).toMatchObject({ mode: "never-ask", text: "Qwen yolo approves every tool; NO hub sandbox" });
  expect(at("qwen", { form: "headless", mode: "ask-when-needed" })).toMatchObject({ mode: "ask-when-needed", text: "Qwen auto-edit approves file edits; shell commands ask; NO hub sandbox" });
  // A non-Qwen control: Pi declares the hub sandbox, so the boundary comes from its own trust field.
  expect(at("pi", { form: "headless", mode: "never-ask" })).toMatchObject({ mode: "never-ask", sandbox: "hub", source: "permission.grants.never-ask" });
  // Codex maps nothing natively and declares its own policy text per mode.
  expect(at("codex", { form: "headless", mode: "never-ask" })).toMatchObject({ mode: "never-ask", native: undefined, text: "approval policy never on every turn: nothing asks" });
});

test("#2339 AC2 case 1: Kimi's default pull-only TUI is unmanaged, never a generated ask grant", () => {
  const row = at("kimi", { form: "tui", mode: "ask" });
  expect(row).toMatchObject({ mode: "unmanaged", source: "permission.unmanagedForms (tui)", text: "Kimi approves tools in its own TUI; no hub permission mode" });
  expect(row.text).not.toContain("every write, edit and shell command asks");
});

test("#2339 AC2 case 2: a declared headless Kimi instance keeps its own form and never borrows the TUI note", () => {
  const row = at("kimi", { form: "headless", state: "offline", mode: "ask-when-needed" });
  expect(row).toMatchObject({ mode: "ask-when-needed", source: "permission.grants.ask-when-needed", text: "Kimi's yolo mode: it asks only where it judges it must" });
  expect(row.text).not.toBe(builtin("kimi").permission.unmanagedStatusNote);
});

test("#2339 AC2 case 3: under --unattended an unmanaged peer names the launch flag beside the declaration", () => {
  const row = at("jcode", { form: "headless", hubUnattended: true });
  expect(row).toMatchObject({ mode: "unmanaged", unattended: true, source: "permission.unmanaged", text: "Jcode native policy is unmanaged; no hub mode mapping" });
  // A peer the hub does not track never inherits the hub's flag: it reports no unattended launch at all.
  expect(at("jcode", { form: "headless" }).unattended).toBe(false);
});

test("#2339 AC2 case 4: a declaration that supplies no grant text reads unknown, never the hub's own wording", () => {
  const mapped = effectivePermission({
    peer: "ext", definition: external({ genericAcp: { modes: { "never-ask": "always-approve" } } }), form: "headless", mode: "never-ask",
  });
  expect(mapped).toMatchObject({ mode: "never-ask", native: "always-approve", source: "permission.grants has no never-ask text", sandbox: "none" });
  expect(mapped.text).toBeUndefined();
  const unmapped = effectivePermission({
    peer: "ext", definition: external({ genericAcp: { modes: { ask: "ask" } } }), form: "headless", mode: "ask-when-needed",
  });
  expect(unmapped).toMatchObject({ mode: "unknown", source: "permission.genericAcp.modes has no ask-when-needed mapping" });
  expect(unmapped.text).toBeUndefined();
});

test("#2339 AC2: an absent declaration, an absent permission block and an absent mode all read unknown", () => {
  const ghost = effectivePermission({ peer: "ghost", form: "headless", mode: "never-ask" });
  expect(ghost).toMatchObject({ mode: "unknown", source: "no adapter declaration", sandbox: "unknown" });
  expect(ghost.text).toBeUndefined();
  expect(effectivePermission({ peer: "ext", definition: { trust: { onPrem: false, hubSandboxed: false } }, form: "headless", mode: "ask" })).toMatchObject({ mode: "unknown", source: "no permission declaration", sandbox: "none" });
  const silent = at("qwen", { form: "headless" });
  expect(silent).toMatchObject({ mode: "unknown", source: "no hub mode and no reported mode" });
  expect(silent.text).toBeUndefined();
  // The runtime's reported mode answers when the hub holds no choice.
  expect(at("qwen", { form: "headless", nativeMode: "ask-when-needed" })).toMatchObject({ mode: "ask-when-needed", source: "permission.grants.ask-when-needed" });
});

test("#2339 AC1: a read-only instance reports the ceiling the host applies, not a declared grant", () => {
  expect(at("qwen", { form: "headless", readOnly: true, mode: "never-ask" })).toMatchObject({
    mode: "ask", source: "instance readOnly", text: "read-only instance: reads, searches and thoughts only", sandbox: "none",
  });
});

test("#2339 AC3: the resolver reads declarations only, so rendering it can ask nothing of anyone", () => {
  const source = readFileSync(join(import.meta.dir, "../src/hub/permission-mode.ts"), "utf8");
  for (const forbidden of ["daemon.ts", "peers.ts", "control-client.ts", "node:child_process", "node:fs"]) expect(source).not.toContain(forbidden);
  // No approval, process or delivery request exists in this module: it is a pure read of the definition it is handed.
  expect(effectivePermission({ peer: "qwen", definition: builtin("qwen"), form: "headless", mode: "ask" })).toEqual(effectivePermission({ peer: "qwen", definition: builtin("qwen"), form: "headless", mode: "ask" }));
});

test("#2339 AC1: the rendered line names native auto-approval and the hub sandbox boundary once", () => {
  const qwen = at("qwen", { form: "headless", mode: "never-ask" });
  // Qwen's own text already says it: the line does not repeat the boundary.
  expect(permissionLine({ permissionNote: qwen.text, permissionSource: qwen.source, permissionSandbox: qwen.sandbox }))
    .toBe("Qwen yolo approves every tool; NO hub sandbox; from permission.grants.never-ask");
  // Pi keeps the hub sandbox, so its boundary is the opposite one.
  expect(permissionLine({ permissionNote: at("pi", { form: "headless", mode: "never-ask" }).text, permissionSandbox: "hub" }))
    .toContain("hub sandbox and path guard");
  expect(permissionLine({ permissionSource: "permission.grants has no never-ask text", permissionSandbox: "unknown", permissionNote: undefined }))
    .toBe("unknown: the declaration names nothing for this form and mode; sandbox unknown; from permission.grants has no never-ask text");
  expect(permissionLine({ permissionNote: "native policy only", permissionSandbox: "none", permissionUnattended: "hub" }))
    .toBe("native policy only; no hub sandbox; the hub runs --unattended");
});
