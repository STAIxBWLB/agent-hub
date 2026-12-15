import { createHash } from "node:crypto";
import type { Task } from "./board.ts";
import type { CodeFacts, CodeFactResult, CodeSymbol } from "./code-facts.ts";
import type { ReviewBrief } from "./review-brief.ts";
import { isRecord } from "../primitives.ts";

export function leanConfig(value: unknown): { mode: "off" | "advise" } {
  if (!isRecord(value)) throw new Error("sdlc.lean: expected a table");
  for (const key of Object.keys(value)) if (key !== "mode") throw new Error("sdlc.lean." + key + ": unknown field");
  const mode = value.mode === undefined ? "off" : value.mode;
  if (mode !== "off" && mode !== "advise") throw new Error("sdlc.lean.mode: expected off or advise");
  return { mode };
}

type Observation = CodeFactResult<CodeSymbol[]>;
interface Host {
  facts: Pick<CodeFacts, "leanIdentity" | "changedSymbolsLean">;
  observations: Map<string, Observation>;
  get: (id: number) => Task | undefined;
  eligible: (task: Task, root: string) => boolean;
  allowed: (text: string) => boolean;
  policy: () => number;
}

const unavailable = { state: "unknown", provider: "alean" } as const;

/** Keep the submitted packet separate from the previous board head until Tasks commits it. */
export class LeanReview {
  constructor(private readonly host: Host) {}

  private subject(task: Task, root: string, brief: ReviewBrief) {
    if (!task.owner || task.refs.commit !== brief.head || brief.withheld || brief.ledgerSkipsPrivatePaths
      || !this.host.eligible(task, root)) return;
    const stored = this.host.get(task.id);
    if (!stored || stored.created !== task.created || stored.owner !== task.owner || !this.host.eligible(stored, root)) return;
    const paths = brief.reviewable.map(file => file.path);
    if (!paths.length || !paths.every(this.host.allowed)) return;
    const provider = this.host.facts.leanIdentity(root, brief.mergeBase, brief.head, paths);
    const acceptance = stored.history.findLastIndex(entry => entry.event === "accepted");
    const key = createHash("sha256").update(JSON.stringify([provider, this.host.policy(), task.id, task.created, task.owner, acceptance,
      task.refs.repo, task.sdlc?.repo, task.sdlc?.pr, root, brief.head, brief.mergeBase, paths])).digest("hex");
    return { key, paths, stored, provider };
  }

  async prepare(task: Task, root: string, brief: ReviewBrief): Promise<() => boolean> {
    try {
      const bound = this.subject(task, root, brief);
      if (!bound) return () => false;
      const { key, paths, stored } = bound;
      let revoked = false;
      const current = () => {
        if (revoked) return false;
        try {
          const now = this.subject(task, root, brief);
          if (now?.key === key && now.stored.history.length === stored.history.length && now.stored.updated === stored.updated
            && now.stored.state === stored.state && now.stored.refs.commit === stored.refs.commit) return true;
        } catch { /* unavailable */ }
        revoked = true;
        this.host.observations.delete(key);
        return false;
      };
      if (bound.provider && !this.host.observations.has(key)) {
        const result = await this.host.facts.changedSymbolsLean(root, root, brief.mergeBase, brief.head, paths,
          { current, allowed: this.host.allowed, binding: key });
        if (current() && result.state === "known") this.host.observations.set(key, result);
      }
      return current;
    } catch { return () => false; }
  }

  lookup(task: Task, root: string, brief: ReviewBrief): Observation {
    try {
      const bound = this.subject(task, root, brief);
      if (bound?.provider && bound.stored.refs.commit === brief.head) return this.host.observations.get(bound.key) ?? unavailable;
    } catch { /* optional evidence */ }
    return unavailable;
  }
}
