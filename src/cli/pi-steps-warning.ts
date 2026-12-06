import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_FILES, DEFAULT_CONFIG } from "../hub/config.ts";

/** #1967 T3: a project file that sets `pi.max_steps` below the default stops real Pi tasks early (measured: 28% of turns use 30 steps or more). Names each file and the key. */
export function piMaxStepsWarning(cwd: string, read: (path: string) => string = path => readFileSync(path, "utf8")): string | undefined {
  const floor = DEFAULT_CONFIG.pi.max_steps, found: string[] = [];
  for (const name of CONFIG_FILES) {
    let value: unknown;
    try { value = (JSON.parse(read(join(cwd, ".agenthub", name))) as { pi?: { max_steps?: unknown } })?.pi?.max_steps; } catch { continue; }
    if (typeof value === "number" && Number.isFinite(value) && value < floor) found.push(`.agenthub/${name} key pi.max_steps = ${value}`);
  }
  return found.length ? `${found.join("; ")} is below the default ${floor}; remove the key or raise it so a real task is not stopped early` : undefined;
}
