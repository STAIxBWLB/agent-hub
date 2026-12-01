import type { AgentVersionRow } from "./agents.ts";
import type { CompatId } from "../adapters/compat.ts";
import { Report, type Span } from "./console-state.ts";
import { grid, s } from "./sdlc-output.ts";

export function renderAgents(rows: readonly AgentVersionRow[], columns?: number, ascii = false): Span[][] {
  if (!rows.length) return [[{ text: "no native agents" }]];
  const items = rows.map(({ id, verdict, policy }) => [
    s(id, "info"), s(verdict.version ?? "-"), s(verdict.state, verdict.ok ? "success" : "attention"),
    s(policy), s(verdict.ok ? verdict.note ?? "" : verdict.reason),
  ]);
  return new Report(columns, ascii).titled("ahub", "Agents")
    .section("Versions", String(rows.length)).append(grid(["AGENT", "VERSION", "STATE", "POLICY", "DETAIL"], items, columns)).lines();
}

export interface LatestRow { id: CompatId; version?: string; state: string; answer: string }
/** #1808 T5: what `ahub agents --latest` prints: per CLI, whether the newest release verifies the version installed here. Advice only. */
export function renderAgentsLatest(rows: readonly LatestRow[], release: string, columns?: number, ascii = false): Span[][] {
  const items = rows.map(({ id, version, state, answer }) => [s(id, "info"), s(version ?? "-"), s(state, state === "refused" ? "attention" : "info"), s(answer, answer.startsWith("verified") ? "success" : "info")]);
  return new Report(columns, ascii).titled("ahub", "Agents against the newest release")
    .section("Release", release).append(grid(["AGENT", "VERSION", "STATE", "NEWEST RELEASE"], items, columns))
    .note("Advice only: this changes nothing here. A version the newest release verifies is accepted after you move to that release; until then ahub agents trust <id> <version> accepts one exact version on this machine.").lines();
}
