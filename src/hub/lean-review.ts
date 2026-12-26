import { observeLean, type LeanObserver } from "./lean-evidence.ts";
import type { Task } from "./board.ts";
import type { CodeFacts, CodeFactResult, CodeSymbol } from "./code-facts.ts";
import type { ReviewBrief } from "./review-brief.ts";
import { sha256Hex } from "../primitives.ts";
import { deltaRangeKey, type LeanDelta } from "./lean-quality-delta.ts";

type Observation = CodeFactResult<CodeSymbol[]>;
type Packet = Pick<ReviewBrief, "head" | "mergeBase" | "withheld" | "ledgerSkipsPrivatePaths"> & { reviewable: { path: string }[] };
const DELTA_LIMIT = 64;
interface Host {
  evidence?: LeanObserver;
  facts: Pick<CodeFacts, "leanIdentity" | "changedSymbolsLean"> & Partial<Pick<CodeFacts, "qualityDelta">>;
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

  private readonly submitted = new Map<number, { key: string; packet: Packet; range: string; acceptance: number }>();
  private readonly ranges = new Map<string, { answer?: string }>();
  private readonly reports = new Map<string, LeanDelta>();
  private queue = Promise.resolve();
  private pending = 0;

  private subject(task: Task, root: string, brief: Packet) {
    if (!task.owner || task.refs.commit !== brief.head || brief.withheld || brief.ledgerSkipsPrivatePaths
      || !this.host.eligible(task, root)) return;
    const stored = this.host.get(task.id);
    if (!stored || stored.created !== task.created || stored.owner !== task.owner || !this.host.eligible(stored, root)) return;
    const paths = brief.reviewable.map(file => file.path);
    if (!paths.length || !paths.every(this.host.allowed)) return;
    const provider = this.host.facts.leanIdentity(root, brief.mergeBase, brief.head, paths);
    const acceptance = stored.history.findLastIndex(entry => entry.event === "accepted");
    const key = sha256Hex(JSON.stringify([provider, this.host.policy(), task.id, task.created, task.owner,
      task.refs.repo, task.sdlc?.repo, task.sdlc?.pr, root, brief.head, brief.mergeBase, paths]));
    return { key, paths, stored, provider, acceptance };
  }

  /** The first acceptance may arrive inside the done itself (an implicit accept of an offered task); a later acceptance means the task was released and taken again. */
  private static sameAcceptance(before: number, now: number): boolean { return now === before || before < 0; }

