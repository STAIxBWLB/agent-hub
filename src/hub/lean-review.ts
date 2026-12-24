import type { Task } from "./board.ts";
import type { CodeFacts, CodeFactResult, CodeSymbol } from "./code-facts.ts";
import type { ReviewBrief } from "./review-brief.ts";
import { sha256Hex } from "../primitives.ts";
import { deltaRangeKey, type LeanDelta } from "./lean-quality-delta.ts";

type Observation = CodeFactResult<CodeSymbol[]>;
type Packet = Pick<ReviewBrief, "head" | "mergeBase" | "withheld" | "ledgerSkipsPrivatePaths"> & { reviewable: { path: string }[] };
const DELTA_LIMIT = 64;
interface Host {
  facts: Pick<CodeFacts, "leanIdentity" | "changedSymbolsLean"> & Partial<Pick<CodeFacts, "selectLeanVersion">> & Partial<Pick<CodeFacts, "qualityDelta">>;
  observations: Map<string, Observation>;
  get: (id: number) => Task | undefined;
  eligible: (task: Task, root: string) => boolean;
  allowed: (text: string) => boolean;
  policy: () => number;
}

const unavailable = { state: "unknown", provider: "alean" } as const;
type Selection = Parameters<CodeFacts["leanIdentity"]>[4];

/** Keep the submitted packet separate from the previous board head until Tasks commits it. */
export class LeanReview {
  constructor(private readonly host: Host) {}

  private readonly submitted = new Map<number, { key: string; packet: Packet; range: string }>();
  private readonly ranges = new Map<string, { answer?: string }>();
  private readonly reports = new Map<string, LeanDelta>();
  private queue = Promise.resolve();
  private pending = 0;

  /** The version each review selected for itself, bound to its task, root and head. A failed or busy probe of another review never touches it. */
  private readonly selected = new Map<string, NonNullable<Selection>>();
  private selectionKey = (task: Task, root: string, head: string) => JSON.stringify([task.id, root, head]);

  /** `selection` null means none: the binding as it stands before any probe. Absent: this review's own stored selection. */
  private subject(task: Task, root: string, brief: Packet, selection?: Selection | null) {
    if (!task.owner || task.refs.commit !== brief.head || brief.withheld || brief.ledgerSkipsPrivatePaths
      || !this.host.eligible(task, root)) return;
    const stored = this.host.get(task.id);
    if (!stored || stored.created !== task.created || stored.owner !== task.owner || !this.host.eligible(stored, root)) return;
    const paths = brief.reviewable.map(file => file.path);
    if (!paths.length || !paths.every(this.host.allowed)) return;
    const chosen = selection === undefined ? this.selected.get(this.selectionKey(task, root, brief.head)) : selection ?? undefined;
    const provider = this.host.facts.leanIdentity(root, brief.mergeBase, brief.head, paths, chosen);
    const acceptance = stored.history.findLastIndex(entry => entry.event === "accepted");
    const key = sha256Hex(JSON.stringify([provider, this.host.policy(), task.id, task.created, task.owner, acceptance,
      task.refs.repo, task.sdlc?.repo, task.sdlc?.pr, root, brief.head, brief.mergeBase, paths]));
    return { key, paths, stored, provider };
  }

