import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { appendFileSync, closeSync, constants, fstatSync, ftruncateSync, lstatSync, openSync, readFileSync, readSync, readdirSync, writeSync } from "node:fs";
import { join, resolve } from "node:path";
import { compare, compatBranch, isControl, isControlFailure, MAX_COMPAT_IDS, planCompatPublish, type CompatPublishAction, type CompatPublishPlan, type CompatPullRequest, type HeldRelease, type PublishManifestEntry } from "./compat-publish.ts";
import { prerequisitesOf, rowsWaitingOn, supersedeRows, type SupersedeRow } from "./compat-publish-order.ts";
import { patchCompatSource, renderPublishedReceipt } from "./compat-publish-files.ts";
import { AGENT_COMPAT_ISSUE_TITLE, selectAgentCompatIssue } from "./agent-compat-issue.ts";
import type { PreparedCompatArtifact, PreparedBundleDescriptor, PreparedGroupDescriptor } from "./compat-prepare.ts";

export interface GithubAPI { request(method: "GET" | "POST" | "PATCH", route: string, body?: unknown): Promise<unknown> }
export interface CompatPublisherInput { preparedDir: string; repository: string; sourceBaseSha: string; dryRun: boolean; validateOnly?: boolean }
export interface CompatPublisherResult { wrote?: boolean; dryRun: boolean; sourceBaseSha: string; actions: CompatPublishPlan["actions"]; pullRequests: { number: number; head: string; id: string; version: string }[]; skipped?: { number: number; id: string; version: string; state: "merged" | "closed" }[]; blocked?: { number: number; id: string; version: string; heldBy?: { id: string; version: string }; refusal: "manual-head" }[];
  /** #2473 E1: one write refused with its reason while every other action and the tracker update still run: the live plan wants a member set preparation did not bundle. */ refused?: { ids: string[]; version: string; refusal: "bundle-plan" }[];
  /** The prepared inventory was unknown, so every pull-request write was withheld; the tracker is still updated. */ withheld?: "pull-inventory-unknown";
  /** An old group PR kept open because a member has no replacement and no explicit cause; the smaller same-release PR was not opened either. */ held?: HeldRelease[];
  /** An old PR left open and un-noted because a replacement PR was no longer open, bot-owned, on its branch and at the head this run published, or was itself blocked. */ kept?: { number: number; replacement: string; reason: "replacement-changed" | "replacement-blocked" }[] }
