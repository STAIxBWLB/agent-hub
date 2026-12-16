import { isRecord, sha256Hex } from "../primitives.ts";
import type { SpecReadRow } from "./specs-telemetry.ts";

export const MAX_SKILLS = 128;
type Count = number | "unobserved";
export type SkillObservation = {
  skillsAvailableCount: Count;
  skillsReadCount: Count;
  skillsAvailable?: string[];
  skillsRead?: SpecReadRow[];
};
export const unobserved: SkillObservation = { skillsAvailableCount: "unobserved", skillsReadCount: "unobserved" };

export function skillId(value: unknown): value is string {
  return typeof value === "string" && value.length <= 128 && /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(value);
}

// One inventory and cumulative distinct reads within a turn. A missing array is never evidence of zero reads.
export function parseSkills(value: unknown, hidden: boolean): SkillObservation | undefined {
  if (!isRecord(value)) return;
  const { skillsAvailableCount: available, skillsReadCount: read, skillsAvailable: ids, skillsRead: reads } = value;
  if (available === "unobserved" && read === "unobserved") return { ...unobserved };
  if (typeof available !== "number" || !Number.isSafeInteger(available) || available < 0 || available > MAX_SKILLS
    || typeof read !== "number" || !Number.isSafeInteger(read) || read < 0 || read > available) return;
  const counts = { skillsAvailableCount: available, skillsReadCount: read };
  if (hidden) return counts;
  if (!Array.isArray(ids) || ids.length !== available || !ids.every(skillId) || new Set(ids).size !== available
    || !Array.isArray(reads) || reads.length !== read) return;
  const byId = new Map<string, SpecReadRow>();
  for (const row of reads) {
    if (!isRecord(row) || !skillId(row.id) || !ids.includes(row.id) || byId.has(row.id)
      || typeof row.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(row.sha256)) return;
    byId.set(row.id, { id: row.id, sha256: row.sha256 });
  }
  return { ...counts, skillsAvailable: ids, skillsRead: [...byId.values()] };
}

// Unobserved turns or an over-cap union invalidate the task ratio. Without identifiers we can only
// give a lower bound (largest observed count), never sum overlapping exposures or cumulative reads.
export function mergeSkills(prior: SkillObservation | undefined, next: SkillObservation): SkillObservation {
  if (!prior) return next;
  if (prior.skillsAvailableCount === "unobserved" || next.skillsAvailableCount === "unobserved"
    || prior.skillsReadCount === "unobserved" || next.skillsReadCount === "unobserved") return { ...unobserved };
  if (!prior.skillsAvailable || !next.skillsAvailable) return {
    skillsAvailableCount: Math.max(prior.skillsAvailableCount, next.skillsAvailableCount),
    skillsReadCount: Math.max(prior.skillsReadCount, next.skillsReadCount),
  };
  const ids = [...new Set([...prior.skillsAvailable, ...next.skillsAvailable])].sort();
  if (ids.length > MAX_SKILLS) return { ...unobserved };
  const reads = new Map(prior.skillsRead?.map(row => [row.id, row]));
  // A cumulative snapshot from a parallel turn may carry an older digest than the last actual read.
  const latest = next.skillsRead?.at(-1);
  for (const row of next.skillsRead ?? []) if (row === latest || !reads.has(row.id)) reads.set(row.id, row);
  return { skillsAvailableCount: ids.length, skillsReadCount: reads.size, skillsAvailable: ids, skillsRead: [...reads.values()] };
}

export function skillFields(row: SkillObservation, hidden: boolean) {
  const { skillsAvailableCount, skillsReadCount } = row;
  const counts = { skillsAvailableCount, skillsReadCount, skillsReadRatio: null };
  if (hidden || !row.skillsAvailable || !row.skillsRead) return counts;
  return { ...counts, skillsReadRatio: row.skillsAvailable.length ? row.skillsRead.length / row.skillsAvailable.length : null,
    skillsAvailable: row.skillsAvailable.map(id => sha256Hex(id)),
    skillsRead: row.skillsRead.map(({ id, sha256 }) => ({ id: sha256Hex(id), sha256 })) };
}
