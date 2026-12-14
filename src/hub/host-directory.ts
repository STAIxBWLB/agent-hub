import { lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { shellQuote } from "../primitives.ts";

/** The tokenless host trusts this directory. Never change permissions on an existing path. */
export function ensureHostDirectory(home: string): void {
  const dir = join(home, "hosts");
  try { mkdirSync(dir, { recursive: true, mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const info = lstatSync(dir);
  if (!info.isDirectory()) throw new Error(`shared host path ${dir} must be a real directory. Replace it with a directory you own before running chmod 700 ${shellQuote(dir)}`);
  if (info.uid !== process.getuid?.()) throw new Error(`shared host directory ${dir} must belong to the current user. Verify ownership before running chmod 700 ${shellQuote(dir)}`);
  if ((info.mode & 0o077) !== 0) throw new Error(`shared host directory ${dir} allows group or other access. Run chmod 700 ${shellQuote(dir)} and retry`);
}