export class GithubApiError extends Error { readonly status: number; constructor(status: number) { super("GitHub request failed; inspect the workflow request status"); this.status = status; } }
// #1968 advisory 1: a refusal may name the half state it left behind, so a person can see that the retry is safe. The
// detail is rendered only when it is built from the characters a validated branch name, PR number or fixed phrase uses;
// PR, issue or comment text never reaches a log through it.
const DETAIL = /^[A-Za-z0-9 .,:;#/()_+-]{1,200}$/;
export class CompatPublisherError extends Error {
  readonly causeClass: string;
  constructor(causeClass: string, detail?: string) {
    super(`compat publisher refused (${causeClass})${detail !== undefined && DETAIL.test(detail) ? `: ${detail}` : ""}; inspect the trusted preparation and bot branch before retrying`);
    this.causeClass = causeClass;
  }
}
class MainMoved extends CompatPublisherError {
  readonly retryable: boolean;
  constructor(wrote: boolean, published: number[]) {
    super("main-moved", published.length ? "published " + published.map(n => "#" + n).join(", ") : wrote ? "write attempted" : "no writes");
    this.retryable = !wrote;
  }
}
const fail = (cause: string, detail?: string): never => { throw new CompatPublisherError(cause, detail); };
const SHA = /^[a-f0-9]{40}$/, HASH = /^[a-f0-9]{64}$/, ID = /^[a-z][a-z0-9-]{0,63}$/;
const VERSION = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const JSON_CAP = 4 * 1024 * 1024, ASSET_CAP = 64 * 1024 * 1024, TOTAL_CAP = 128 * 1024 * 1024, ISSUE_PAGES = 10, PULL_PAGES = 100;
const SOURCE = "src/adapters/compat.ts", SERVER = "plugins/agent-hub/server.js", PLUGIN = "plugins/agent-hub/.claude-plugin/plugin.json";
const NAMES = ["compat.ts", "receipt.md", "server.js", "plugin.json"] as const, BOT = "github-actions[bot]";
const digest = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return fail("shape");
  const properties = Object.getOwnPropertyDescriptors(value);
  if (Object.getOwnPropertySymbols(value).length || Object.values(properties).some(p => !Object.hasOwn(p, "value"))) return fail("shape");
  return value as Record<string, unknown>;
}
function exact(row: Record<string, unknown>, names: readonly string[]): void { if (Object.keys(row).length !== names.length || names.some(key => !Object.hasOwn(row, key))) fail("shape"); }
function array(value: unknown, maximum: number, cause: string): unknown[] {
  if (!Array.isArray(value) || value.length > maximum) return fail(cause);
  return value;
}
function string(value: unknown, cap = JSON_CAP): string { if (typeof value !== "string" || Buffer.byteLength(value) > cap) return fail("shape"); return value; }
function sha(value: unknown): string { const result = string(value, 40); if (!SHA.test(result)) fail("sha"); return result; }
function identity(id: unknown, version: unknown): void {
  if (typeof id !== "string" || !ID.test(id) || typeof version !== "string" || version.length > 64) fail("identity");
  const match = VERSION.exec(version as string); if (!match || match[4]?.split(".").some(p => /^\d+$/.test(p) && p.length > 1 && p.startsWith("0"))) fail("identity");
}
function repository(value: string): string { if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value) || value.split("/").some(p => p === "." || p === "..")) fail("repository"); return value; }
function safePath(value: unknown): string {
  const result = string(value, 500);
  if (!result || result.startsWith("/") || /[\\\p{Cc}\p{Cf}]/u.test(result) || result.split("/").some(p => !p || p === "." || p === "..")) fail("path");
  return result;
}
function receiptPath(value: unknown, id: string, version: string): string {
  const result = safePath(value);
  if (!/^docs\/verification\/\d{4}-\d{2}-\d{2}-compat-/.test(result) || !result.endsWith(`-compat-${id}-${version}.md`)) fail("receipt-path");
  const date = result.slice(18, 28);
  if (!Number.isFinite(Date.parse(`${date}T00:00:00.000Z`)) || new Date(`${date}T00:00:00.000Z`).toISOString().slice(0, 10) !== date) fail("receipt-path");
  return result;
}
function directory(file: string): void {
  const info = lstatSync(file);
  if (!info.isDirectory() || info.isSymbolicLink() || process.getuid && info.uid !== process.getuid() || (info.mode & 0o022)) fail("artifact-path");
}
function read(file: string, cap: number): Buffer {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.nlink !== 1 || before.size > cap || process.getuid && before.uid !== process.getuid()) fail("artifact-file");
    const bytes = Buffer.alloc(before.size + 1); let size = 0;
    while (size < bytes.length) { const count = readSync(fd, bytes, size, bytes.length - size, size); if (!count) break; size += count; }
    const after = fstatSync(fd);
    if (size !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) fail("artifact-race");
    return bytes.subarray(0, size);
  } finally { closeSync(fd); }
}
function parse(bytes: Buffer): unknown { try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); } catch { return fail("json"); } }
interface Bundle { descriptor: PreparedBundleDescriptor | PreparedGroupDescriptor; files: Record<string, Buffer> }
const groupNames = (ids: readonly string[]): string[] => ["compat.ts", "server.js", "plugin.json", ...ids.map(id => `receipt-${id}.md`)];
function load(input: CompatPublisherInput): { index: PreparedCompatArtifact; bundles: Map<string, Bundle> } {
  sha(input.sourceBaseSha); repository(input.repository);
  if (typeof input.dryRun !== "boolean" || input.validateOnly !== undefined && typeof input.validateOnly !== "boolean") fail("input");
  const root = resolve(input.preparedDir); directory(root);
  const index = object(parse(read(join(root, "index.json"), JSON_CAP)));
  exact(index, ["schemaVersion", "sourceBaseSha", "dryRun", "watch", "artifacts", "rejectedBatch", "plan", "projections", "bundles", ...(Object.hasOwn(index, "upstreams") ? ["upstreams"] : []), ...(Object.hasOwn(index, "pullsUnknown") ? ["pullsUnknown"] : [])]);
  if (Object.hasOwn(index, "pullsUnknown") && index.pullsUnknown !== true) fail("index");
  if (index.schemaVersion !== 1 || index.sourceBaseSha !== input.sourceBaseSha || typeof index.dryRun !== "boolean" || !Array.isArray(index.artifacts)
    || typeof index.rejectedBatch !== "boolean" || !Array.isArray(index.bundles) || index.bundles.length > MAX_COMPAT_IDS) fail("index");
  if (Object.hasOwn(index, "upstreams")) {
    const map = object(index.upstreams);
    for (const [id, value] of Object.entries(map)) if (!ID.test(id) || typeof value !== "string" || !/^(npm|github):[A-Za-z0-9@/._-]{1,200}$/.test(value)) fail("index");
    if (Object.keys(map).length > MAX_COMPAT_IDS) fail("index");
  }
  const watch = object(index.watch); exact(watch, ["code", "report", "candidates", "verified"]);
  if (watch.code !== 0 && watch.code !== 3 || !Array.isArray(watch.candidates) || !Array.isArray(watch.verified)) fail("watch");
  const report = string(watch.report);
  if (/[<>]|```|[\p{Cc}\p{Cf}]/u.test(report.replaceAll("\n", ""))) fail("watch-report");
  const bundles = new Map<string, Bundle>(); let total = 0;
  for (const raw of array(index.bundles, MAX_COMPAT_IDS, "index")) {
    const row = object(raw), grouped = Object.hasOwn(row, "ids");
    exact(row, ["id", "version", "directory", "descriptorSha256", "descriptorSize", ...(grouped ? ["ids"] : [])]); identity(row.id, row.version);
    const ids = grouped ? array(row.ids, MAX_COMPAT_IDS, "bundle").map(value => { identity(value, row.version); return value as string; }) : [row.id as string];
    if (grouped && (ids[0] !== row.id || ids.some((id, i) => i > 0 && ids[i - 1]! >= id))) fail("bundle");
    const key = `${ids.join("+")}-${row.version}`;
    if (row.directory !== key || bundles.has(key)) fail("bundle");
    const target = join(root, key); directory(target);
    const names: readonly string[] = grouped ? groupNames(ids) : NAMES;
    if (readdirSync(target).sort().join("|") !== [...names, "descriptor.json"].sort().join("|")) fail("bundle-files");
    const bytes = read(join(target, "descriptor.json"), JSON_CAP);
    if (bytes.length !== row.descriptorSize || digest(bytes) !== row.descriptorSha256) fail("descriptor-hash");
    const desc = object(parse(bytes));
    if (grouped) {
      exact(desc, ["schemaVersion", "ids", "version", "sourceBaseSha", "originalSourceSha256", "receipts", "files"]);
      if (desc.schemaVersion !== 2 || JSON.stringify(desc.ids) !== JSON.stringify(ids) || desc.version !== row.version || desc.sourceBaseSha !== input.sourceBaseSha || !HASH.test(string(desc.originalSourceSha256, 64))) fail("descriptor");
      const list = array(desc.receipts, MAX_COMPAT_IDS, "descriptor");
      if (list.length !== ids.length) fail("descriptor");
      list.forEach((value, i) => { const item = object(value); exact(item, ["id", "receiptPath"]); if (item.id !== ids[i]) fail("descriptor"); receiptPath(item.receiptPath, ids[i]!, row.version as string); });
    } else {
      exact(desc, ["schemaVersion", "id", "version", "sourceBaseSha", "originalSourceSha256", "receiptPath", "files"]);
      if (desc.schemaVersion !== 1 || desc.id !== row.id || desc.version !== row.version || desc.sourceBaseSha !== input.sourceBaseSha || !HASH.test(string(desc.originalSourceSha256, 64))) fail("descriptor");
      receiptPath(desc.receiptPath, row.id as string, row.version as string);
    }
    const metadata = object(desc.files); exact(metadata, names); const files: Record<string, Buffer> = {};
    for (const name of names) {
      const expected = object(metadata[name]); exact(expected, ["sha256", "size"]);
      const content = read(join(target, name), ASSET_CAP); total += content.length;
      if (total > TOTAL_CAP || content.length !== expected.size || digest(content) !== expected.sha256) fail("bundle-hash");
      files[name] = content;
    }
    bundles.set(key, { descriptor: desc as unknown as PreparedBundleDescriptor | PreparedGroupDescriptor, files });
  }
  if (readdirSync(root).sort().join("|") !== ["index.json", ...bundles.keys()].sort().join("|")) fail("artifact-files");
  return { index: index as unknown as PreparedCompatArtifact, bundles };
}
type Leaf = { path: string; mode: string; type: string; sha: string };
interface Snapshot { sha: string; tree: string; leaves: Map<string, Leaf> }
async function optional(api: GithubAPI, route: string): Promise<unknown | undefined> { try { return await api.request("GET", route); } catch (error) { if (error instanceof GithubApiError && error.status === 404) return; throw error; } }
async function inventory(api: GithubAPI, route: string, maxPages: number): Promise<unknown[]> {
  const all: unknown[] = [];
  for (let page = 1; page <= maxPages; page++) {
    const rows = array(await api.request("GET", `${route}${route.includes("?") ? "&" : "?"}per_page=100&page=${page}`), 100, "inventory");
    all.push(...rows);
    if (rows.length < 100) return all;
  }
  return fail("inventory-ceiling");
}
async function snapshot(api: GithubAPI, base: string, head: string): Promise<Snapshot> {
  const commit = object(await api.request("GET", `${base}/git/commits/${sha(head)}`));
  if (commit.sha !== head) fail("commit"); const tree = sha(object(commit.tree).sha);
  const response = object(await api.request("GET", `${base}/git/trees/${tree}?recursive=1`));
  if (response.sha !== tree || response.truncated !== false || !Array.isArray(response.tree) || response.tree.length > 100_000) fail("tree");
  const leaves = new Map<string, Leaf>();
  for (const value of array(response.tree, 100_000, "tree")) {
    const leaf = object(value), name = safePath(leaf.path);
    if (leaf.type === "tree") continue;
    if (leaves.has(name) || !["blob", "commit"].includes(string(leaf.type)) || !["100644", "100755", "120000", "160000"].includes(string(leaf.mode))) fail("tree-leaf");
    leaves.set(name, { path: name, mode: leaf.mode as string, type: leaf.type as string, sha: sha(leaf.sha) });
  }
  return { sha: head, tree, leaves };
}
async function blob(api: GithubAPI, base: string, tree: Snapshot, file: string): Promise<Buffer> {
  const leaf = tree.leaves.get(file); if (!leaf || leaf.type !== "blob" || !["100644", "100755"].includes(leaf.mode)) return fail("source-file");
  const response = object(await api.request("GET", `${base}/git/blobs/${leaf.sha}`));
  if (response.sha !== leaf.sha || response.encoding !== "base64") fail("blob");
  const encoded = string(response.content, TOTAL_CAP).replaceAll("\n", ""), bytes = Buffer.from(encoded, "base64");
  if (bytes.length > ASSET_CAP || bytes.length !== response.size || bytes.toString("base64") !== encoded
    || createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex") !== leaf.sha) fail("blob-hash");
  return bytes;
}
async function ref(api: GithubAPI, base: string, branch: string): Promise<string | undefined> {
  const value = await optional(api, `${base}/git/ref/heads/${branch}`); return value === undefined ? undefined : sha(object(object(value).object).sha);
}
const BEGIN = "<!-- agent-compat-publisher:start -->", END = "<!-- agent-compat-publisher:end -->", META = "<!-- agent-compat-publisher:v1 ";
export interface Ownership { id: string; version: string; sourceBaseSha: string; head: string; tree: string; receiptPath: string; receiptSha256: string }
function title(id: string, version: string): string { return `chore(compat): verify ${id} ${version}`; }
export function managed(owner: Ownership): string {
  return `${BEGIN}\nRefs #888 and #1248.\n\nModel-free compatibility receipt for ${owner.id} ${owner.version}.\nReceipt: \`${owner.receiptPath}\`.\nSource base: \`${owner.sourceBaseSha}\`.\nHead: \`${owner.head}\`.\n\nReview and exact-head checks are required; this PR is never auto-merged.\n\n${META}${JSON.stringify(owner)} -->\n${END}`;
}
export function ownership(body: string, id: string, version: string): { owner: Ownership; prefix: string; suffix: string } {
  if (body.split(BEGIN).length !== 2 || body.split(END).length !== 2 || body.split(META).length !== 2) return fail("bot-marker");
  const start = body.indexOf(BEGIN), end = body.indexOf(END) + END.length, marker = body.indexOf(META), finish = body.indexOf(" -->", marker);
  let value: unknown; try { value = JSON.parse(body.slice(marker + META.length, finish)); } catch { return fail("bot-marker"); }
  const row = object(value); exact(row, ["id", "version", "sourceBaseSha", "head", "tree", "receiptPath", "receiptSha256"]);
  if (row.id !== id || row.version !== version || !HASH.test(string(row.receiptSha256, 64))) fail("bot-marker");
  sha(row.sourceBaseSha); sha(row.head); sha(row.tree); receiptPath(row.receiptPath, id, version);
  const owner = row as unknown as Ownership;
  if (body.slice(start, end) !== managed(owner)) fail("bot-marker");
  return { owner, prefix: body.slice(0, start), suffix: body.slice(end) };
}
/** #2473 E1: the v2 marker of a grouped PR. Every id with its receipt path and digest, sorted by id, and the ids the group lists as not included. */
export interface GroupOwnership { ids: string[]; version: string; sourceBaseSha: string; head: string; tree: string;
  receipts: { id: string; receiptPath: string; receiptSha256: string }[]; unlisted: { id: string; cause: string }[] }
const META2 = "<!-- agent-compat-publisher:v2 ";
const UNLISTED_CAUSES = new Set(["missing-artifact", "malformed-artifact", "proof-failed", "contract-drift", "not-run", "policy", "newer-pr", "already-published"]);
export function groupTitle(ids: readonly string[], version: string): string { return ids.length > 1 ? `chore(compat): verify ${ids.join("+")} ${version}` : title(ids[0]!, version); }
export function managedGroup(owner: GroupOwnership): string {
  const rows = owner.receipts.map(row => `- ${row.id}: \`${row.receiptPath}\``).join("\n");
  const not = owner.unlisted.length ? `\n\nNot included, each row unchanged:\n${owner.unlisted.map(row => `- ${row.id}: ${row.cause}`).join("\n")}` : "";
  return `${BEGIN}\nRefs #888 and #1248.\n\nModel-free compatibility receipts for ${owner.ids.join(", ")} ${owner.version}, one upstream release.\nReceipts:\n${rows}${not}\n\nSource base: \`${owner.sourceBaseSha}\`.\nHead: \`${owner.head}\`.\n\nReview and exact-head checks are required; this PR is never auto-merged.\n\n${META2}${JSON.stringify(owner)} -->\n${END}`;
}
export function ownershipGroup(body: string, ids: readonly string[], version: string): { owner: GroupOwnership; prefix: string; suffix: string } {
  if (body.split(BEGIN).length !== 2 || body.split(END).length !== 2 || body.split(META2).length !== 2) return fail("bot-marker");
  const start = body.indexOf(BEGIN), end = body.indexOf(END) + END.length, marker = body.indexOf(META2), finish = body.indexOf(" -->", marker);
  let value: unknown; try { value = JSON.parse(body.slice(marker + META2.length, finish)); } catch { return fail("bot-marker"); }
  const row = object(value); exact(row, ["ids", "version", "sourceBaseSha", "head", "tree", "receipts", "unlisted"]);
  if (JSON.stringify(row.ids) !== JSON.stringify(ids) || row.version !== version) fail("bot-marker");
  sha(row.sourceBaseSha); sha(row.head); sha(row.tree);
  const receipts = array(row.receipts, MAX_COMPAT_IDS, "bot-marker");
  if (receipts.length !== ids.length) fail("bot-marker");
  receipts.forEach((value, i) => { const item = object(value); exact(item, ["id", "receiptPath", "receiptSha256"]); if (item.id !== ids[i] || !HASH.test(string(item.receiptSha256, 64))) fail("bot-marker"); receiptPath(item.receiptPath, ids[i]!, version); });
  const seen = new Set<string>();
  for (const value of array(row.unlisted, MAX_COMPAT_IDS, "bot-marker")) { const item = object(value); exact(item, ["id", "cause"]); identity(item.id, version); if (ids.includes(item.id as string) || seen.has(item.id as string) || !UNLISTED_CAUSES.has(string(item.cause, 40))) fail("bot-marker"); seen.add(item.id as string); }
  const owner = row as unknown as GroupOwnership;
  if (body.slice(start, end) !== managedGroup(owner)) fail("bot-marker");
  return { owner, prefix: body.slice(0, start), suffix: body.slice(end) };
}
const managedAny = (owner: Ownership | GroupOwnership): string => "ids" in owner ? managedGroup(owner) : managed(owner);
/** Longest id first at each step, as the single-id reader did; a group is two or more ids joined by `+`. */
export function parseBranch(branch: string, ids: readonly string[]): { ids: string[]; version: string } | undefined {
  const order = [...ids].sort((a, b) => b.length - a.length);
  const walk = (text: string, acc: string[]): { ids: string[]; version: string } | undefined => {
    for (const id of order) {
      if (!text.startsWith(id)) continue;
      const after = text.slice(id.length);
      if (after.startsWith("+")) { const found = walk(after.slice(1), [...acc, id]); if (found) return found; }
      else if (after.startsWith("-")) return { ids: [...acc, id], version: after.slice(1) };
    }
  };
  return walk(branch.slice("compat/".length), []);
}
interface BotPull extends CompatPullRequest { owner: Ownership | GroupOwnership; prefix: string; suffix: string }
/** Bot PRs the publisher leaves alone: a merged or closed one whose head was changed by hand is only reported (#1966), an open one with a foreign head blocks its own branch. */
interface BotPullNotes { skipped: { number: number; id: string; version: string; state: "merged" | "closed" }[]; /** Original branch per skipped PR number, kept apart from the reported record. */ skippedBranch: Map<number, string>; blocked: Map<string, { number: number; id: string; version: string; ids: string[] }> }
function botPull(value: unknown, repo: string, manifest: Record<string, PublishManifestEntry>, notes?: BotPullNotes): BotPull | undefined {
  const row = object(value), head = object(row.head), user = object(row.user);
  // A foreign author or repository is not the publisher's class whatever its branch is called (a contributor's `compat/pi+qwen-experiment` parses as a group, and a 201-byte ref must not abort the run), so it is dropped before the bot ref length and naming contract are enforced.
  if (user.login !== BOT || user.type !== "Bot" || object(head.repo).full_name !== repo) return;
  const branch = string(head.ref, 200);
  if (!branch.startsWith("compat/")) return;
  const parsed = parseBranch(branch, Object.keys(manifest));
  if (!parsed) return;
  const { ids, version } = parsed, id = ids[0]!; for (const member of ids) identity(member, version);
  const body = string(row.body ?? ""), v2 = body.includes(META2);
  if ((ids.length > 1 || v2) && (ids.some((member, i) => i > 0 && ids[i - 1]! >= member) || branch !== compatBranch(ids, version))) fail("bot-provenance");
  if (row.title !== groupTitle(ids, version) || object(row.base).ref !== "main" || !Number.isSafeInteger(row.number) || Number(row.number) <= 0) fail("bot-provenance");
  const marker = ids.length > 1 || v2 ? ownershipGroup(body, ids, version) : ownership(body, id, version);
  const state = row.merged_at ? "merged" : row.state === "open" ? "open" : row.state === "closed" ? "closed" : fail("pull-state");
  if (head.sha !== marker.owner.head) {
    // #1966: only an open PR whose head is foreign blocks, and only the id and version it carries. A settled one is history.
    if (!notes) return fail("manual-head");
    if (state === "open") notes.blocked.set(branch, { number: row.number as number, id, version, ids }); else { notes.skipped.push({ number: row.number as number, id, version, state }); notes.skippedBranch.set(row.number as number, branch); }
    return;
  }
  return { id, version, number: row.number as number, branch, state, ...(ids.length > 1 || v2 ? { ids } : {}), ...marker };
}
/** #2473 E1: the decision publication makes about one pull-request row, shared with the watcher so preparation plans against what planning will see. Only an open or merged bot PR whose head is still the publisher's own is returned: a row with a hand-changed head, a closed one, a foreign one or one that would stop the run is not, exactly as in {@link botPull}. */
export function ownedBotPull(row: unknown, repo: string, ids: readonly string[]): { number: number; branch: string; id: string; ids?: string[]; version: string; state: "open" | "merged" } | undefined {
  try {
    const pull = botPull(row, repo, Object.fromEntries(ids.map(id => [id, undefined])) as unknown as Record<string, PublishManifestEntry>, { skipped: [], skippedBranch: new Map(), blocked: new Map() });
    if (!pull || pull.state === "closed") return;
    return { number: pull.number, branch: pull.branch, id: pull.id, ...(pull.ids ? { ids: [...pull.ids] } : {}), version: pull.version, state: pull.state };
  } catch { return; }
}
async function verifyOwned(api: GithubAPI, base: string, pull: BotPull): Promise<void> {
  if (await ref(api, base, pull.branch) !== pull.owner.head) fail("manual-head");
  const before = await snapshot(api, base, pull.owner.sourceBaseSha), after = await snapshot(api, base, pull.owner.head);
  if (after.tree !== pull.owner.tree) fail("manual-tree");
  const owner = pull.owner, paths = "ids" in owner ? owner.receipts.map(row => row.receiptPath) : [owner.receiptPath];
  const allowed = new Set([SOURCE, SERVER, PLUGIN, ...paths]);
  for (const key of new Set([...before.leaves.keys(), ...after.leaves.keys()])) {
    if (JSON.stringify(before.leaves.get(key)) !== JSON.stringify(after.leaves.get(key)) && !allowed.has(key)) fail("manual-files");
  }
  const original = (await blob(api, base, before, SOURCE)).toString("utf8"), current = (await blob(api, base, after, SOURCE)).toString("utf8");
  if ("ids" in owner) {
    const expected = owner.receipts.reduce((text, row) => patchCompatSource(text, row.id, pull.version, row.receiptPath), original);
    if (current !== expected) fail("manual-source");
    for (const row of owner.receipts) if (digest(await blob(api, base, after, row.receiptPath)) !== row.receiptSha256) fail("manual-source");
    return;
  }
  if (current !== patchCompatSource(original, pull.id, pull.version, owner.receiptPath)
    || digest(await blob(api, base, after, owner.receiptPath)) !== owner.receiptSha256) fail("manual-source");
}
type Drift = Extract<CompatPublishAction, { kind: "update-drift" }>;
const ROW_START = "<!-- agent-compat-receipt:start ", ROW_END = "<!-- agent-compat-receipt:end -->";
const NEXT: Record<Drift["cause"], string> = { "missing-artifact": "Run the committed model-free procedure on its required runner.", "malformed-artifact": "Inspect the native summary schema, then rerun the committed procedure.", "proof-failed": "Repair the failed proof leg, then rerun the committed procedure.", "contract-drift": "A surface the hub only watches may have changed on the CLI (a timeout can also be a slow runner): read the failed leg and rerun it if it timed out, then decide whether the hub needs a change before any version is verified.", "not-run": "Run each required leg on its supported runner; retain manual boundaries.", policy: "Obtain the separately authorized native, account, model or human review evidence.", "newer-pr": "Review the newer bot-owned compatibility PR.", "already-published": "Keep the existing merged compatibility receipt." };
const PROOF_CAUSES = new Set(["ok", "proof-failed", "timeout", "cancelled", "platform", "model-required", "tui-required", "producer-not-committed", "producer-not-importable", "not-applicable", "disposable-required", "process-cleanup-unproven", "source-review-required", "install-unavailable", "integrity", "input", "cleanup", "organization-prompt"]);
function driftBlock(action: Drift): string {
  identity(action.id, action.version);
  if (!Object.hasOwn(NEXT, action.cause) || !Array.isArray(action.legs) || action.legs.length > 128) fail("drift");
  const seen = new Set<string>();
  for (const leg of action.legs) {
    exact(object(leg), ["id", "category", "requiredForAdmission", "status", "cause"]);
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(leg.id) || seen.has(leg.id) || !["linux-ci", "macos-runner", "account-or-model", "tui-desktop"].includes(leg.category)
      || typeof leg.requiredForAdmission !== "boolean" || !["pass", "fail", "not-run"].includes(leg.status) || !PROOF_CAUSES.has(leg.cause) || (leg.status === "pass") !== (leg.cause === "ok")) fail("drift-leg");
    seen.add(leg.id);
  }
  if (action.control !== undefined && (!isControl(action.control) || !action.legs.some(isControlFailure))) fail("drift-control");
  const row = { id: action.id, version: action.version, cause: action.cause, legs: action.legs, ...(action.control ? { control: action.control } : {}) };
  return `${ROW_START}${JSON.stringify(row)} -->\n### ${row.id} ${row.version}\n\nCause: ${row.cause}.\n${row.control ? `Control: ${row.control}.\n` : ""}Next step: ${NEXT[row.cause]}\n${row.legs.map(leg => `- ${leg.id}: ${leg.status} (${leg.cause}).`).join("\n")}\n${ROW_END}`;
}
function receiptBlocks(body: string): Map<string, { start: number; end: number; block: string }> {
  string(body); const result = new Map<string, { start: number; end: number; block: string }>(); let cursor = 0, count = 0;
  while (true) {
    const start = body.indexOf(ROW_START, cursor); if (start < 0) break;
    const markerEnd = body.indexOf(" -->", start), endAt = body.indexOf(ROW_END, markerEnd), end = endAt + ROW_END.length;
    if (markerEnd < 0 || endAt < 0 || ++count > MAX_COMPAT_IDS) fail("issue-marker");
    let value: unknown; try { value = JSON.parse(body.slice(start + ROW_START.length, markerEnd)); } catch { return fail("issue-marker"); }
    const row = object(value); exact(row, ["id", "version", "cause", "legs", ...(Object.hasOwn(row, "control") ? ["control"] : [])]);
    const canonical = driftBlock({ kind: "update-drift", ...row } as Drift);
    if (body.slice(start, end) !== canonical || result.has(row.id as string)) fail("issue-marker");
    result.set(row.id as string, { start, end, block: canonical }); cursor = end;
  }
  if (body.split(ROW_END).length !== count + 1) fail("issue-marker"); return result;
}
function replaceRows(body: string, changes: Map<string, string | undefined>): string {
  const current = receiptBlocks(body); let result = body;
  for (const [id, row] of [...current.entries()].sort((a, b) => b[1].start - a[1].start)) {
    if (changes.has(id)) { result = result.slice(0, row.start) + (changes.get(id) ?? "") + result.slice(row.end); changes.delete(id); }
  }
  for (const block of changes.values()) if (block) result += `${result.endsWith("\n") ? "\n" : "\n\n"}${block}\n`;
  if (Buffer.byteLength(result) > JSON_CAP) fail("issue-size"); return result;
}
function confirmedVerified(value: unknown, knownIds: readonly string[], candidateIds: readonly string[]): string[] {
  const verified: string[] = [], seen = new Set<string>();
  for (const item of array(value, MAX_COMPAT_IDS, "verified-ids")) {
    if (typeof item !== "string" || !ID.test(item) || !knownIds.includes(item) || candidateIds.includes(item) || seen.has(item)) return fail("verified-ids");
    seen.add(item); verified.push(item);
  }
  return verified;
}
export function retainManagedReceiptRows(report: string, previous: string, verifiedIds: readonly string[] = [], knownIds: readonly string[] = [], candidateIds: readonly string[] = []): string {
  const candidates = confirmedVerified(candidateIds, knownIds, []), verified = confirmedVerified(verifiedIds, knownIds, candidates);
  const rows = new Map<string, string | undefined>([...receiptBlocks(previous)].filter(([id]) => !verified.includes(id)).map(([id, row]) => [id, row.block]));
  for (const id of verified) rows.set(id, undefined);
  return replaceRows(report, rows);
}
async function issue(api: GithubAPI, base: string): Promise<{ number: number; body: string; missingLabel: boolean } | undefined> {
  const rows = (await inventory(api, `${base}/issues?state=open`, ISSUE_PAGES)).filter(value => !Object.hasOwn(object(value), "pull_request"));
  const number = selectAgentCompatIssue(rows); if (number === undefined) return;
  const row = object(await api.request("GET", `${base}/issues/${number}`));
  if (row.title !== AGENT_COMPAT_ISSUE_TITLE || row.state !== "open" || row.pull_request) fail("issue-identity");
  return { number, body: string(row.body ?? ""), missingLabel: Array.isArray(row.labels) && !row.labels.some(label => label?.name === "agent-compat") };
}
/** Data-only privileged phase. Prepared source is compared as bytes and is never imported or evaluated. */
export async function runCompatPublisher(input: CompatPublisherInput, api: GithubAPI): Promise<CompatPublisherResult> {
  const data = load(input), base = `/repos/${repository(input.repository)}`;
  const repo = object(await api.request("GET", base));
  if (repo.full_name !== input.repository || repo.default_branch !== "main") fail("default-branch");
  const published: number[] = [], publishedBranches = new Set<string>(), publishedPulls = new Map<string, { number: number; head: string }>(), kept: NonNullable<CompatPublisherResult["kept"]> = [];
  let wrote = false;
  const assertBase = async () => {
    if (!input.dryRun && await ref(api, base, "main") !== input.sourceBaseSha) throw new MainMoved(wrote, published);
  };
  // A request may have succeeded even if its response is lost. Count the attempt,
  // including a Git object upload, before yielding to the transport.
  const write = async (method: "POST" | "PATCH", route: string, body: unknown) => {
    await assertBase();
    wrote = true;
    return api.request(method, route, body);
  };
  await assertBase();
  const main = await snapshot(api, base, input.sourceBaseSha), sourceBytes = await blob(api, base, main, SOURCE), source = sourceBytes.toString("utf8");
  for (const file of [SOURCE, SERVER, PLUGIN]) {
    const leaf = main.leaves.get(file);
    if (!leaf || leaf.type !== "blob" || !["100644", "100755"].includes(leaf.mode)) fail("source-mode");
  }
  const manifestValue = object(parse(await blob(api, base, main, "scripts/compat-receipts/manifest.json")));
  const manifest = object(manifestValue.entries) as unknown as Record<string, PublishManifestEntry>;
  // ponytail: reads every PR (100 pages, 10,000 PRs) on each publish and fails closed past it; upgrade: list only bot-authored compat branches (head prefix or a search query) instead of all PRs.
  // An unknown pull inventory (recorded by preparation) means the list is not read at all: it may be past the bound or unavailable, and only the drift rows and the tracker are written on this path.
  const rows = data.index.pullsUnknown ? [] : await inventory(api, `${base}/pulls?state=all`, PULL_PAGES), notes: BotPullNotes = { skipped: [], skippedBranch: new Map(), blocked: new Map() }, pulls = rows.map(row => botPull(row, input.repository, manifest, notes)).filter((p): p is BotPull => !!p);
  const args = { manifest, candidates: data.index.watch.candidates, artifacts: data.index.rejectedBatch ? [{}] : data.index.artifacts, dryRun: input.dryRun, ...(data.index.upstreams ? { upstreams: data.index.upstreams } : {}) };
  const live = planCompatPublish({ ...args, existingPullRequests: pulls });
  // An unknown pull inventory (recorded by preparation) withholds only the pull-request writes: no bundle was made, and the drift rows and the tracker are still written.
  const plan = data.index.pullsUnknown ? { ...live, actions: live.actions.filter(action => action.kind === "update-drift") } : live;
  const verified = confirmedVerified(object(data.index.watch).verified, Object.keys(manifest), data.index.watch.candidates.map(row => row.id));
  const packageJson = object(parse(await blob(api, base, main, "package.json")));
  identity("package", packageJson.version);
  // #2473 E1: preparation plans against the open PRs the watcher read, so its bundles may cover a reduced member set. Every bundle is
  // checked on its own against the receipts of exactly its members, whatever the live plan later does with it.
  for (const bundle of data.bundles.values()) {
    const descriptor = bundle.descriptor, grouped = descriptor.schemaVersion === 2, members = grouped ? (descriptor as PreparedGroupDescriptor).ids : [(descriptor as PreparedBundleDescriptor).id];
    const version = descriptor.version, files = bundle.files;
    const own = planCompatPublish({ manifest, candidates: members.map(id => ({ id, version })), artifacts: data.index.rejectedBatch ? [{}] : data.index.artifacts.filter(row => members.includes(String((row as { id?: unknown }).id))),
      existingPullRequests: [], dryRun: input.dryRun, ...(data.index.upstreams ? { upstreams: data.index.upstreams } : {}) });
    const action = own.actions.find(row => row.kind === "create-pr" || row.kind === "create-group-pr");
    const receipts = action && action.kind === "create-group-pr" ? action.receipts : action && action.kind === "create-pr" ? [action.receipt] : undefined;
    if (!receipts || receipts.length !== members.length || receipts.some((receipt, i) => receipt.id !== members[i])) fail("bundle-plan");
    if (descriptor.originalSourceSha256 !== digest(sourceBytes)) fail("source-patch");
    if (grouped) {
      const group = descriptor as PreparedGroupDescriptor;
      const expected = group.receipts.reduce((text, row) => patchCompatSource(text, row.id, version, row.receiptPath), source);
      if (files["compat.ts"]!.toString("utf8") !== expected || receipts!.some(receipt => files[`receipt-${receipt.id}.md`]!.toString("utf8") !== renderPublishedReceipt(receipt))) fail("source-patch");
    } else if (files["compat.ts"]!.toString("utf8") !== patchCompatSource(source, members[0]!, version, (descriptor as PreparedBundleDescriptor).receiptPath)
      || files["receipt.md"]!.toString("utf8") !== renderPublishedReceipt(receipts![0]!)) fail("source-patch");
    const plugin = object(parse(files["plugin.json"]!)); if (plugin.name !== "agent-hub" || plugin.version !== packageJson.version) fail("plugin-version");
  }
  const blocked: NonNullable<CompatPublisherResult["blocked"]> = [], refused: NonNullable<CompatPublisherResult["refused"]> = [];
  const work: { action: Extract<CompatPublishAction, { kind: "create-pr" | "update-pr" | "create-group-pr" | "update-group-pr" }>; bundle: Bundle; pull?: BotPull; reuse?: BotPull }[] = [];
  const blockedBranches = new Set<string>();
  for (const action of plan.actions) {
    if (action.kind !== "create-pr" && action.kind !== "update-pr" && action.kind !== "create-group-pr" && action.kind !== "update-group-pr") continue;
    // #1966: an open bot PR with a foreign head blocks its own id and version; every other action still runs.
    // #2473 E1: it blocks every id and version its members carry, and any id of the same upstream release, whatever the branch spelling of the PR that would replace it.
    const actionMembers = "ids" in action ? action.ids : [action.id];
    const blockedBy = notes.blocked.get(action.branch) ?? [...notes.blocked.values()].find(row => row.version === action.version
      && row.ids.some(id => actionMembers.includes(id) || data.index.upstreams?.[id] !== undefined && actionMembers.some(member => data.index.upstreams?.[member] === data.index.upstreams?.[id])));
    if (blockedBy) { blocked.push({ number: blockedBy.number, id: action.id, version: action.version, ...(blockedBy.id !== action.id || blockedBy.version !== action.version ? { heldBy: { id: blockedBy.id, version: blockedBy.version } } : {}), refusal: "manual-head" }); blockedBranches.add(action.branch); continue; }
    // Every live action is bound to the exact files prepared for its member set before anything is written or a dry run succeeds,
    // and before the branch is inspected: an action with no bundle never writes, so a collision or a foreign head on its branch cannot abort the run.
    // The live state may have moved since preparation: that one write is refused with its reason and the rest, tracker included, still runs.
    const bundle = data.bundles.get(`${actionMembers.join("+")}-${action.version}`);
    if (!bundle || ("ids" in action) !== (bundle.descriptor.schemaVersion === 2)) { refused.push({ ids: [...actionMembers], version: action.version, refusal: "bundle-plan" }); blockedBranches.add(action.branch); continue; }
    const rawCollisions = rows.filter(value => { const row = object(value); return row.state === "open" && object(row.head).ref === action.branch; });
    const pull = pulls.find(p => p.state === "open" && p.branch === action.branch), currentRef = await ref(api, base, action.branch);
    // #2473 E1: a branch left behind by a closed bot PR that is still its own unchanged head is reused; anything else on it is a collision.
    const reuse = currentRef && !pull && !rawCollisions.length ? pulls.find(p => p.state === "closed" && p.branch === action.branch && p.owner.head === currentRef) : undefined;
    if (rawCollisions.length > 1 || rawCollisions.length && !pull || currentRef && !pull && !reuse || (action.kind === "update-pr" || action.kind === "update-group-pr") && pull?.number !== action.number) {
      // #1968 advisory 2: a settled bot PR whose head was changed by hand leaves its branch behind, and force:false means
      // that branch can never be re-used. Name the PR and the next step rather than a collision a person has to reconstruct.
      const stale = currentRef && !pull && !rawCollisions.length ? notes.skipped.find(row => notes.skippedBranch.get(row.number) === action.branch) : undefined;
      if (stale) fail("stale-bot-branch", `branch ${action.branch} still points at the ${stale.state} bot PR #${stale.number} whose head was changed by hand; delete the branch or inspect that PR by hand`);
      fail("branch-collision");
    }
    if (pull) await verifyOwned(api, base, pull);
    if (reuse) await verifyOwned(api, base, reuse);
    work.push({ action, bundle: bundle!, ...(pull ? { pull } : {}), ...(reuse ? { reuse } : {}) });
  }
  // #2473 E1: when one replacement of an old PR is blocked, its same-release replacements are not opened either: the old PR stays and one release never has two open PRs.
  for (const action of plan.actions) if (action.kind === "supersede-pr" && (action.replacementBranches ?? [action.replacementBranch]).some(branch => blockedBranches.has(branch))) {
    for (const branch of action.replacementBranches ?? [action.replacementBranch]) {
      const same = plan.actions.find(row => (row.kind === "create-pr" || row.kind === "update-pr" || row.kind === "create-group-pr" || row.kind === "update-group-pr") && row.branch === branch && row.version === action.version);
      if (same) { blockedBranches.add(branch); const at = work.findIndex(row => row.action === same); if (at >= 0) work.splice(at, 1); }
    }
  }
  for (const action of plan.actions) if (action.kind === "supersede-pr") {
    // The apply loop skips a supersede whose replacement was refused, so its old PR is not touched: do not preflight it either.
    if ((action.replacementBranches ?? [action.replacementBranch]).some(branch => blockedBranches.has(branch))) continue;
    const pull = pulls.find(p => p.number === action.number); if (!pull) fail("supersede-owner"); await verifyOwned(api, base, pull!);
  }
  const beforeIssue = await issue(api, base); if (beforeIssue) receiptBlocks(beforeIssue.body);
  const result: CompatPublisherResult = { dryRun: input.dryRun, sourceBaseSha: input.sourceBaseSha, actions: plan.actions, pullRequests: [] };
  if (blocked.length) { result.blocked = blocked; for (const row of blocked) console.error(`compat publisher: ${row.id} ${row.version} not published, refused (${row.refusal}): open bot PR #${row.number}${row.heldBy ? ` (${row.heldBy.id} ${row.heldBy.version})` : ""} has a head changed by hand; inspect the bot branch`); }
  if (refused.length) { result.refused = refused; for (const row of refused) console.error(`compat publisher: ${row.ids.join("+")} ${row.version} not published, refused (${row.refusal}): the live state wants a member set preparation did not bundle; the next run prepares it`); }
  if (data.index.pullsUnknown) { result.withheld = "pull-inventory-unknown"; console.error("compat publisher: pull-request writes withheld (pull-inventory-unknown): the watcher could not read the pull requests in full; the tracker is still updated"); }
  if (plan.held?.length) { result.held = plan.held; for (const row of plan.held) console.error(`compat publisher: kept PR #${row.number} (${row.version}) open and opened no smaller same-release PR: ${row.members.join(", ")} has no replacement and no explicit cause in this run`); }
  if (notes.skipped.length) { result.skipped = notes.skipped; for (const row of notes.skipped) console.error(`compat publisher: skipped ${row.state} bot PR #${row.number} (${row.id} ${row.version}): its head was changed by hand`); }
  const unchanged = async (number: number, branch: string, head: string) => {
    // A failed read of the PR cannot show it unchanged: the caller keeps the old group and the run goes on (independent writes and the tracker still run).
    let raw: Record<string, unknown>;
    try { raw = object(await api.request("GET", `${base}/pulls/${number}`)); } catch (error) { if (error instanceof MainMoved) throw error; return false; }
    let live: BotPull | undefined; try { live = botPull(raw, input.repository, manifest); } catch (error) { if (!(error instanceof CompatPublisherError)) throw error; }
    return !!live && live.state === "open" && live.branch === branch && live.owner.head === head && object(raw.head).sha === head && object(raw.head).ref === branch;
  };
  const carriedHead = (number: number) => pulls.find(p => p.number === number)?.owner.head;
  // A carrying PR needs a normal check run for its head: its marker predates the dispatch. A workflow_dispatch run with prepare_bundle or timing_runs=20 skips the
  // decision job and the normal checks, and the runs API returns no inputs, so a run counts only when its own jobs show a decision job that was not skipped or cancelled.
  // Unreadable, unlisted or partial answers prove nothing: the carrier is unmet and the old group stays open.
  const normalRun = async (id: number) => {
    try {
      const value = object(await api.request("GET", `${base}/actions/runs/${id}/jobs?filter=latest&per_page=100`)), jobs = Array.isArray(value.jobs) ? value.jobs : [];
      if (!Number.isSafeInteger(value.total_count) || Number(value.total_count) > jobs.length) return false;
      return jobs.some(job => { const row = object(job); return row.name === "decision" && row.conclusion !== "skipped" && row.conclusion !== "cancelled"; });
    } catch { return false; }
  };
  const dispatched = async (head: string) => {
    try {
      const value = object(await api.request("GET", `${base}/actions/workflows/check.yml/runs?head_sha=${head}&event=workflow_dispatch&per_page=100`)), runs = Array.isArray(value.workflow_runs) ? value.workflow_runs : [];
      if (!Number.isSafeInteger(value.total_count) || Number(value.total_count) > runs.length) return false;
      for (const run of runs) { const id = object(run).id; if (Number.isSafeInteger(id) && await normalRun(id as number)) return true; }
      return false;
    } catch { return false; }
  };
  const unmet = async (row: Pick<SupersedeRow, "carriedBy">) => { for (const c of row.carriedBy ?? []) { const head = carriedHead(c.number); if (!head || !await unchanged(c.number, c.branch, head) || !await dispatched(head)) return c.branch; } return undefined; };
  // A dry run reads the same carriers, so its plan matches what apply would keep.
  if (input.dryRun) {
    for (const action of plan.actions) if (action.kind === "supersede-pr" && action.carriedBy?.length) { const why = await unmet(action); if (why) kept.push({ number: action.number, replacement: why, reason: "replacement-changed" }); }
    if (kept.length) { result.kept = kept; for (const row of kept) console.error(`compat publisher: dry run: PR #${row.number} would stay open (${row.reason}): carrying PR ${row.replacement} has no normal check run or changed`); }
  }
  if (input.dryRun || input.validateOnly) return result;
  const olds = supersedeRows(plan.actions);
  work.sort((x, y) => compare(y.action.version, x.action.version));
  const skippedChanged = new Set<string>(), carrierUnmet = new Map<string, string>();
  for (const { action, bundle, pull, reuse } of work) {
    let moved = false;
    // An unpublished or moved newer prerequisite leaves this PR unopened.
    for (const branch of prerequisitesOf(olds, plan.actions, action.branch, action.version)) { const mine = publishedPulls.get(branch); if (!mine || !await unchanged(mine.number, branch, mine.head)) moved = true; }
    for (const row of rowsWaitingOn(olds, action.branch, action.version)) { const why = await unmet(row); if (why) { moved = true; carrierUnmet.set(action.branch, why); } }
    // ponytail: a later change cannot be prevented; ceiling one run with the smaller PR and old PR both open, upgrade path a conditional create.
    if (moved) { skippedChanged.add(action.branch); continue; }
    const prior = pull?.owner.head ?? reuse?.owner.head;
    await assertBase(); if (await ref(api, base, action.branch) !== prior) fail("branch-moved");
    if (pull) {
      const live = botPull(await api.request("GET", `${base}/pulls/${pull.number}`), input.repository, manifest);
      if (!live || live.state !== "open" || live.owner.head !== pull.owner.head || live.prefix !== pull.prefix || live.suffix !== pull.suffix) fail("pull-moved");
    }
    const members = "ids" in action ? action.ids : [action.id];
    const entries: { path: string; mode: string; type: "blob"; sha: string | null }[] = [];
    const parts: [string, string][] = [["compat.ts", SOURCE], ["server.js", SERVER], ["plugin.json", PLUGIN]];
    if ("ids" in action) (bundle.descriptor as PreparedGroupDescriptor).receipts.forEach(row => parts.push([`receipt-${row.id}.md`, row.receiptPath]));
    else parts.push(["receipt.md", (bundle.descriptor as PreparedBundleDescriptor).receiptPath]);
    for (const [name, file] of parts) {
      const value = object(await write("POST", `${base}/git/blobs`, { content: bundle.files[name]!.toString("base64"), encoding: "base64" }));
      entries.push({ path: file, mode: main.leaves.get(file)?.mode ?? "100644", type: "blob", sha: sha(value.sha) });
    }
    // The fresh-main tree omits an old unmerged receipt. A receipt already on main remains main-owned.
    const tree = sha(object(await write("POST", `${base}/git/trees`, { base_tree: main.tree, tree: entries })).sha);
    const parents = [...new Set([...(prior ? [prior] : []), input.sourceBaseSha])];
    const name = groupTitle(members, action.version).replace(/^chore\(compat\): verify /, "");
    const head = sha(object(await write("POST", `${base}/git/commits`, { message: `chore(compat): verify ${name}\n\nRefs #888 and #1248.`, tree, parents })).sha);
    await assertBase(); if (await ref(api, base, action.branch) !== prior) fail("branch-moved");
    // force:false prevents history loss. GitHub's Git Data API is not an expected-old-SHA CAS.
    if (prior) await write("PATCH", `${base}/git/refs/heads/${action.branch}`, { sha: head, force: false });
    else await write("POST", `${base}/git/refs`, { ref: `refs/heads/${action.branch}`, sha: head });
    const owner: Ownership | GroupOwnership = "ids" in action
      ? { ids: [...action.ids], version: action.version, sourceBaseSha: input.sourceBaseSha, head, tree,
        receipts: (bundle.descriptor as PreparedGroupDescriptor).receipts.map(row => ({ id: row.id, receiptPath: row.receiptPath, receiptSha256: digest(bundle.files[`receipt-${row.id}.md`]!) })),
        unlisted: action.unlisted.map(row => ({ id: row.id, cause: row.cause })) }
      : { id: action.id, version: action.version, sourceBaseSha: input.sourceBaseSha, head, tree,
        receiptPath: (bundle.descriptor as PreparedBundleDescriptor).receiptPath, receiptSha256: digest(bundle.files["receipt.md"]!) };
    const body = `${pull?.prefix ?? ""}${managedAny(owner)}${pull?.suffix ?? ""}`;
    await assertBase();
    if (pull) {
      const current = object(await api.request("GET", `${base}/pulls/${pull.number}`));
      if (current.state !== "open" || current.title !== groupTitle(members, action.version) || object(current.user).login !== BOT
        || current.body !== `${pull.prefix}${managedAny(pull.owner)}${pull.suffix}` || object(current.head).sha !== head) fail("pull-moved");
    }
    const pr = object(await write(pull ? "PATCH" : "POST", pull ? `${base}/pulls/${pull.number}` : `${base}/pulls`, { title: groupTitle(members, action.version), body, ...(pull ? {} : { head: action.branch, base: "main" }) }));
    if (!Number.isSafeInteger(pr.number) || Number(pr.number) <= 0) fail("pull-response");
    published.push(pr.number as number);
    await write("POST", `${base}/actions/workflows/check.yml/dispatches`, { ref: action.branch });
    publishedBranches.add(action.branch); publishedPulls.set(action.branch, { number: pr.number as number, head });
    for (const id of members) result.pullRequests.push({ id, version: action.version, number: pr.number as number, head });
  }
  for (const action of plan.actions) if (action.kind === "supersede-pr") {
    const replacements = action.replacementBranches ?? [action.replacementBranch];
    const blockedOne = replacements.find(branch => blockedBranches.has(branch));
    if (blockedOne) { kept.push({ number: action.number, replacement: blockedOne, reason: "replacement-blocked" }); continue; } // its replacement was refused: keep the old PR open and let the drift rows reach the tracker
    // An unpublished replacement keeps the old PR open (kept); tracker rows are still written.
    const missing = replacements.find(branch => !publishedBranches.has(branch));
    if (missing) { kept.push({ number: action.number, replacement: carrierUnmet.get(missing) ?? missing, reason: skippedChanged.has(missing) ? "replacement-changed" : "replacement-blocked" }); continue; }
    // Re-read each replacement once, right before the note and the close: it must still be open, bot-owned, on its planned branch and at the head this run published.
    // ponytail: the window between this read and the close stays (GitHub has no compare-and-close); ceiling one stale close per run, upgrade path a close that names the expected head.
    let changed: string | undefined;
    for (const branch of replacements) { const mine = publishedPulls.get(branch)!; if (!await unchanged(mine.number, branch, mine.head)) { changed = branch; break; } }
    // An open newer PR that carries an omitted member is bound the same way, at the head read before this run wrote anything.
    changed ??= await unmet(action);
    if (changed) { kept.push({ number: action.number, replacement: changed, reason: "replacement-changed" }); continue; }
    const current = botPull(await api.request("GET", `${base}/pulls/${action.number}`), input.repository, manifest);
    if (!current || current.state !== "open") fail("supersede-owner"); await verifyOwned(api, base, current!); await assertBase();
    // #1968 advisory 1: the note and the close are two writes, so a close refused after the note is retried without a
    // second note. The comment list is read through the same bounded inventory as the other inventories.
    const note = replacements.length > 1
      ? `Superseded by the successful compatibility candidates on ${[...replacements].sort().map(branch => `\`${branch}\``).join(", ")}. Review the replacement PRs and their checks. Refs #888.`
      : `Superseded by the successful compatibility candidate ${action.replacementVersion} on \`${action.replacementBranch}\`. Review the replacement PR and its checks. Refs #888.`;
    const noted = (await inventory(api, `${base}/issues/${action.number}/comments`, ISSUE_PAGES)).some(value => object(value).body === note);
    if (!noted) await write("POST", `${base}/issues/${action.number}/comments`, { body: note });
    try { await write("PATCH", `${base}/pulls/${action.number}`, { state: "closed" }); }
    catch (error) {
      if (error instanceof MainMoved) throw error;
      // A failed call may still have closed it (a bad body after a 2xx): re-read, continue when closed, refuse only while it is open.
      const again = await api.request("GET", `${base}/pulls/${action.number}`).then(value => object(value), () => undefined);
      if (again?.state === "closed") continue;
      const why = error instanceof GithubApiError ? `status ${error.status}` : "transport";
      fail("supersede-close-refused", again === undefined
        ? `PR #${action.number} carries the supersede note; close unconfirmed: state could not be re-read (${why}); rerun the publisher to close it`
        : `PR #${action.number} carries the supersede note and is still open (${why}); rerun the publisher to close it`); }
  }
  if (kept.length) { result.kept = kept; for (const row of kept) console.error(`compat publisher: kept PR #${row.number} open with no note (${row.reason}): replacement ${row.replacement} is blocked or changed since this run published it`); }
  const changes = new Map<string, string | undefined>(verified.map(id => [id, undefined]));
  for (const action of plan.actions) if (action.kind === "update-drift") changes.set(action.id, driftBlock(action));
  for (const pull of result.pullRequests) changes.set(pull.id, undefined);
  if (changes.size) {
    const current = await issue(api, base);
    if (current?.number !== beforeIssue?.number || current?.body !== beforeIssue?.body) fail("issue-moved");
    const body = replaceRows(current?.body ?? data.index.watch.report, changes); await assertBase();
    if (current && body !== current.body) await write("PATCH", `${base}/issues/${current.number}`, { body });
    else if (!current && [...changes.values()].some(Boolean)) await write("POST", `${base}/issues`, { title: AGENT_COMPAT_ISSUE_TITLE, body, labels: ["agent-compat"] });
  }
  result.wrote = wrote;
  return result;
}

