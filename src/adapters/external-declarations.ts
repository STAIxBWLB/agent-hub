import { moduleDataObject as dataObject, moduleText as text, moduleArray as array } from "./external-metadata.ts";
import { configRefusal } from "../hub/config-trust.ts";

export interface AdapterModuleDeclaration { readonly path: string; readonly sha256: string }
export interface ModuleConfigLayer { name: string; raw: Record<string, unknown> }
const MAX_MODULES = 16;
export class ExternalAdapterRefusal extends Error {}
export const refuseExternalAdapter = (reason: string): never => { throw new ExternalAdapterRefusal(`external adapter: ${reason}`); };
export function adapterModuleDeclarations(raw: unknown): readonly AdapterModuleDeclaration[] {
  if (raw === undefined) return Object.freeze([]);
  return Object.freeze(array(raw, MAX_MODULES).map(value => {
    const row = dataObject(value);
    if (Object.keys(row).some(key => !["path", "sha256"].includes(key))) return refuseExternalAdapter("unknown module declaration field");
    const path = text(row.path, 4096), hash = row.sha256;
    if (typeof hash !== "string" || !/^[a-f0-9]{64}$/i.test(hash)) return refuseExternalAdapter("a SHA-256 content pin is required");
    return Object.freeze({ path, sha256: hash.toLowerCase() });
  }));
}

/** This reads declarations only. It never imports code, including for reloads and CLI reads. */
export function readAdapterModuleDeclarations(cwd: string, layers: readonly ModuleConfigLayer[]) {
  const ignored: string[] = [];
  let modules: readonly AdapterModuleDeclaration[] = Object.freeze([]);
  for (const { name, raw } of layers) {
    if (raw.adapter_modules === undefined) continue;
    const refusal = name !== "config.local.json" ? "modules are machine-local config.local.json values" : configRefusal(cwd, name);
    if (refusal) { ignored.push(`adapter_modules in .agenthub/${name} ignored: ${refusal}`); continue; }
    modules = adapterModuleDeclarations(raw.adapter_modules);
  }
  return { modules, ignored };
}
