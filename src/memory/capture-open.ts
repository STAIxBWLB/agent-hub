import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { CaptureStore, captureShardDir, memoryBase, type CaptureOptions } from "@staix/agent-mem";

/** The bound agent-mem puts on a config file. */
const CONFIG_BYTES = 64 * 1024;
/**
 * One JSON settings file as it is now, or null when there is none. agent-mem reads a limits file it cannot use as "no settings",
 * which drops an offload hold and lets the next append delete rows, so here anything but absence or valid JSON throws and nothing is captured (#2523).
 * The bytes count because a rewrite inside one clock tick can keep every stat field; ctime counts because access can be lost and restored between two reads.
 * `link` says that agent-mem follows a link at this path. Where it does not, a linked file is not the setting it would use, so that throws as well.
 */
function settingsFile(path: string, link = false): { state: string; value: unknown } | null {
  if (!lstatSync(path, { throwIfNoEntry: false })) return null;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | (link ? 0 : constants.O_NOFOLLOW));
  try {
    const stat = fstatSync(fd, { bigint: true });
    // The file can grow after the stat, so the read has its own bound.
    const data = Buffer.alloc(CONFIG_BYTES + 1);
    let size = 0;
    if (stat.isFile()) for (let n; size < data.length && (n = readSync(fd, data, size, data.length - size, null)) > 0;) size += n;
    if (!stat.isFile() || size > CONFIG_BYTES) throw new Error("a capture settings file is not a bounded regular file");
    const text = data.toString("utf8", 0, size);
    return { state: [stat.dev, stat.ino, stat.ctimeNs, text].join(":"), value: JSON.parse(text) };
  } finally { closeSync(fd); }
}

/** A file agent-mem reads as "no settings" when it does not hold an object. The other files have their own shape, which agent-mem checks and refuses itself. */
function limitsFile(path: string, link = false): string | undefined {
  const file = settingsFile(path, link);
  if (file && (!file.value || typeof file.value !== "object" || Array.isArray(file.value))) throw new Error("a capture settings file does not hold a JSON object");
  return file?.state;
}

/**
 * The home and shard files that set the limits, offload hold and policy of a store opened with these options. Throws when one cannot be used.
 * A repository settings file is not in it: only a Record's store has a `cwd`, and it is opened for one answer.
 * ponytail: which file may be a link follows the agent-mem 0.68 readers; replace this with a check from agent-mem once it exports one.
 */
export function captureSettings(options: CaptureOptions): string {
  const base = options.memoryDir ?? memoryBase(options.home);
  // Read the identity here, never through machineId(): that writes, and only the store's constructor checks first that this version may.
  const id = options.machine ?? (settingsFile(join(base, "machine.json"), true)?.value as { id?: unknown } | null | undefined)?.id;
  const shard = typeof id === "string" && /^[0-9a-f]{16}$/.test(id) ? captureShardDir(base, options.project, id) : undefined;
  return JSON.stringify([shard, options.capMb, options.retentionDays,
    ...["formats.json", "amem.config.json", "settings.json"].map(name => settingsFile(join(base, name))?.state), limitsFile(join(base, "capture-config.json"), true),
    ...(shard ? [limitsFile(join(shard, "config.json"), true), limitsFile(join(shard, "capture-config.json"))] : [])]);
}

/**
 * The only way this package opens a capture store for writing. An open store keeps the settings it read and appends evict by them,
 * so it is returned only when they were usable and the same before and after it opened (#2523).
 */
export function openCaptureStore(options: CaptureOptions, settings = captureSettings(options)): { store: CaptureStore; settings: string } {
  for (let attempt = 0; attempt < 3; attempt++) {
    const store = new CaptureStore(options);
    let keep = false;
    try {
      const opened = captureSettings(options);
      keep = opened === settings;
      if (keep) return { store, settings };
      settings = opened;
    } finally { if (!keep) store.close(); }
  }
  throw new Error("the capture settings kept changing while the store opened");
}
