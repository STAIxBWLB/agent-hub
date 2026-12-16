import { isAbsolute, join } from "node:path";
import { isRecord } from "../primitives.ts";
import type { TaskAttribution } from "./attribution.ts";
import type { HubEvent } from "./events.ts";
import { scanSkills, skillRead, type SkillRoot } from "./skill-roots.ts";
import { MAX_SKILLS, unobserved, type SkillObservation } from "./skills-telemetry.ts";
import type { SpecReadRow } from "./specs-telemetry.ts";

interface Turn { id: string; attribution: TaskAttribution; private?: boolean }
interface State {
  peer: string;
  task: number;
  cwd: string;
  root?: SkillRoot;
  hidden: boolean;
  emit: (event: HubEvent) => void;
  pending: Map<string, SpecReadRow>;
  reads: Map<string, SpecReadRow>;
}

interface Host {
  privacy(peer: string, task: number): "held" | "private" | "public";
  permitted(id: string, file: string): boolean;
  save(task: number, turn: string, row: SkillObservation): void;
}

// One identity per actual open turn. A late or replayed post cannot match a pre on a replaced turn.
export class SkillObserver {
  private readonly states = new WeakMap<Turn, State>();
  constructor(private readonly host: Host) {}

  start(peer: string, turn: Turn, source: () => { directory?: string; cwd: string }, emit: State["emit"]): void {
    const task = turn.attribution.task;
    if (!task || this.states.has(turn)) return;
    try {
      const privacy = this.host.privacy(peer, task);
      if (privacy === "held") return;
      const hidden = privacy === "private" || !!turn.private || !!turn.attribution.pii;
      const { directory, cwd } = source();
      const inventory = directory ? scanSkills(directory) : undefined;
      const root = inventory?.ids.every(id => this.host.permitted(id, join(inventory.root, id, "SKILL.md"))) ? inventory : undefined;
      const state: State = { peer, task, cwd, root, hidden, emit, pending: new Map(), reads: new Map() };
      this.states.set(turn, state);
      this.publish(turn, state);
    } catch { /* optional telemetry cannot prevent turn start */ }
  }

  private publish(turn: Turn, state: State): void {
    const { peer, task, hidden, root, reads } = state;
    const row: SkillObservation = root ? { skillsAvailableCount: root.ids.length, skillsReadCount: reads.size,
      ...(!hidden ? { skillsAvailable: root.ids, skillsRead: [...reads.values()] } : {}) } : { ...unobserved };
    this.host.save(task, turn.id, row);
    state.emit({ type: "skill_read", task, peer, pii: hidden, ...(turn.private ? { private: true } : {}),
      ...(!hidden ? { turn: turn.id } : {}), ...row });
  }

  private observe(turn: Turn | undefined, file: string, bytes?: Buffer, phase?: "pre" | "post", token?: string): void {
    if (!turn) return;
    const state = this.states.get(turn);
    if (!state?.root || state.task !== turn.attribution.task) return;
    const prior = token && state.pending.get(token);
    if (token) state.pending.delete(token);
    if (phase === "post" && !prior || !file.endsWith("/SKILL.md") || file.split("/").includes("..")) return;
    const privacy = this.host.privacy(state.peer, state.task);
    if (privacy === "held") { this.states.delete(turn); return; }
    state.hidden ||= privacy === "private" || !!turn.private || !!turn.attribution.pii;
    const target = isAbsolute(file) ? file : join(state.cwd, file);
    const row = skillRead(state.root, target, bytes);
    if (!row || !this.host.permitted(row.id, target)) return;
    if (phase === "pre") {
      if (token && state.pending.size < MAX_SKILLS) state.pending.set(token, row);
      return;
    }
    if (prior && (prior.id !== row.id || prior.sha256 !== row.sha256)) return;
    if (state.reads.get(row.id)?.sha256 === row.sha256) return;
    state.reads.delete(row.id);
    state.reads.set(row.id, row);
    this.publish(turn, state);
  }

  hook(turn: Turn | undefined, phase: unknown, token: unknown, tool: unknown, input: unknown): void {
    if (tool !== "Read" || phase !== "pre" && phase !== "post" || typeof token !== "string" || !token || token.length > 256) return;
    try {
      this.observe(turn, isRecord(input) && typeof input.file_path === "string" ? input.file_path : "", undefined, phase, token);
    } catch { /* never change native hook outcomes */ }
  }

  command(turn: Turn | undefined, item: unknown): void {
    if (!isRecord(item) || item.type !== "commandExecution" || item.status !== "completed" || item.exitCode !== 0
      || !Array.isArray(item.commandActions) || item.commandActions.length > MAX_SKILLS) return;
    for (const action of item.commandActions) {
      if (!isRecord(action) || action.type !== "read" || typeof action.path !== "string") continue;
      // A command may run in a different working directory from the peer.
      if (!isAbsolute(action.path) && (typeof item.cwd !== "string" || !isAbsolute(item.cwd) || action.path.split("/").includes(".."))) continue;
      const file = isAbsolute(action.path) ? action.path : join(item.cwd as string, action.path);
      try { this.observe(turn, file); } catch { /* unavailable manifest */ }
    }
  }

  local(turn: Turn | undefined, file: string, bytes: Buffer): void {
    try { this.observe(turn, file, bytes); } catch { /* never change local tool outcomes */ }
  }
}
