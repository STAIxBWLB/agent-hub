/** Person-owned exposure only; committed/shared config cannot enroll or expose a hub. */
import { closeSync, constants, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { AccessServiceTokenConfig } from "../omniroute/access.ts";
import { configRefusal } from "../hub/config-trust.ts";

const ID = /^[a-z][a-z0-9-]{0,31}$/;
export function roomName(value: unknown): string {
  if (typeof value !== "string" || !ID.test(value)) throw new Error("room: invalid_name");
  return value;
}
export function exposedPeers(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 64 || value.some(x => typeof x !== "string" || !ID.test(x) || ["hub", "digest"].includes(x))) throw new Error("room: invalid_exposure");
  return [...new Set(value as string[])].sort();
}
function checkAccess(value: unknown): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("room: invalid_config");
  const config = value as Partial<AccessServiceTokenConfig>;
  if (Object.keys(value).some(key => !["access_hosts", "cf_client_id_file", "cf_client_secret_file"].includes(key))
    || !Array.isArray(config.access_hosts) || config.access_hosts.some(host => typeof host !== "string" || !host)
    || [config.cf_client_id_file, config.cf_client_secret_file].some(file => file !== undefined && (typeof file !== "string" || !isAbsolute(file)))) {
    throw new Error("room: invalid_config");
  }
}
export class RoomPolicy {
  constructor(private readonly cwd: string) {}
  private read(): Record<string, any> {
    const dir = join(this.cwd, ".agenthub"), file = join(dir, "config.local.json");
    if (configRefusal(this.cwd, "config.local.json")) throw new Error("room: untrusted_config");
    if (existsSync(dir) && (lstatSync(dir).isSymbolicLink() || !lstatSync(dir).isDirectory())) throw new Error("room: untrusted_config");
    if (!existsSync(file)) return {};
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 1_048_576) throw new Error("room: untrusted_config");
    const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("room: invalid_config");
    const config = raw as Record<string, any>;
    if (config.rooms !== undefined) {
      if (!config.rooms || typeof config.rooms !== "object" || Array.isArray(config.rooms) || Object.keys(config.rooms).filter(key => key !== "ack_timeout_s" && key !== "queue_ttl_h").length > 64) throw new Error("room: invalid_config");
      for (const [name, row] of Object.entries(config.rooms)) {
        if (name === "ack_timeout_s" || name === "queue_ttl_h") {
          if (!Number.isSafeInteger(row) || (row as number) < 1 || (row as number) > (name === "ack_timeout_s" ? 86400 : 168)) throw new Error("room: invalid_config");
          continue;
        }
        roomName(name);
        if (!row || typeof row !== "object" || Array.isArray(row) || Object.keys(row).some(key => key !== "expose" && key !== "access")) throw new Error("room: invalid_config");
        const settings = row as { expose?: unknown; access?: unknown };
        exposedPeers(settings.expose ?? []);
        if (settings.access !== undefined) checkAccess(settings.access);
      }
    }
    return config;
  }
  // ponytail: each policy read repeats hardened Git/file probes (up to 64 rooms);
  // proof/effect fences can read more than once per publication. Profile before
  // replacing these reads with per-turn/stat-keyed snapshots that keep effect fences fresh.
  get(name: string): string[] {
    roomName(name);
    try { return exposedPeers(this.read().rooms?.[name]?.expose ?? []); }
    catch { return []; } // Loss of trust revokes exposure, never widens it.
  }
  access(name: string): AccessServiceTokenConfig | undefined {
    try { return this.read().rooms?.[roomName(name)]?.access; }
    catch { return undefined; }
  }
  timing(): { ackTimeoutMs: number; ttlMs: number } {
    const rooms = this.read().rooms ?? {};
    return { ackTimeoutMs: (rooms.ack_timeout_s ?? 600) * 1000, ttlMs: (rooms.queue_ttl_h ?? 24) * 3_600_000 };
  }
  private prepare(name: string, peers: string[]): { config: Record<string, any>; bytes: string } {
    roomName(name); const expose = exposedPeers(peers), config = this.read();
    const rooms = { ...config.rooms, [name]: { ...config.rooms?.[name], expose } };
    if (Object.keys(rooms).filter(key => key !== "ack_timeout_s" && key !== "queue_ttl_h").length > 64) throw new Error("room: config_full");
    const bytes = JSON.stringify({ ...config, rooms }, null, 2) + "\n";
    if (Buffer.byteLength(bytes) > 1_048_576) throw new Error("room: config_full");
    return { config, bytes };
  }
  assertWritable(name: string, peers: string[], current: () => boolean): void {
    this.prepare(name, peers);
    if (!current()) throw new Error("room: state_changed");
  }
  set(name: string, peers: string[], current: () => boolean): void {
    const { config, bytes } = this.prepare(name, peers);
    const dir = join(this.cwd, ".agenthub"), file = join(dir, "config.local.json");
    if (!current()) throw new Error("room: state_changed");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const temporary = join(dir, `.room-${crypto.randomUUID()}.tmp`);
    let fd: number | undefined;
    try {
      fd = openSync(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      writeFileSync(fd, bytes); fsyncSync(fd); closeSync(fd); fd = undefined;
      if (!current() || configRefusal(this.cwd, "config.local.json") || JSON.stringify(this.read()) !== JSON.stringify(config)) throw new Error("room: state_changed");
      renameSync(temporary, file);
    } finally {
      if (fd !== undefined) closeSync(fd);
      try { unlinkSync(temporary); } catch { /* renamed or not created */ }
    }
  }
}
