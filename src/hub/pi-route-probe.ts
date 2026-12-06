/** #1967 T4: one cheap request on the route Pi will use, cached, so implement work is not offered to a Pi whose gateway route is dead. */
export type RouteVerdict = "ok" | "fail" | "skip";
export const PI_ROUTE_PROBE_TTL_MS = 60_000;
export const ROUTE_UNAVAILABLE = "route_unavailable";

export class PiRouteProbe {
  private verdict: RouteVerdict = "skip";
  private checkedAt = -Infinity;
  private inflight: Promise<void> | undefined;
  constructor(private readonly run: () => Promise<RouteVerdict>, private readonly ttlMs = PI_ROUTE_PROBE_TTL_MS) {}

  /** The reason routing should refuse Pi with, or undefined. Starts at most one refresh when the cached answer is older than the TTL; a stale failure stays until a fresh success replaces it. */
  failing(now: number): string | undefined {
    if (now - this.checkedAt >= this.ttlMs && !this.inflight) {
      this.inflight = this.run().then(result => { this.verdict = result; this.checkedAt = now; }, () => { this.verdict = "fail"; this.checkedAt = now; }).finally(() => { this.inflight = undefined; });
    }
    return this.verdict === "fail" ? ROUTE_UNAVAILABLE : undefined;
  }
  /** Waits for the refresh a `failing` call started, so a test or an offer path can read the settled answer. */
  async settled(): Promise<void> { await this.inflight; }
}
