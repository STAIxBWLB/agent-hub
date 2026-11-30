import { randomUUID } from "node:crypto";

/** A host-local ordering mark. Persisted marks name a runtime generation, never an account or path. */
export interface QuotaStamp {
  runtime: string;
  order: number;
}

const runtime = randomUUID();
let order = 0;

export function stampQuotaBoundary(): QuotaStamp {
  return { runtime, order: ++order };
}

/** A reading must originate in this hub run. An earlier run's durable renewal predates our owned spawns. */
export function quotaStampAfter(previous: QuotaStamp, observed: QuotaStamp): boolean {
  return observed.runtime === runtime
    && (previous.runtime !== runtime || observed.order > previous.order);
}
