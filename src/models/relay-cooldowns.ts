// used-by: test/model-operational-settings.test.ts
export interface RelayCooldownEvent { alias: string; event: "start" | "end"; failures: number; ms?: number }

/** Legacy defaults, independently pinned by the operational-settings tests. */
// used-by: test/model-operational-settings.test.ts
export const COOLDOWN_FAILURES = 3, COOLDOWN_MS = 30_000, COOLDOWN_CAP_MS = 300_000;

/**
 * Per-alias health in the relay (#199). A cooldown follows consecutive transport or startup failures, and any HTTP
 * answer, a success included, ends it. Separately, a backend whose last dispatch failed in any way (an error status too)
 * gets no load move for COOLDOWN_MS or until it succeeds.
 */
// used-by: test/model-operational-settings.test.ts
export class BackendCooldowns {
  private readonly entries = new Map<string, { failures: number; until?: number; failedAt?: number; countedAt?: number }>();
  private readonly policy: { failures: number; cooldownMs: number; capMs: number };
  constructor(
    private readonly now: () => number = Date.now,
    private readonly notify: (event: RelayCooldownEvent) => void = () => {},
    policy: { failures: number; cooldownMs: number; capMs: number } = { failures: COOLDOWN_FAILURES, cooldownMs: COOLDOWN_MS, capMs: COOLDOWN_CAP_MS },
  ) { this.policy = { ...policy }; }

  /** The alias's cooldown while it lasts. Its end is recorded when it is first seen to have passed, or at an answer. */
  cooling(alias: string): { until: number; failures: number } | undefined {
    const entry = this.entries.get(alias);
    if (entry?.until === undefined) return undefined;
    if (this.now() < entry.until) return { until: entry.until, failures: entry.failures };
    entry.until = undefined;
    this.notify({ alias, event: "end", failures: entry.failures });
    return undefined;
  }

  /**
   * A failed dispatch. `streak`: a transport or startup failure, which counts toward a cooldown unless one is running (a
   * request already in flight, or a cooling alias tried as a fallback); otherwise it only marks the alias `failing`. A
   * streak whose last counted failure is more than twice the cap old starts over, so an old cooldown does not double.
   */
  failed(alias: string, streak = true): void {
    const cooling = this.cooling(alias);
    const entry = this.entry(alias);
    entry.failedAt = this.now();
    if (cooling || !streak) return;
    if (entry.countedAt !== undefined && this.now() - entry.countedAt > 2 * this.policy.capMs) entry.failures = 0;
    entry.countedAt = this.now();
    entry.failures++;
    if (entry.failures < this.policy.failures) return;
    const ms = Math.min(this.policy.capMs, this.policy.cooldownMs * 2 ** (entry.failures - this.policy.failures));
    entry.until = this.now() + ms;
    this.notify({ alias, event: "start", failures: entry.failures, ms });
  }

  /** The backend answered: its transport works, so the failure streak and any cooldown end. Only a success clears `failing`. */
  answered(alias: string, ok: boolean): void {
    const entry = this.entry(alias);
    if (entry.until !== undefined) this.notify({ alias, event: "end", failures: entry.failures });
    entry.failures = 0;
    entry.until = undefined;
    entry.failedAt = ok ? undefined : this.now();
  }

  /** Until when the alias's last dispatch counts as failed for a load move, while it does. */
  failing(alias: string): number | undefined {
    const at = this.entries.get(alias)?.failedAt;
    return at !== undefined && this.now() < at + this.policy.cooldownMs ? at + this.policy.cooldownMs : undefined;
  }

  private entry(alias: string) {
    let entry = this.entries.get(alias);
    if (!entry) this.entries.set(alias, entry = { failures: 0 });
    return entry;
  }
}
