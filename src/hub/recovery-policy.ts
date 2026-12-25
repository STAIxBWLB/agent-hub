/** Fresh, read-only privacy and policy proof for a host-sealed conductor recovery.
 * This does not reconstruct the daemon's memory-only private-turn flag: the live
 * admission path must also refuse contextPii before minting a recovery authority.
 */
import { recoveryProof, recoveryRefusal, type RecoveryAuthorityCause } from "./recovery-refusal.ts";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { types } from "node:util";
import { definitionOf } from "../adapters/registry.ts";
import { adapterCeiling, applyRoleCeiling } from "../adapters/role-eligibility.ts";
import type { HubConfig } from "./config.ts";
import type { ConfigSourceTexts } from "./config-reload.ts";
import { conductorPeer } from "./conductor.ts";
import { DEFAULT_ROLES } from "./hub-tools.ts";
import { HUB_DB_BUSY_TIMEOUT_MS } from "./db-timeout.ts";
import { readInstanceConfig, type InstanceConfigLayer } from "./instance-config.ts";
import { effectiveInstanceRoles } from "./instances.ts";
import { realPath } from "./project.ts";
import { RecoveryAuthorityError } from "./recovery-authority.ts";
import { peerRosterConfig, rosterAllows } from "./roster.ts";
import { parseOverlay, parseRouting, type Routing } from "./routing.ts";

interface RecoveryPolicyProject { root: string; id: string; stateDir: string }
interface RecoveryPolicyCapture { policyDigest: string; boardDigest: string }
/** Host-captured inputs, shared with loadConfig before any module evaluation. */
export interface RecoveryPolicyInputs { layers: InstanceConfigLayer[]; routing: Routing; texts?: ConfigSourceTexts; routingFallback?: string }
const MAX_POLICY_BYTES = 1024 * 1024;
const MAX_ACTOR_TASKS = 4096;
const MAX_SIGNALS_BYTES = 65536;
function refuse(cause: RecoveryAuthorityCause): never { throw new RecoveryAuthorityError(cause); }
const hash = (text: string): string => createHash("sha256").update(text).digest("hex");
const stamp = (s: NonNullable<ReturnType<typeof lstatSync>>): string => JSON.stringify([s.dev, s.ino, s.size, s.mode, s.nlink, s.mtimeMs, s.ctimeMs]);

/** Only bounded, regular, stable files; an absent optional policy is different from an unreadable one. */
function boundedText(file: string, optional = false): string | undefined {
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if (optional && (error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.nlink !== 1 || before.size > MAX_POLICY_BYTES || realPath(file) !== file) refuse("policy-file");
    const bytes = Buffer.alloc(before.size + 1);
    let length = 0;
    while (length < bytes.length) { const n = readSync(fd, bytes, length, bytes.length - length, null); if (!n) break; length += n; }
    if (length !== before.size || stamp(before) !== stamp(fstatSync(fd)) || stamp(before) !== stamp(lstatSync(file))) refuse("policy-file-changed");
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
  } finally { closeSync(fd); }
}

/** Derive compatibility from the verified target bytes, never the caller's mutable feature claim. */
export function readRecoveryTargetFeatures(targetRoot: string): readonly string[] {
  try {
    const source = boundedText(join(targetRoot, "src/hub/control-client.ts"))!;
    // ponytail: one literal array, at most 128 fixed labels. A computed export needs a versioned target manifest.
    const declarations = [...source.matchAll(/export const DAEMON_FEATURES\s*=\s*(\[[^\]]*\])(?:\s+as const)?\s*;/g)];
    if (declarations.length !== 1) refuse("target-feature");
    const values: unknown = JSON.parse(declarations[0]![1]!);
    if (!Array.isArray(values) || !values.length || values.length > 128 || values.some(value => typeof value !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(value))
      || new Set(values).size !== values.length || !values.includes("conductor_recovery")) refuse("target-feature");
    return Object.freeze([...values]);
  } catch (error) { throw recoveryRefusal(error, "target-feature"); }
}

