import { readFileSync } from "node:fs";
import { join } from "node:path";

import { parseSessionContract, type SessionContract } from "./project-runtime-state.ts";

export { parseSessionContract, type SessionContract } from "./project-runtime-state.ts";

/** Read release metadata as data. The caller verifies the package identity and digest. */
export function readSessionContract(root: string): SessionContract | undefined {
  return parseSessionContract(JSON.parse(readFileSync(join(root, "package.json"), "utf8")).sessionContract);
}