  /** Keep only screened packet paths, never review text. Serialize distinct ranges without holding up a submission. */
  private schedule(task: Task, root: string, brief: ReviewBrief, bound: NonNullable<ReturnType<LeanReview["subject"]>>): void {
    if (!this.host.facts.qualityDelta || !bound.provider) return;
    const { key, paths, stored, acceptance } = bound;
    const packet = { head: brief.head, mergeBase: brief.mergeBase, reviewable: paths.map(path => ({ path })), withheld: 0 };
    const range = deltaRangeKey(bound.provider, root, this.host.policy());
    this.submitted.set(task.id, { key, packet, range, acceptance });
    if (this.submitted.size > DELTA_LIMIT) this.submitted.delete(this.submitted.keys().next().value!);
    if (this.ranges.has(range)) return;
    if (this.pending >= DELTA_LIMIT) {
      observeLean(this.host.evidence, { type: "lean_evidence", task: task.id, query: "quality", state: "unknown", reason: "busy", ms: 0, bytes: 0 });
      return;
    }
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
        if (now?.key !== key || !LeanReview.sameAcceptance(acceptance, now.acceptance) || !now.provider || deltaRangeKey(now.provider, root, this.host.policy()) !== range) return false;
        // During a background read the admitted done may have replaced the previous board head with the staged one.
        // A first PR link can be staged even when the commit was already on the board.
        const pendingLink = task.sdlc?.pr && !stored.sdlc?.pr && !now.stored.sdlc?.pr
          && (!now.stored.sdlc?.repo || now.stored.sdlc.repo === task.sdlc.repo) && now.acceptance === acceptance;
        return now.stored.refs.commit === packet.head && !pendingLink ? this.subject(now.stored, root, packet)?.key === key
          : now.stored.updated === stored.updated && now.stored.history.length === stored.history.length && now.stored.refs.commit === stored.refs.commit;
      } catch { return false; }
    };
    let revoked = false;
    const current = () => !(revoked ||= !valid());
    this.pending++;
    this.queue = this.queue.then(async () => {
      if (!current()) return;
      const result = await this.host.facts.qualityDelta!(root, packet.mergeBase, packet.head, paths, { task: task.id, current, allowed: this.host.allowed });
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
      if (!bound?.provider || bound.key !== submitted.key || !LeanReview.sameAcceptance(submitted.acceptance, bound.acceptance) || bound.stored.refs.commit !== packet.head
        || this.subject(bound.stored, root, packet)?.key !== bound.key) return;
      if (submitted.range !== deltaRangeKey(bound.provider, root, this.host.policy())) return;
      const key = this.ranges.get(submitted.range)?.answer;
      if (key) return this.reports.get(key);
    } catch { /* Stale identity or policy. */ }
    return;
  }

  notStarted(task: Task): void {
    if (task.signals.includes("pii") || task.signals.includes("pii_path")) return;
    observeLean(this.host.evidence, { type: "lean_evidence", task: task.id, query: "symbols", state: "unknown", reason: "not_started" });
  }

  async prepare(task: Task, root: string, brief: ReviewBrief, submission = true): Promise<() => boolean> {
    try {
      if (task.signals.includes("pii") || task.signals.includes("pii_path")) return () => false;
      const bound = this.subject(task, root, brief);
      if (!bound) { if (submission) this.notStarted(task); return () => false; }
      if (submission && !bound.provider) observeLean(this.host.evidence, { type: "lean_evidence", task: task.id, query: "symbols", state: "unknown", reason: "launcher", ms: 0, bytes: 0 });
      const { key, paths, stored, acceptance } = bound;
      let revoked = false;
      const current = () => {
        if (revoked) return false;
        try {
          const now = this.subject(task, root, brief);
          if (now?.key === key && now.stored.history.length === stored.history.length && now.stored.updated === stored.updated
            && now.stored.state === stored.state && now.stored.refs.commit === stored.refs.commit) return true;
          // The admitted done this read was prepared for replaces the previous board head with the staged one (and writes its own history and state): that is the same subject, not a stale read.
          // The done may also be the task's first acceptance (an implicit accept), which adds its own history entry and state change even when the commit did not move.
          // A first PR link can also be the only identity change. Require the full submitted key after the write.
          const firstLink = !stored.sdlc?.pr && task.sdlc?.pr;
          if (now?.key === key && LeanReview.sameAcceptance(acceptance, now.acceptance) && now.stored.refs.commit === brief.head
            && (stored.refs.commit !== brief.head || now.acceptance !== acceptance || firstLink)
            && this.subject(now.stored, root, brief)?.key === key) return true;
        } catch { /* unavailable */ }
        revoked = true;
        this.host.observations.delete(key);
        return false;
      };
      if (bound.provider && !this.host.observations.has(key)) {
        const result = await this.host.facts.changedSymbolsLean(root, root, brief.mergeBase, brief.head, paths,
          { task: task.id, current, allowed: this.host.allowed, binding: key });
        if (current() && result.state === "known") this.host.observations.set(key, result);
      }
      try { if (current()) this.schedule(task, root, brief, bound); } catch { /* Optional delta evidence only. */ }
      return current;
    } catch { return () => false; }
  }

  /** `staged` is for the host storage path of an admitted done only: the board still holds the previous head, and the prepared observation is bound to the staged one. Everything shown to a reviewer keeps the stored-head rule. */
  lookup(task: Task, root: string, brief: ReviewBrief, staged = false): Observation {
    try {
      const bound = this.subject(task, root, brief);
      if (bound?.provider && (staged || bound.stored.refs.commit === brief.head)) return this.host.observations.get(bound.key) ?? unavailable;
    } catch { /* optional evidence */ }
    return unavailable;
  }
}