/** Stable semantic encoding; never evaluate config accessors or serialize runtime objects. */
function canonical(value: unknown, depth = 0): string {
  if (depth > 32) refuse("policy-shape");
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (types.isProxy(value)) refuse("policy-shape");
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype || value.length > MAX_POLICY_BYTES) refuse("policy-shape");
    const fields = Object.getOwnPropertyDescriptors(value);
    if (Reflect.ownKeys(value).length !== value.length + 1 || Object.values(fields).some(field => !Object.hasOwn(field, "value"))) refuse("policy-shape");
    const parts: string[] = [];
    for (let index = 0; index < value.length; index++) {
      const field = fields[String(index)]; if (!field) refuse("policy-shape");
      parts.push(canonical(field.value, depth + 1));
    }
    return `[${parts.join(",")}]`;
  }
  if (!value || typeof value !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) refuse("policy-shape");
  const fields = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(value).some(key => typeof key !== "string") || Object.values(fields).some(field => !Object.hasOwn(field, "value"))) refuse("policy-shape");
  return `{${Object.keys(fields).sort().filter(key => fields[key]!.value !== undefined).map(key => `${JSON.stringify(key)}:${canonical(fields[key]!.value, depth + 1)}`).join(",")}}`;
}

/** Exported for the role-eligibility test: the recovery side of the same ceiling the daemon's loader applies. */
// used-by: test/role-eligibility.test.ts
export function freshRoles(layers: readonly InstanceConfigLayer[], scope: ReturnType<typeof readInstanceConfig>): Record<string, string[]> {
  const roles = structuredClone(DEFAULT_ROLES);
  // #1408 R2: the same ceiling as the daemon's loader, with each peer's effective start mode (a later layer wins), so a recovery never re-grants a conductor the running hub ignores.
  const startModes: Record<string, "tui" | "headless"> = {};
  for (const { raw } of layers) {
    const peers = raw.peers;
    if (peers && typeof peers === "object" && !Array.isArray(peers)) for (const [id, block] of Object.entries(peers as Record<string, unknown>)) {
      const mode = block && typeof block === "object" ? (block as { start_mode?: unknown }).start_mode : undefined;
      if (mode === "tui" || mode === "headless") startModes[id] = mode;
    }
  }
  // #1063: the loader checks at most one conductor on the declared roles after the adapter ceiling and before the eligibility drop; recovery does the same, merged across layers.
  const declared: Record<string, string[]> = structuredClone(DEFAULT_ROLES);
  for (const { raw } of layers) if (raw.roles !== undefined) {
    if (!raw.roles || typeof raw.roles !== "object" || Array.isArray(raw.roles)) throw new Error("roles must be an object of peer role lists");
    for (const [id, list] of Object.entries(raw.roles as Record<string, string[]>)) {
      conductorPeer({ [id]: list });
      declared[id] = adapterCeiling(id, list); roles[id] = applyRoleCeiling(id, list, startModes[id]).roles;
    }
  }
  conductorPeer(declared);
  const configured = Object.fromEntries(scope.catalog.definitions.filter(d => !definitionOf(d.kind)).map(d => [d.kind, [...d.roles]]));
  const extras = Object.fromEntries(Object.keys(scope.instances ?? {}).map(id => [id, effectiveInstanceRoles(id, scope.instances, roles, scope.catalog)]));
  return { ...configured, ...roles, ...extras };
}

