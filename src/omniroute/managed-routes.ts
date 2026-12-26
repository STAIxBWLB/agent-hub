import { AsyncLocalStorage } from "node:async_hooks";
import { estimateStageInputTokens } from "../models/route/stage-input.ts";
import { safeModelLabel } from "./usage.ts";
import { ProfileLocality, type ServingRoute, type ServingSelection } from "./serving-evidence.ts";
import { readServingEvidence, scopedKey, servingSource, type ServingSource } from "./serving-source.ts";

const REFRESH_MS = 5000;
const FAILURE_RETRY_MS = 1000;
const refused = () => new Error("managed gateway unavailable or changed. Check dot serving adoption and run ahub doctor before retrying");
type ServingSnapshot = ServingSelection & { source: ServingSource; base: string; inventory: string[]; refreshed: number; generation: number };
interface ManagedStatus {
  state: "pending" | "ready" | "unavailable" | "stale" | "mismatched";
  generation: number;
  remedy?: string;
  gateway?: string;
  source?: string;
  pinned?: boolean;
  decision?: string;
  refreshed?: number;
  routes: Record<string, ServingRoute>;
  observed: Record<string, string>;
}
type ModelPayload = { messages: readonly unknown[]; tools?: readonly unknown[]; max_tokens?: number; stream?: unknown };
type Inventory = (url: string, key: string) => Promise<unknown[]>;

export class ManagedRoutes {
  private readonly turn = new AsyncLocalStorage<{ admitted: ServingSnapshot; direct: Set<string> }>();
  private snapshot?: ServingSnapshot;
  private pending?: { stamp: string; promise: Promise<ServingSnapshot> };
  private failure?: { stamp: string; until: number };
  private serial = 0;
  private view: ManagedStatus = { state: "pending", generation: 0, routes: {}, observed: {} };

  constructor(private readonly file: string, private readonly endpoint: () => Parameters<typeof servingSource>[1],
    private readonly inventory: Inventory) {}

  private source() {
    try { return servingSource(this.file, this.endpoint()); } catch { throw refused(); }
  }

  /** A cached probe is usable only while the admitted input and inventory are current. */
  probeGeneration(alias?: string): number | undefined {
    const current = this.snapshot;
    if (!current || performance.now() - current.refreshed >= REFRESH_MS) return;
    if (alias !== undefined && !Object.hasOwn(current.routes, alias) && !current.inventory.includes(alias)) return;
    try { this.assert(current); return current.generation; } catch { return; }
  }

  status(): ManagedStatus {
    if (this.snapshot && this.probeGeneration() === undefined) return { state: "stale", generation: this.snapshot.generation,
      refreshed: this.view.refreshed, routes: {}, observed: {}, remedy: "Recheck the effective gateway and adoption before dispatch" };
    const view = structuredClone(this.view);
    if (view.state === "unavailable") view.remedy = "Check the endpoint, grant, key file and installed dot";
    if (view.state === "mismatched") view.remedy = "Check the current decision, ordered combo adoption and gateway inventory";
    return view;
  }

  async preview() {
    const source = this.source();
    const selection = await readServingEvidence(source).catch(() => { throw refused(); });
    if (this.source().stamp !== source.stamp) throw refused();
    return { source: source.source, gateway: source.grant.gateway, pinned: source.source !== "machine record",
      decision: selection.decision, routes: selection.routes, inventory: "unchecked" };
  }

  /** Concurrent requests for the same input share a read. Never let a delayed read republish a superseded selection. */
  async refresh(): Promise<ServingSnapshot> {
    const pinned = this.turn.getStore();
    if (pinned) {
      if (this.source().stamp !== pinned.admitted.source.stamp) throw refused();
      const current = await this.turn.exit(() => this.refresh());
      this.assert();
      return current;
    }
    let source: ServingSource;
    try { source = this.source(); } catch {
      this.snapshot = undefined;
      this.pending = undefined;
      this.view = { state: "unavailable", generation: ++this.serial, routes: {}, observed: {} };
      throw refused();
    }
    if (source.stamp === this.snapshot?.source.stamp && performance.now() - this.snapshot.refreshed < REFRESH_MS) return this.snapshot;
    if (this.pending?.stamp === source.stamp) return this.pending.promise;
    if (this.failure && this.failure.stamp !== source.stamp) this.failure = undefined;
    if (this.failure?.stamp === source.stamp && performance.now() < this.failure.until) throw refused();
    const serial = ++this.serial, previous = this.snapshot, observed = this.view.observed;
    this.snapshot = undefined;
    this.view = { generation: serial, source: source.source, pinned: source.source !== "machine record",
      state: "pending", gateway: source.grant.gateway, routes: {}, observed: {} };
    const promise = this.load(source, serial).then(next => {
      if (this.serial !== serial || source.stamp !== this.source().stamp) throw refused();
      // load() already checked membership of every selected combo and target.
      // Other IDs and listing order carry no authority over those routes.
      const same = previous && previous.source.stamp === source.stamp && previous.receipt === next.receipt &&
        previous.checksum === next.checksum && previous.base === next.base;
      if (same) next.generation = previous.generation;
      this.snapshot = next;
      this.view = { ...this.view, generation: next.generation, state: "ready", routes: next.routes,
        observed: same ? observed : {}, decision: next.decision, refreshed: Date.now() };
      return next;
    }).catch(() => {
      if (serial === this.serial) {
        this.failure = { stamp: source.stamp, until: performance.now() + FAILURE_RETRY_MS };
        this.view.state = "mismatched";
      }
      throw refused();
    }).finally(() => { if (this.serial === serial) this.pending = undefined; });
    this.pending = { stamp: source.stamp, promise };
    return promise;
  }

