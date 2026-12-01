import { createHash } from "node:crypto";
import { realPath } from "./project.ts";

/**
 * A short tag of a home for a state file name (`claude-usage.<tag>.json`). A hash, so no path is in a file name, and equal for every spelling of one existing home (symlinks resolved).
 * Kept in its own module: the statusline tee runs on every status redraw and may not import the adapter registry that `accounts.ts` reaches through `instances.ts`.
 */
export const homeTag = (home: string): string => {
  let path: string;
  try { path = realPath(home); } catch { path = home; }
  return createHash("sha256").update(path).digest("hex").slice(0, 16);
};
