// #1856 T2 AC2: the single offline `sdlc` row of `ahub doctor`. It reads the file on disk and, when the hub is up, the hub's own offline audit; it never calls GitHub.
import type { DoctorCheck } from "./output.ts";
import { loadSdlc } from "../hub/sdlc.ts";
import type { SdlcCheckReport } from "../hub/sdlc-check.ts";

/** Pure: the running hub's offline report (when reachable) and the file's parse state in, one Config row out. Only a file that does not parse fails the row. */
export function sdlcDoctorRow(input: { report?: Pick<SdlcCheckReport, "rows" | "withheld">; file: { present: boolean; mode?: string; error?: string }; hubUp: boolean }): DoctorCheck {
  const name = "sdlc", section = "Config" as const, next = "run ahub sdlc check for the causes and next steps";
  if (input.file.error) return { name, section, level: "fail", detail: `.agenthub/sdlc.toml does not parse: ${input.file.error.slice(0, 160)}; fix it and run ahub restart, then ${next}` };
  const parts = [input.file.present ? `mode ${input.file.mode}` : "no .agenthub/sdlc.toml (lifecycle off)"];
  const rows = input.report?.rows ?? [];
  const restart = rows.find(row => row.id === "restart");
  if (restart?.state === "warn") parts.push("restart pending");
  const bindings = rows.filter(row => row.section === "bindings" && row.state === "warn").length;
  if (bindings) parts.push(`${bindings} binding warning${bindings === 1 ? "" : "s"}`);
  const roles = rows.filter(row => row.id.startsWith("role ") && row.state === "warn").length;
  if (roles) parts.push(`${roles} role${roles === 1 ? "" : "s"} unrostered`);
  if (!input.hubUp) parts.push("hub not running, so restart and bindings are not read");
  const warn = !input.file.present || input.file.mode === "off" || restart?.state === "warn" || bindings > 0 || roles > 0 || !input.hubUp;
  return { name, section, level: warn ? "warn" : "ok", detail: `${parts.join("; ")}${warn ? `; ${next}` : ""}` };
}

/** The file's own state, read without a hub or a network call. */
export function readSdlcFile(cwd: string, version?: string): { present: boolean; mode?: string; error?: string } {
  try { const config = loadSdlc(cwd, version); return { present: Bun.file(`${cwd}/.agenthub/sdlc.toml`).size > 0 || config.mode !== "off", mode: config.mode }; }
  catch (error) { return { present: true, error: error instanceof Error ? error.message : "unreadable" }; }
}
