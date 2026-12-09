import { randomBytes } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";

export function eventEpochPath(file: string): string {
  return join(dirname(file), "events.epoch");
}

export function isEventEpoch(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{32}$/.test(value);
}

export function readEventEpoch(file: string): string | undefined {
  try {
    const epoch = readFileSync(eventEpochPath(file), "utf8").trim();
    if (!isEventEpoch(epoch)) throw new Error("invalid events.epoch");
    return epoch;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function publishEventEpoch(file: string): void {
  const target = eventEpochPath(file);
  const epoch = randomBytes(16).toString("hex");
  const temp = target + "." + epoch + ".tmp";
  writeFileSync(temp, epoch + "\n", { flag: "wx", mode: 0o600 });
  try { renameSync(temp, target); }
  catch (error) {
    try { rmSync(temp); } catch { /* preserve the publish error */ }
    throw error;
  }
}