/** One line per withheld or refused write, for the tracker. A clean run returns the empty string, so its tracker body is unchanged. */
export function publicationNotes(result: Pick<CompatPublisherResult, "withheld" | "refused" | "held" | "kept">): string {
  const lines = [
    ...(result.withheld ? ["Pull-request writes were withheld because the pull request inventory could not be read in full (pull-inventory-unknown); any rows below are the last available evidence, so check the pull inventory before rerunning."] : []),
    ...(result.refused ?? []).map(row => `Pull-request write refused for ${row.ids.join("+")} ${row.version} (${row.refusal}): the live state changed since preparation; the next run prepares it.`),
    ...(result.held ?? []).map(row => `Old PR #${row.number} (${row.version}) kept open and no smaller same-release PR opened: ${row.members.join(", ")} has no replacement and no explicit cause in this run (candidate row absent).`),
    ...(result.kept ?? []).map(row => `Old PR #${row.number} kept open, no note added (${row.reason}): replacement ${row.replacement} is blocked or no longer the PR this run published.`),
  ];
  return lines.length ? `\n${lines.join("\n")}\n` : "";
}
export function appendNotes(file: string, text: string): void {
  if (!text) return;
  const fd = openSync(file, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd); if (!info.isFile() || info.nlink !== 1 || info.size > JSON_CAP) fail("notes");
    const bytes = Buffer.from(text); let offset = 0;
    while (offset < bytes.length) { const count = writeSync(fd, bytes, offset, bytes.length - offset); if (!count) fail("notes"); offset += count; }
  } finally { closeSync(fd); }
}

