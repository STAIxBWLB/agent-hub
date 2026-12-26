import { execFile } from "node:child_process";
import { constants, closeSync, fstatSync, lstatSync, openSync, readSync, type Stats } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { registeredProjects } from "../hub/registry.ts";
import { realPath } from "../hub/project.ts";
import { projectLocation, validUrl } from "./gateway-endpoint.ts";
import { choicesFor, currentServingDecision, resolveServingDecision, servingId, type ServingRoles } from "./serving-evidence.ts";

const run = promisify(execFile);
const MAX_BYTES = 64 * 1024;
const READ_TIMEOUT_MS = 3000;
const MAX_REPORT_BYTES = 1024 * 1024;
type Grant = { gateway: string; urls: string[]; keyFile: string };
type Policy = { scope: string; roles: ServingRoles; gateways: Grant[] };
export interface ServingSource {
  grant: Grant; scope: string; roles: ServingRoles; urls: string[]; source: string;
  home: string; dot: string; stamp: string; command: string; keyIdentity: string;
}
function verify(ok: unknown): asserts ok {
  if (!ok) throw new Error("untrusted serving source");
}
function identity(s: Stats) { return [s.dev, s.ino, s.ctimeMs, s.size, s.mode].join(":"); }

function trusted(file: string, kind: "command" | "data" | "directory", projects: ReturnType<typeof registeredProjects>) {
  verify(isAbsolute(file) && realPath(file) === file && !projectLocation(file, projects));
  const s = lstatSync(file);
  verify(s.uid === process.getuid?.() && !(s.mode & 0o022));
  if (kind === "directory") verify(s.isDirectory());
  else {
    const parent = lstatSync(dirname(file));
    verify(parent.isDirectory() && parent.uid === s.uid && !(parent.mode & 0o022) && s.isFile() && s.nlink === 1);
    if (kind === "command") verify(s.mode & 0o100);
    else verify(!(s.mode & 0o077) && s.size <= MAX_BYTES);
  }
  return s;
}

// The launcher can be a cask link. Its intermediate links only locate the
// program. Execute the validated, physical target, never the mutable launcher.
function servingCommand(home: string, projects: ReturnType<typeof registeredProjects>) {
  const named = join(home, ".local/bin/dot");
  verify(isAbsolute(named) && !projectLocation(named, projects));
  const entry = lstatSync(named);
  if (entry.isSymbolicLink()) {
    const parent = lstatSync(dirname(named));
    verify(entry.uid === process.getuid?.() && parent.isDirectory() && parent.uid === entry.uid && !(parent.mode & 0o022));
  }
  const dot = realPath(named);
  const command = identity(trusted(dot, "command", projects));
  return { dot, command };
}

function readPrivate(file: string, projects: ReturnType<typeof registeredProjects>, expected?: string) {
  const before = trusted(file, "data", projects);
  verify(expected === undefined || identity(before) === expected);
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const bytes = Buffer.alloc(before.size);
    verify(identity(before) === identity(fstatSync(fd)) &&
      readSync(fd, bytes, 0, bytes.length, 0) === bytes.length &&
      identity(before) === identity(fstatSync(fd)) && identity(before) === identity(lstatSync(file)));
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } finally { closeSync(fd); }
}

export function scopedKey(source: ServingSource) {
  const key = readPrivate(source.grant.keyFile, registeredProjects(), source.keyIdentity).trim();
  verify(key && !/[\s\p{Cc}]/u.test(key));
  return key;
}

function policyAt(file: string, projects: ReturnType<typeof registeredProjects>): Policy {
  const data = JSON.parse(readPrivate(file, projects));
  const scope = servingId(data.scope);
  const roles = { coding: servingId(data.roles.coding), fast: servingId(data.roles.fast) };
  verify(Array.isArray(data.gateways) && data.gateways.length && data.gateways.length <= 16);
  const names = new Set(), endpoints = new Set(), keys = new Set();
  const gateways = data.gateways.map((g: Grant) => {
    const gateway = servingId(g.gateway);
    verify(!names.has(gateway) && isAbsolute(g.keyFile) && !keys.has(g.keyFile));
    names.add(gateway);
    keys.add(g.keyFile);
    verify(Array.isArray(g.urls) && g.urls.length && g.urls.length <= 8 && g.urls.every(validUrl));
    for (const url of g.urls) {
      verify(new URL(url).href === url && !endpoints.has(url));
      endpoints.add(url);
    }
    return { gateway, urls: g.urls, keyFile: g.keyFile };
  });
  return { scope, roles, gateways };
}

// The grant authorizes destinations and keys. Only dot selects models and the
// endpoint reader selects URLs. A pin has to identify a single whole gateway.
export function servingSource(file: string, status: { source: string; urls: string[]; gateway?: string; warning?: string }): ServingSource {
  const home = process.env.HOME;
  verify(home && status.urls.length && !status.warning);
  const dir = join(home, ".local/share/dotfiles/ai");
  const projects = registeredProjects();
  const policy = policyAt(file, projects);
  verify(status.urls.length <= 8);
  const urls = status.urls.map(u => u.replace(/\/$/, ""));
  const grant = policy.gateways.find(g => urls.every(u => g.urls.includes(u)));
  verify(grant && (status.source === "machine record" ? status.gateway === grant.gateway : ["env", "project"].includes(status.source)));
  const directory = identity(trusted(dir, "directory", projects));
  const keyIdentity = identity(trusted(grant.keyFile, "data", projects));
  const { dot, command } = servingCommand(home, projects);
  const records = ["decisions.json", "adoptions.json", "model-profiles.json"].map(name => {
    const path = join(dir, name), s = lstatSync(path, { throwIfNoEntry: false });
    if (!s) return;
    verify(s.isFile() && s.nlink === 1 && s.uid === process.getuid?.() && !(s.mode & 0o077) && !projectLocation(path, projects));
    return identity(s);
  });
  const stamp = JSON.stringify([policy, urls, status.source, home, dot, command, directory, records, keyIdentity]);
  return { grant, urls, source: status.source, scope: policy.scope, roles: policy.roles, home, dot, stamp, command, keyIdentity };
}

/** Fixed offline verbs only. No inherited loader options, credentials, checkout cwd or shell. */
export async function readServingEvidence(source: ServingSource) {
  const { home, dot, scope, roles, grant } = source;
  const end = performance.now() + READ_TIMEOUT_MS;
  const read = async (...args: string[]) => {
    const target = servingCommand(home, registeredProjects());
    verify(target.dot === dot && target.command === source.command);
    const timeout = Math.floor(end - performance.now());
    verify(timeout > 0);
    const { stdout } = await run(dot, ["ai", ...args, "--json"], { cwd: home,
      env: { HOME: home, PATH: "/usr/bin:/bin" }, timeout, killSignal: "SIGKILL", maxBuffer: MAX_REPORT_BYTES });
    return JSON.parse(stdout) as unknown;
  };
  const list = await read("eval", "decisions", "list");
  const id = servingId(currentServingDecision(list, scope).id);
  const show = await read("eval", "decisions", "show", id);
  const choices = choicesFor(show, scope, roles);
  const adoptions = await read("eval", "adoptions", id);
  const profiles = new Map<string, unknown>();
  for (const choice of choices) for (const selection of choice.selections) {
    const profile = servingId(selection.profile);
    if (!profiles.has(profile)) profiles.set(profile, await read("models", "profiles", "show", profile));
  }
  return resolveServingDecision({ list, show, scope, gateway: grant.gateway, roles, adoptions, profiles });
}