  /** Keep only screened packet paths, never review text. Serialize distinct ranges without holding up a submission. */
  private schedule(task: Task, root: string, brief: ReviewBrief, bound: NonNullable<ReturnType<LeanReview["subject"]>>): void {
    if (!this.host.facts.qualityDelta || !bound.provider) return;
    const { key, paths, stored } = bound;
    const packet = { head: brief.head, mergeBase: brief.mergeBase, reviewable: paths.map(path => ({ path })), withheld: 0 };
    const range = deltaRangeKey(bound.provider, root, this.host.policy());
    this.submitted.set(task.id, { key, packet, range });
    if (this.submitted.size > DELTA_LIMIT) this.submitted.delete(this.submitted.keys().next().value!);
    if (this.ranges.has(range) || this.pending >= DELTA_LIMIT) return;
    if (this.ranges.size >= DELTA_LIMIT) {
      const oldest = this.ranges.keys().next().value!;
      const answer = this.ranges.get(oldest)?.answer;
      if (answer) this.reports.delete(answer);
      this.ranges.delete(oldest);
    }
    const slot: { answer?: string } = {};
    this.ranges.set(range, slot);
    const valid = () => {
      try {
        if (this.ranges.get(range) !== slot || this.submitted.get(task.id)?.key !== key) return false;
        const now = this.subject(task, root, packet);
        if (now?.key !== key || !now.provider || deltaRangeKey(now.provider, root, this.host.policy()) !== range) return false;
        // During a background read the admitted done may have replaced the previous board head with the staged one.
        return now.stored.refs.commit === packet.head ? this.subject(now.stored, root, packet)?.key === key
          : now.stored.updated === stored.updated && now.stored.history.length === stored.history.length && now.stored.refs.commit === stored.refs.commit;
      } catch { return false; }
    };
    let revoked = false;
    const current = () => !(revoked ||= !valid());
    this.pending++;
    this.queue = this.queue.then(async () => {
      if (!current()) return;
      const result = await this.host.facts.qualityDelta!(root, packet.mergeBase, packet.head, paths,
        { current, allowed: this.host.allowed, selection: this.selected.get(this.selectionKey(task, root, packet.head)) });
      if (!result || !current()) return;
      slot.answer = sha256Hex(JSON.stringify([range, result.quality.state === "known" ? result.quality.engine : "unknown"]));
      this.reports.set(slot.answer, result);
    }).catch(() => { /* No optional failure can hold up later ranges. */ }).finally(() => { this.pending--; });
  }

  /** Cache only, including the SDLC check where no review packet is rebuilt. */
  quality(task: Task, root: string, brief?: ReviewBrief): LeanDelta | undefined {
    try {
      const submitted = this.submitted.get(task.id);
      if (!submitted) return;
      const packet = brief ?? submitted.packet;
      const bound = this.subject(task, root, packet);
      if (!bound?.provider || bound.key !== submitted.key || bound.stored.refs.commit !== packet.head
        || this.subject(bound.stored, root, packet)?.key !== bound.key) return;
      if (submitted.range !== deltaRangeKey(bound.provider, root, this.host.policy())) return;
      const key = this.ranges.get(submitted.range)?.answer;
      if (key) return this.reports.get(key);
    } catch { /* Stale identity or policy. */ }
    return;
  }

  async prepare(task: Task, root: string, brief: ReviewBrief): Promise<() => boolean> {
    try {
      // Only an eligible public task starts the probe. The binding is taken before it: the probe may change the provider identity and nothing else.
      const initial = this.subject(task, root, brief, null), policy = this.host.policy();
      if (!initial) return () => false;
      // The stored task is a live object: copy what the binding rests on before awaiting.
      const was = JSON.stringify([initial.stored.history.length, initial.stored.updated, initial.stored.state, initial.stored.refs.commit, initial.paths]);
      const selection = this.host.facts.selectLeanVersion ? await this.host.facts.selectLeanVersion(root, brief.head) : undefined;
      const bound = this.subject(task, root, brief, selection ?? null);
      if (!bound || this.host.policy() !== policy
        || JSON.stringify([bound.stored.history.length, bound.stored.updated, bound.stored.state, bound.stored.refs.commit, bound.paths]) !== was) return () => false;
      // A failed or missing read leaves this review no provider identity: the alean work is skipped and the guard stays live for the other evidence.
      const slot = this.selectionKey(task, root, brief.head);
      this.selected.delete(slot);
      if (selection) {
        this.selected.set(slot, selection);
        if (this.selected.size > DELTA_LIMIT) this.selected.delete(this.selected.keys().next().value!);
      }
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
          { current, allowed: this.host.allowed, binding: key, selection });
        if (current() && result.state === "known") this.host.observations.set(key, result);
      }
      try { if (current()) this.schedule(task, root, brief, bound); } catch { /* Optional delta evidence only. */ }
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