/** Only the first-party gh executable is run; no repository or downloaded code executes here. */
export function ghRestAPI(): GithubAPI {
  return { request(method, route, body) {
    if (!/^\/repos\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/|$)/.test(route) || /[\p{Cc}\p{Cf}]/u.test(route)) return Promise.reject(new CompatPublisherError("route"));
    if (!process.env.GITHUB_TOKEN) return Promise.reject(new CompatPublisherError("workflow-token-required"));
    return new Promise((accept, reject) => {
      const args = ["api", "--include", "--method", method, route, ...(body === undefined ? [] : ["--input", "-"])];
      const child = spawn("gh", args, { env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, GH_HOST: "github.com", GH_TOKEN: process.env.GITHUB_TOKEN, LANG: "C", LC_ALL: "C" }, stdio: ["pipe", "pipe", "ignore"] });
      const chunks: Buffer[] = []; let size = 0, overflow = false;
      const timer = setTimeout(() => { overflow = true; child.kill("SIGKILL"); }, 30_000);
      child.stdout.on("data", (chunk: Buffer) => { size += chunk.length; if (size > TOTAL_CAP) { overflow = true; child.kill("SIGKILL"); } else chunks.push(chunk); });
      child.stdin.on("error", () => { /* The child error/close result is authoritative. */ });
      child.once("error", () => { clearTimeout(timer); reject(new CompatPublisherError("github-executable")); });
      child.once("close", code => {
        clearTimeout(timer); if (overflow) { reject(new CompatPublisherError("github-bound")); return; }
        const output = Buffer.concat(chunks).toString("utf8"), split = /\r?\n\r?\n/.exec(output), status = /^HTTP\/[^ ]+ (\d{3})/i.exec(output);
        if (!split || !status) { reject(new CompatPublisherError("github-response")); return; }
        const number = Number(status[1]); if (number < 200 || number >= 300) { reject(new GithubApiError(number)); return; }
        if (code !== 0) { reject(new CompatPublisherError("github-response")); return; }
        const content = output.slice(split.index + split[0].length).trim();
        try { accept(content ? JSON.parse(content) : undefined); } catch { reject(new CompatPublisherError("github-json")); }
      });
      child.stdin.end(body === undefined ? undefined : JSON.stringify(body));
    });
  } };
}
const VALUE_FLAGS = ["--prepared", "--repo", "--source-base", "--retain-rows", "--verified-ids", "--candidate-ids", "--notes"];
/** Every value-taking flag needs a value that is not itself an option, so `--notes --dry-run` can never swallow the flag that keeps a run from writing. Refused before any GitHub request. */
export function parsePublisherArguments(argv: readonly string[]): { fields: Record<string, string>; dryRun: boolean; validateOnly: boolean } {
  const args = [...argv], fields: Record<string, string> = {}; let dryRun = false, validateOnly = false;
  while (args.length) {
    const key = args.shift()!;
    if (key === "--dry-run" && !dryRun) { dryRun = true; continue; }
    if (key === "--validate-only" && !validateOnly) { validateOnly = true; continue; }
    if (!VALUE_FLAGS.includes(key) || fields[key] || !args.length || !args[0] || args[0].startsWith("--")) fail("arguments"); fields[key] = args.shift()!;
  }
  if (fields["--notes"] && (fields["--retain-rows"] || dryRun || validateOnly)) fail("arguments");
  return { fields, dryRun, validateOnly };
}
if (import.meta.main) {
  try {
    const { fields, dryRun, validateOnly } = parsePublisherArguments(process.argv.slice(2));
    const repo = repository(fields["--repo"] ?? process.env.GITHUB_REPOSITORY ?? ""), api = ghRestAPI();
    if (fields["--retain-rows"]) {
      if (fields["--prepared"] || fields["--source-base"] || validateOnly) fail("arguments");
      const previous = await issue(api, `/repos/${repo}`), file = resolve(fields["--retain-rows"]), original = read(file, JSON_CAP).toString("utf8");
      const main = await ref(api, `/repos/${repo}`, "main"); if (!main) fail("main-missing");
      const tree = await snapshot(api, `/repos/${repo}`, main!);
      const manifest = object(object(parse(await blob(api, `/repos/${repo}`, tree, "scripts/compat-receipts/manifest.json"))).entries);
      if ((fields["--verified-ids"] === undefined) !== (fields["--candidate-ids"] === undefined)) fail("arguments");
      const verified = fields["--verified-ids"] === undefined ? [] : parse(Buffer.from(fields["--verified-ids"]!));
      const candidates = fields["--candidate-ids"] === undefined ? [] : parse(Buffer.from(fields["--candidate-ids"]!));
      const merged = retainManagedReceiptRows(original, previous?.body ?? "", confirmedVerified(verified, Object.keys(manifest), []), Object.keys(manifest), confirmedVerified(candidates, Object.keys(manifest), []));
      if (!dryRun && previous?.missingLabel) console.log("missing-label");
      if (dryRun) console.log(merged);
      else {
        const fd = openSync(file, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const info = fstatSync(fd); if (!info.isFile() || info.nlink !== 1 || info.size > JSON_CAP || readFileSync(fd).toString("utf8") !== original) fail("report-moved");
          const bytes = Buffer.from(merged); let offset = 0;
          while (offset < bytes.length) { const count = writeSync(fd, bytes, offset, bytes.length - offset, offset); if (!count) fail("report-write"); offset += count; }
          ftruncateSync(fd, bytes.length);
        } finally { closeSync(fd); }
      }
    } else {
      if (!fields["--prepared"] || !fields["--source-base"] || fields["--verified-ids"] || fields["--candidate-ids"]) fail("arguments");
      const result = await runCompatPublisher({ preparedDir: fields["--prepared"]!, repository: repo, sourceBaseSha: fields["--source-base"]!, dryRun, validateOnly }, api);
      if (fields["--notes"]) appendNotes(resolve(fields["--notes"]), publicationNotes(result));
      if (process.env.COMPAT_REPREPARE === "true" && process.env.GITHUB_OUTPUT && !validateOnly) {
        appendFileSync(process.env.GITHUB_OUTPUT, "wrote=" + String(result.wrote) + "\n");
        if (result.pullRequests.length && process.env.GITHUB_STEP_SUMMARY)
          appendFileSync(process.env.GITHUB_STEP_SUMMARY, "Published " + [...new Set(result.pullRequests.map(pr => pr.number))].map(number => "#" + number).join(", ") + "\n");
      }
      console.log(JSON.stringify(result));
    }
  } catch (error) {
    if (error instanceof MainMoved && process.env.GITHUB_STEP_SUMMARY)
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, error.message + "\n");
    if (error instanceof MainMoved && error.retryable && process.env.COMPAT_REPREPARE === "true" && process.env.GITHUB_OUTPUT) {
      appendFileSync(process.env.GITHUB_OUTPUT, "retry=true\n");
    } else {
      console.error(error instanceof CompatPublisherError || error instanceof GithubApiError ? error.message : "compat publisher input invalid; inspect the trusted preparation before retrying");
      process.exitCode = 1;
    }
  }
}
