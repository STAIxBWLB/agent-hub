import { createHash } from "node:crypto";
import { safeModelLabel } from "./usage.ts";

type Row = Record<string, unknown>;
export type ServingRoles = { coding: string; fast: string };
/** Locality is a declaration in the dot profile schema, independent of hub peer names. */
export enum ProfileLocality { Local = "local", Cloud = "cloud" }
interface ServingTarget {
  profile: string;
  route: string;
  model: string;
  profileChecksum: string;
  locality?: ProfileLocality;
  context?: number;
  output?: number;
  tools?: boolean;
  streaming?: boolean;
}
export interface ServingRoute {
  task: string;
  combo: string;
  targets: ServingTarget[];
}
export type ServingSelection = { decision: string; checksum: string; receipt: string; routes: Record<string, ServingRoute> };
interface ServingEvidence {
  scope: string; gateway: string; roles: ServingRoles;
  list: unknown; show: unknown; adoptions: unknown; profiles: Map<string, unknown>;
}

function requireMatch(value: unknown): asserts value {
  if (!value) throw new Error("serving evidence mismatch");
}
export function servingId(value: unknown): string {
  requireMatch(typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/.test(value));
  return value;
}
function model(value: unknown): string {
  requireMatch(typeof value === "string" && safeModelLabel(value) === value);
  return value;
}
function row(value: unknown): Row {
  requireMatch(value && typeof value === "object" && !Array.isArray(value));
  return value as Row;
}
function rows(value: unknown): Row[] {
  requireMatch(Array.isArray(value));
  return value.map(row);
}
function one(found: Row[]): Row {
  requireMatch(found.length === 1);
  return found[0]!;
}

// dot v2.104.0 aieval.Decimal.MarshalJSON compares shortest round-trip spellings.
// Outside JS's fixed notation range the exponent is already shorter.
function decimal(value: unknown): string {
  requireMatch(typeof value === "number" && Number.isFinite(value) && value >= 0);
  const ordinary = String(value);
  const scientific = value.toExponential().replace("e+", "e");
  return scientific.length < ordinary.length ? scientific : ordinary;
}

// Only the selected profile's decimal observations have a float64 value.
// Decisions, receipts, token limits and integer metrics keep exact integers.
function canonical(value: unknown, decimals?: ReadonlySet<Row>): string {
  if (Array.isArray(value)) return "[" + value.map(v => canonical(v, decimals)).join(",") + "]";
  if (value && typeof value === "object") {
    const fields = row(value);
    return "{" + Object.keys(fields).sort().map(k => {
      const text = k === "value" && decimals?.has(fields) ? decimal(fields[k]) : canonical(fields[k], decimals);
      return JSON.stringify(k) + ":" + text;
    }).join(",") + "}";
  }
  requireMatch(value !== undefined && (typeof value !== "number" || Number.isSafeInteger(value)));
  return JSON.stringify(value);
}
function digest(value: unknown, decimals?: ReadonlySet<Row>): string {
  return "sha256:" + createHash("sha256").update(canonical(value, decimals)).digest("hex");
}

export function currentServingDecision(report: unknown, scope: string): Row {
  const r = row(report);
  requireMatch(r.schema === "dot.ai.decisions/v1");
  const current = one(rows(r.decisions).filter(d => d.scope === scope && d.current === true));
  requireMatch(current.historical === false && current.superseded_by === "");
  servingId(current.id);
  return current;
}

export function choicesFor(show: unknown, scope: string, roles: ServingRoles) {
  const current = currentServingDecision(show, scope);
  const decision = row(current.decision);
  requireMatch(decision.schema === "dot.ai.decision/v1" && decision.scope === scope &&
    decision.id === current.id && digest(decision) === current.checksum);
  return Object.entries(roles).map(([alias, task]) => {
    const choice = one(rows(decision.choices).filter(c => c.task === task));
    const selections = [row(choice.primary), ...rows(choice.fallbacks ?? [])];
    requireMatch(selections.length <= 8);
    return { alias, task, selections };
  });
}

function positiveLimit(value: unknown): number | undefined {
  if (value === undefined) return;
  requireMatch(typeof value === "number" && Number.isSafeInteger(value) && value > 0);
  return value;
}

