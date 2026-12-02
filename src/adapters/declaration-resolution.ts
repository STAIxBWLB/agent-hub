import { types } from "node:util";
import type { AdapterDefinition, KindMap, ProjectAdapterCatalog } from "./registry-types.ts";

/** Own enumerable data field of a plain object, never a caller accessor or an inherited value. */
function ownField(value: unknown, key: string): unknown {
  if (!value || typeof value !== "object" || types.isProxy(value) || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return undefined;
  const field = Object.getOwnPropertyDescriptor(value, key);
  return field && Object.hasOwn(field, "value") && field.enumerable ? field.value : undefined;
}
/** Declaration reads never execute caller accessors or inherit another project's mapping. */
export function declaredKind(id: string, instances: KindMap | undefined, catalog: Pick<ReadonlySet<string>, "has">): string | undefined {
  if (!instances || typeof instances !== "object" || types.isProxy(instances) || Array.isArray(instances)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(instances))) return undefined;
  const field = Object.getOwnPropertyDescriptor(instances, id);
  if (!field || !Object.hasOwn(field, "value") || !field.enumerable) return undefined;
  const entry: unknown = field.value;
  if (!entry || typeof entry !== "object" || types.isProxy(entry) || Array.isArray(entry)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(entry))) return undefined;
  const kind = Object.getOwnPropertyDescriptor(entry, "kind");
  if (!kind || !Object.hasOwn(kind, "value") || !kind.enumerable || typeof kind.value !== "string" || !catalog.has(kind.value)) return undefined;
  const prefix = `${kind.value}-`;
  return /^[a-z][a-z0-9-]{0,31}$/.test(id) && id.startsWith(prefix) && /^[a-z0-9][a-z0-9-]*$/.test(id.slice(prefix.length)) ? kind.value : undefined;
}
type AdapterVariant<T> = { reviewerVariant?: T; headlessVariant?: T; reviewer?: { declaration: "automatic" | "explicit" } };

export function resolvedDefinition<T extends AdapterVariant<T>>(id: string, kind: string | undefined, instances: KindMap | undefined, catalog: ReadonlyMap<string, T>): T | undefined {
  const definition = kind === undefined ? undefined : catalog.get(kind);
  // #223: only a declared extra (never the builtin id) with start_mode "headless" runs as the kind's reviewer variant.
  const declaration = ownField(instances, id), roles = ownField(declaration, "roles");
  const reviewerOnly = Array.isArray(roles) && !types.isProxy(roles) && roles.length === 1 && Object.getOwnPropertyDescriptor(roles, "0")?.value === "reviewer";
  const variant = definition?.reviewerVariant;
  const fresh = variant?.reviewer?.declaration === "automatic" || ownField(declaration, "review_mode") === "fresh";
  const headless = kind !== id && ownField(declaration, "start_mode") === "headless";
  if (variant && headless && reviewerOnly && fresh) return variant;
  const roleValues = Array.isArray(roles) && !types.isProxy(roles) && roles.length <= 4 ? Array.from({ length: roles.length }, (_, index) => Object.getOwnPropertyDescriptor(roles, String(index))?.value) : [];
  const writerRoles = roleValues.includes("implementer") && roleValues.every(role => role === "implementer" || role === "verifier");
  return headless && writerRoles && definition?.headlessVariant ? definition.headlessVariant : definition;
}

export function catalogFromDefinitions(entries: readonly AdapterDefinition[], external: readonly AdapterDefinition[], declaredHeadlessFactory?: ProjectAdapterCatalog["declaredHeadlessFactory"]): ProjectAdapterCatalog {
  const catalog = new Map(entries.map(definition => [definition.kind, definition] as const));
  const kindOf = (id: string, instances?: KindMap): string | undefined => catalog.has(id) ? id : typeof id === "string" ? declaredKind(id, instances, catalog) : undefined;
  const definitionOf = (id: string, instances?: KindMap): AdapterDefinition | undefined => resolvedDefinition(id, kindOf(id, instances), instances, catalog);
  return Object.freeze({ definitions: entries, externalDefinitions: external, kindOf, definitionOf, ...(declaredHeadlessFactory ? { declaredHeadlessFactory } : {}),
    familyOf: (id: string, instances?: KindMap) => definitionOf(id, instances)?.family,
    isSupportedPeer: (id: unknown, instances?: KindMap): id is string => {
      if (typeof id !== "string") return false;
      const kind = kindOf(id, instances), runtime = kind === undefined ? undefined : catalog.get(kind), resolved = definitionOf(id, instances);
      return runtime !== undefined && resolved !== undefined && (kind === id || resolved === runtime || resolved.reviewer?.unavailable === undefined);
    },
  });
}
