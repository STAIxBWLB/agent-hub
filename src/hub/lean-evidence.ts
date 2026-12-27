import type { LeanEvidence, LeanFailure } from "./events.ts";

export type LeanObserver = (event: LeanEvidence) => void;
export type ProcessResult = { code: number; out: string; bytes: number; cause?: "launcher" | "timeout" | "output_limit" | "stale" | "exit" };

export function observeLean(observer: LeanObserver | undefined, event: LeanEvidence): void {
  try { observer?.(event); } catch { /* Evidence cannot change a review or a memory answer. */ }
}

/** One logical lookup can read multiple replies. Count payload bytes, excluding the version probe. */
export class LeanMeasurement {
  private readonly start = performance.now();
  private bytes = 0;
  private cached = false;
  version?: string;
  reason: LeanFailure = "launcher";

  constructor(private readonly observer: LeanObserver | undefined, private readonly task?: number) {}

  cacheHit(): void { this.cached = true; }

  reply(result: ProcessResult): void {
    this.bytes += result.bytes;
    this.reason = result.cause ?? (result.code === 0 ? "format" : "exit");
    if (result.code === 3 && !result.cause) {
      try { this.reason = JSON.parse(result.out)?.status === "unknown" ? "producer" : "format"; }
      catch { this.reason = "format"; }
    }
  }

  finish(result: { query: LeanEvidence["query"]; state: "unknown" } |
    { query: "symbols"; state: "known"; n: number; complete: boolean } |
    { query: "quality"; state: "known"; regressions: number; gating: number } |
    { query: "memory"; state: "known" }): void {
    if (this.cached) return;
    const data = { type: "lean_evidence" as const, ...(this.task === undefined ? {} : { task: this.task }),
      ms: Math.round(performance.now() - this.start), bytes: this.bytes, ...(this.version ? { version: this.version } : {}) };
    observeLean(this.observer, result.state === "unknown" ? { ...data, ...result, reason: this.reason } : { ...data, ...result });
  }
}