  private async load(source: ServingSource, generation: number): Promise<ServingSnapshot> {
    const selected = await readServingEvidence(source);
    for (const base of source.urls) {
      if (this.serial !== generation || source.stamp !== this.source().stamp) throw refused();
      let rows;
      try { rows = await this.inventory(base, scopedKey(source)); } catch { continue; }
      const inventory = rows.flatMap(r => r && typeof r === "object" && "id" in r && typeof r.id === "string" ? [r.id] : []);
      if (!Object.values(selected.routes).every(route => inventory.includes(route.combo) &&
        route.targets.every(t => inventory.includes(t.route)))) continue;
      return { ...selected, source, base, inventory, generation, refreshed: performance.now() };
    }
    throw refused();
  }

  async withGeneration<T>(run: () => Promise<T>): Promise<T> {
    const admitted = await this.refresh();
    return this.turn.run(this.turn.getStore() ?? { admitted, direct: new Set<string>() }, run);
  }

  assert(snapshot?: ServingSnapshot) {
    const turn = snapshot ? undefined : this.turn.getStore();
    const admitted = snapshot ?? turn?.admitted;
    if (!admitted) return;
    const current = this.snapshot;
    if (!current || current.generation !== admitted.generation || this.source().stamp !== admitted.source.stamp ||
        performance.now() - current.refreshed >= REFRESH_MS) throw refused();
    if (turn) for (const id of turn.direct) if (!current.inventory.includes(id)) throw refused();
  }

  async prepare(alias: string, body: ModelPayload, generation?: number) {
    const snapshot = await this.refresh();
    if (generation !== undefined && snapshot.generation !== generation) throw refused();
    const route = Object.hasOwn(snapshot.routes, alias) ? snapshot.routes[alias] : undefined;
    if (!route && !snapshot.inventory.includes(alias)) throw refused();
    let maxTokens = body.max_tokens;
    if (route) {
      const tokens = estimateStageInputTokens(body.messages, body.tools);
      const limit = new Error("managed model limits exceeded. Check the context and tool requirements in ahub doctor");
      if (tokens === undefined || (body.tools !== undefined && !Array.isArray(body.tools))) throw limit;
      let cap = Infinity;
      for (const t of route.targets) {
        if ((body.tools?.length && t.tools === false) || (body.stream && t.streaming === false)) throw limit;
        cap = Math.min(cap, t.output ?? Infinity, (t.context ?? Infinity) - tokens);
      }
      if (maxTokens === undefined && Number.isFinite(cap)) maxTokens = cap;
      if (maxTokens !== undefined && (!Number.isSafeInteger(maxTokens) || maxTokens <= 0 || maxTokens > cap)) throw limit;
    }
    return {
      maxTokens, base: snapshot.base, model: route?.combo ?? alias, generation: snapshot.generation,
      declaredLocal: !!route && route.targets.every(target => target.locality === ProfileLocality.Local),
      // Relay budget admission can outlast the inventory. Join a read already
      // in progress, then check again synchronously at the credential boundary.
      revalidate: async () => {
        if (this.snapshot && performance.now() - this.snapshot.refreshed < REFRESH_MS) return;
        if (this.source().stamp !== snapshot.source.stamp) throw refused();
        await this.refresh();
      },
      authorize: (headers: Record<string, string>) => {
        this.assert(snapshot);
        if (!route) {
          if (!this.snapshot?.inventory.includes(alias)) throw refused();
          this.turn.getStore()?.direct.add(alias);
        }
        try { headers.authorization = "Bearer " + scopedKey(snapshot.source); } catch { throw refused(); }
      },
      observe: (actual: unknown) => {
        if (this.snapshot?.generation === snapshot.generation && route && safeModelLabel(actual) === actual && typeof actual === "string") this.view.observed[alias] = actual;
      },
    };
  }
}
