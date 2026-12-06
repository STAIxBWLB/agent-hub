/** #1967 T4: one cheap request on the route Pi will use, cached, so implement work is not offered to a Pi whose gateway route is dead or not yet known. */
type RouteVerdict = "ok" | "fail" | "skip";
const PI_ROUTE_PROBE_TTL_MS = 60_000;

export class PiRouteProbe {
  private verdict: RouteVerdict | undefined; // undefined until the first probe settles
  private checkedAt = -Infinity;
  private inflight: Promise<void> | undefined;
  private generation = 0; // a route change bumps it, so the answer of a probe started for the old route is dropped
  constructor(private readonly run: () => Promise<RouteVerdict>, private readonly ttlMs = PI_ROUTE_PROBE_TTL_MS, private readonly onSettled?: () => void) {}

  /**
   * The reason routing refuses Pi with, or undefined. No answer yet (the first probe has not settled) refuses with `pending`, so work is never offered before the route is known; the probe is bounded by its own timeout and
   * `onSettled` lets the daemon offer the work again. Once an answer exists it is cached for the TTL, a refresh starts at most once when it is older, and the previous answer holds until the fresh one lands.
   */
  failing(now: number): string | undefined {
    if (now - this.checkedAt >= this.ttlMs && !this.inflight) {
      const generation = this.generation;
      const current = (): boolean => generation === this.generation;
      const probe: Promise<void> = this.run().then(result => { if (current()) { this.verdict = result; this.checkedAt = now; } }, () => { if (current()) { this.verdict = "fail"; this.checkedAt = now; } })
        .finally(() => { if (this.inflight === probe) this.inflight = undefined; try { this.onSettled?.(); } catch { /* the offer retries on the next sweep */ } });
      this.inflight = probe;
    }
    if (this.verdict === undefined) return "probe pending";
    return this.verdict === "fail" ? "probe failed" : undefined;
  }
  /** The route Pi delivers on changed: the cached answer and any probe in flight describe the old route, so the verdict is unknown again. */
  reset(): void { this.generation++; this.verdict = undefined; this.checkedAt = -Infinity; this.inflight = undefined; }
  /** Waits for the refresh a `failing` call started, so a test or an offer path can read the settled answer. */
  async settled(): Promise<void> { await this.inflight; }
}