function publicActorBoard(stateDir: string, peer: string, routing: Routing): string {
  const file = join(stateDir, "hub.db"), before = lstatSync(file);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || realPath(file) !== file) refuse("board-file");
  const db = new Database(file, { readonly: true });
  db.run(`PRAGMA busy_timeout = ${HUB_DB_BUSY_TIMEOUT_MS}`);
  try {
    db.run("BEGIN");
    // Metadata only. In particular no unrelated task titles, bodies, history or refs are read.
    const rows = db.query(`SELECT id, state, owner, reviewer,
      CASE WHEN typeof(signals) = 'text' AND length(CAST(signals AS BLOB)) <= ${MAX_SIGNALS_BYTES} THEN signals ELSE NULL END AS signals
      FROM tasks WHERE (owner = ? OR reviewer = ?) AND (state NOT IN ('approved', 'cancelled') OR state IS NULL)
      ORDER BY id LIMIT ${MAX_ACTOR_TASKS + 1}`).all(peer, peer) as { id: number; state: string; owner: string | null; reviewer: string | null; signals: string | null }[];
    if (rows.length > MAX_ACTOR_TASKS) refuse("board-limit");
    let total = 0;
    for (const row of rows) {
      if (!Number.isSafeInteger(row.id) || row.id <= 0 || !["proposed", "in_progress", "in_review", "changes_requested"].includes(row.state)
        || row.signals === null || (total += Buffer.byteLength(row.signals)) > MAX_POLICY_BYTES) refuse("board-signals");
      const signals: unknown = JSON.parse(row.signals);
      if (!Array.isArray(signals) || signals.length > 1024 || signals.some(signal => typeof signal !== "string" || signal.length > 1024)) refuse("board-signals");
      if (signals.includes("pii_path") || signals.includes("pii") && routing.constraints.pii === "local_only") refuse("actor-privacy");
    }
    db.run("COMMIT");
    const after = lstatSync(file);
    if (after.dev !== before.dev || after.ino !== before.ino || realPath(file) !== file) refuse("board-changed");
    // Unrelated public board activity must not revoke a public conductor's offline continuity.
    return hash(canonical({ schema: 1, peer, private: false }));
  } finally { db.close(); }
}

/** A protected pending edit is not authorization to apply it through a restart. */
export function assertRecoveryConfiguration(accepted: HubConfig, candidate: HubConfig): void {
  try {
    const previous = canonical(accepted), next = canonical(candidate);
    if (Buffer.byteLength(previous) > 8 * MAX_POLICY_BYTES || Buffer.byteLength(next) > 8 * MAX_POLICY_BYTES || previous !== next) refuse("configuration-changed");
  } catch (error) { throw recoveryRefusal(error, "configuration-changed"); }
}

export function assertRecoveryRouting(accepted: Routing, candidate: Routing): void {
  try { if (canonical(accepted) !== canonical(candidate)) refuse("routing-changed"); }
  catch (error) { throw recoveryRefusal(error, "routing-changed"); }
}

/** Unknown future keys are still protected inputs; an older source may not silently authorize a pending edit. */
export function assertRecoverySourceInputs(accepted: readonly { name: string; raw: Record<string, unknown> }[], candidate: RecoveryPolicyInputs): void {
  try {
    const actual: { name: string; raw: Record<string, unknown> }[] = [...candidate.layers];
    for (const name of ["routing.toml", "routing.local.toml"] as const) {
      const text = candidate.texts?.[name];
      if (text != null) {
        const raw = Bun.TOML.parse(text);
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) refuse("policy-shape");
        actual.push({ name, raw: raw as Record<string, unknown> });
      }
    }
    const projection = (rows: readonly { name: string; raw: Record<string, unknown> }[]) => Object.fromEntries(rows.filter(row => Object.keys(row.raw).length > 0).map(row => [row.name, row.raw]));
    if (canonical(projection(accepted)) !== canonical(projection(actual))) refuse("policy-sources");
  } catch (error) { throw recoveryRefusal(error, "policy-sources"); }
}

/** One bounded source capture feeds both loadConfig and the recovery proof. No module is evaluated. */
export function recoveryRoutingFallback(): string {
  try { return boundedText(resolve(import.meta.dir, "..", "..", "templates", "routing.toml"))!; } catch (error) { throw recoveryRefusal(error, "routing-default"); }
}

export function readRecoveryPolicyInputs(root: string, fallback?: string): RecoveryPolicyInputs {
  try {
    if (!isAbsolute(root) || realPath(root) !== root) refuse("project-scope");
    const layers: InstanceConfigLayer[] = [];
    const texts: ConfigSourceTexts = { "config.json": null, "config.local.json": null, "routing.toml": null, "routing.local.toml": null };
    for (const name of ["config.json", "config.local.json"] as const) {
      const text = boundedText(join(root, ".agenthub", name), true);
      texts[name] = text ?? null;
      if (text === undefined) continue;
      const raw: unknown = JSON.parse(text);
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) refuse("policy-shape");
      layers.push({ name, raw: raw as Record<string, unknown> });
    }
    const ownMain = boundedText(join(root, ".agenthub", "routing.toml"), true);
    const main = ownMain ?? fallback ?? recoveryRoutingFallback();
    if (Buffer.byteLength(main) > MAX_POLICY_BYTES) refuse("policy-size");
    const overlay = boundedText(join(root, ".agenthub", "routing.local.toml"), true);
    texts["routing.toml"] = ownMain ?? null; texts["routing.local.toml"] = overlay ?? null;
    return { layers, routing: parseRouting(main, overlay === undefined ? undefined : parseOverlay(overlay)), texts, ...(ownMain === undefined ? { routingFallback: main } : {}) };
  } catch (error) { throw recoveryRefusal(error, "policy-read"); }
}