// ProfileDigest strips import provenance. The report adds currentness and
// per-evidence status fields that were absent from the catalog entry.
function profileDigest(report: Row) {
  const content = { ...report };
  for (const key of ["provenance", "current", "superseded_by", "supersedes_unresolved"]) delete content[key];
  for (const key of ["judgments", "observations", "limitations"]) {
    if (content[key]) content[key] = rows(content[key]).map(entry => {
      if (!entry.evidence) return entry;
      return { ...entry, evidence: rows(entry.evidence).map(({ status: _status, ...e }) => e) };
    });
  }
  const metrics = ["first_output_seconds", "wall_seconds", "latency_seconds", "output_tokens_per_second"];
  const decimals = rows(content.observations ?? []).filter(o => typeof o.metric === "string" && metrics.includes(o.metric));
  return digest(content, new Set(decimals));
}

function selectedTarget(selection: Row, input: ServingEvidence, references: Row[]): ServingTarget {
  const profile = servingId(selection.profile);
  // decisions show rechecks the catalog content checksum. Profile reports add
  // provenance and evidence statuses, so their wire digest is not that checksum.
  requireMatch(references.some(r => r.type === "profile" && r.id === profile && r.status === "current"));
  requireMatch(typeof selection.profile_checksum === "string" && /^sha256:[0-9a-f]{64}$/.test(selection.profile_checksum));
  for (const e of rows(selection.evidence ?? [])) {
    requireMatch(references.some(r => r.type === "run" && r.id === e.run && r.status === "available"));
  }
  const report = row(input.profiles.get(profile));
  requireMatch(report.schema === "dot.ai.models.profiles/v1");
  const p = one(rows(report.profiles));
  const variant = row(p.variant ?? {}), declared = row(p.declared ?? {});
  requireMatch(p.id === profile && p.current === true && !p.superseded_by && p.model === selection.model &&
    profileDigest(p) === selection.profile_checksum &&
    canonical(variant) === canonical(selection.variant ?? {}));
  const route = model(one(rows(selection.routes).filter(r => r.gateway === input.gateway)).model);
  const bound = one(rows(p.routes).filter(r => r.gateway === input.gateway && r.model === route));
  requireMatch(!bound.restricted);
  requireMatch([declared.tools, declared.streaming].every(v => v === undefined || typeof v === "boolean"));
  return { profile, model: model(p.model), route, profileChecksum: selection.profile_checksum,
    ...(declared.locality === ProfileLocality.Local || declared.locality === ProfileLocality.Cloud ? { locality: declared.locality } : {}),
    context: positiveLimit(variant.context_tokens), output: positiveLimit(declared.max_output_tokens),
    tools: declared.tools as boolean | undefined, streaming: declared.streaming as boolean | undefined };
}

/** A recommendation or even an observed match is never an adoption. */
export function resolveServingDecision(input: ServingEvidence): ServingSelection {
  const { scope, gateway } = input;
  const list = currentServingDecision(input.list, scope), shown = currentServingDecision(input.show, scope);
  requireMatch(list.id === shown.id && list.checksum === shown.checksum && typeof shown.checksum === "string");
  const report = row(input.adoptions);
  requireMatch(report.schema === "dot.ai.adoptions/v1");
  // dot emits newest first. A newer contradictory observation invalidates older authority.
  const latest = rows(report.receipts).find(r => r.scope === scope && r.decision === shown.id &&
    rows(r.checks).some(c => c.gateway === gateway));
  requireMatch(latest);
  const { id, ...receipt } = latest;
  requireMatch(typeof receipt.deployment_checksum === "string" && /^sha256:[0-9a-f]{64}$/.test(receipt.deployment_checksum));
  requireMatch(typeof id === "string" && digest(receipt) === id && receipt.kind === "adoption" &&
    receipt.result === "match" && receipt.requests === "not-sent" && receipt.decision_checksum === shown.checksum);
  const checks = rows(receipt.checks).filter(c => c.gateway === gateway);
  requireMatch(checks.every(c => c.status === "match" && !c.code));
  one(checks.filter(c => c.type === "gateway"));
  const routes: Record<string, ServingRoute> = {};
  for (const { alias, task, selections } of choicesFor(input.show, scope, input.roles)) {
    const targets = selections.map(s => selectedTarget(s, input, rows(shown.references)));
    const order = targets.map(t => t.route);
    requireMatch(new Set(order).size === order.length && new Set(targets.map(t => t.profile)).size === targets.length);
    const checked = checks.filter(c => c.task === task);
    const bound = one(checked.filter(c => c.type === "combo-targets"));
    const combo = model(bound.name);
    requireMatch(one(checked.filter(c => c.type === "combo-first")).name === combo &&
      canonical(bound.expected) === canonical(order) && canonical(bound.actual) === canonical(order) &&
      canonical(checked.filter(c => c.type === "route").map(c => c.name)) === canonical(order));
    routes[alias] = { task, combo, targets };
  }
  return { decision: servingId(shown.id), checksum: shown.checksum, receipt: id, routes };
}