/** currentConfig must be host-loaded from these exact inputs and compared with the running accepted config.
 * Supplied inputs are never reread from raw config/routing files. Board privacy is always fresh.
 */
export function captureRecoveryPolicy(project: RecoveryPolicyProject, peer: string, currentConfig: HubConfig, inputs?: RecoveryPolicyInputs): RecoveryPolicyCapture {
  try {
    if (!project.id || !isAbsolute(project.root) || !isAbsolute(project.stateDir) || realPath(project.root) !== project.root || realPath(project.stateDir) !== project.stateDir) refuse("project-scope");
    const snapshot = canonical(inputs ?? readRecoveryPolicyInputs(project.root));
    if (Buffer.byteLength(snapshot) > 8 * MAX_POLICY_BYTES) refuse("policy-size");
    // Copy host own-data fields once, so proof evaluation cannot run callbacks or observe mutation mid-capture.
    const captured = JSON.parse(snapshot) as RecoveryPolicyInputs;
    const { layers, routing } = captured;
    if (!Array.isArray(layers) || layers.length > 2 || new Set(layers.map(layer => layer.name)).size !== layers.length
      || layers.some(layer => !["config.json", "config.local.json"].includes(layer.name) || !layer.raw || typeof layer.raw !== "object" || Array.isArray(layer.raw))) refuse("policy-shape");
    // Explicit empty runtime definitions: never import a module or trust a retained display catalog.
    const scope = readInstanceConfig(project.root, layers, []);
    if (scope.adapter_modules?.length || scope.declaredExternalInstances?.length || currentConfig.adapter_modules?.length) refuse("external-adapter");
    const roles = freshRoles(layers, scope);
    if (conductorPeer(roles) !== peer || conductorPeer(currentConfig.roles) !== peer || canonical(roles) !== canonical(currentConfig.roles)
      || canonical(scope.instances ?? {}) !== canonical(currentConfig.instances ?? {}) || scope.instances?.[peer]?.readOnly === true
      || !scope.catalog.definitionOf(peer, scope.instances)) refuse("conductor-role");
    // roster is merged key by key by loadConfig; independently refresh the exact fields that admit the actor.
    const rawRoster = Object.assign({}, ...layers.map(layer => layer.raw.roster ?? {}));
    const roster = peerRosterConfig(rawRoster, scope.instances, scope.catalog);
    if (canonical(roster) !== canonical(currentConfig.roster) || !rosterAllows(roster, peer, currentConfig.pi.enabled, scope.instances, scope.catalog)) refuse("roster");
    // ponytail: at most 2 MiB config, 2 MiB routing and 4096 actor-bound open rows (1 MiB signals).
    // A larger board fails closed; the upgrade path is an indexed durable per-actor privacy generation.
    // Seal version-neutral inputs and the fresh actor decision. Defaults and registry projections may evolve in the verified target.
    const policy = canonical({ schema: 1, project: { root: project.root, id: project.id, stateDir: project.stateDir }, peer,
      actor: { conductor: true, rostered: true, writable: true }, sources: layers, texts: captured.texts ?? null,
      routingFallback: captured.routingFallback ?? null });
    if (Buffer.byteLength(policy) > 8 * MAX_POLICY_BYTES) refuse("policy-size");
    return { policyDigest: hash(policy), boardDigest: recoveryProof("board-file", () => publicActorBoard(project.stateDir, peer, routing)) };
  } catch (error) { throw recoveryRefusal(error, "policy-read"); }
}
