import packageJson from "../../package.json";

/**
 * #2024: the first-party review core is declared as `>=X.Y.Z <1.0.0` (floor 0.24.0, the first release that accepts the expect flags the hub
 * sends), so a core release inside the contract reaches users without a hub release. The contract major, not the version number, decides
 * whether the core is compatible. Same shape as the agent-mem host API range in agent-mem-range.ts.
 */
// used-by: test/arev-core-contract.test.ts
export const AREV_RANGE: string = packageJson.dependencies["@staix/agent-review"];
/** The CORE_CONTRACT majors this hub supports. A new major is a reviewed hub change (raise it here with the tests). */
const AREV_CONTRACT_MAJORS: readonly number[] = [2];

/** The declared form: `>=0.M.P <1.0.0` with the floor at or above 0.24.0. */
export function isArevFloorRange(value: unknown): boolean {
  const match = /^>=0\.(\d+)\.(\d+) <1\.0\.0$/.exec(typeof value === "string" ? value : "");
  return !!match && Number(match[1]) >= 24;
}

/** Whether `version` is a plain release that satisfies the declared range. */
export function arevVersionInRange(version: unknown, range: string = AREV_RANGE): boolean {
  return typeof version === "string" && /^\d+\.\d+\.\d+$/.test(version) && isArevFloorRange(range) && Bun.semver.satisfies(version, range);
}

/** Whether a CORE_CONTRACT string `X.Y.Z` has a supported major. */
export function arevContractOk(contract: unknown): boolean {
  const match = /^(\d+)\.\d+\.\d+$/.exec(typeof contract === "string" ? contract : "");
  return !!match && AREV_CONTRACT_MAJORS.includes(Number(match[1]));
}

/** The refusal text, naming the fix, for a core whose contract this hub does not support. */
function arevContractRefusal(contract: unknown): string {
  return `@staix/agent-review reports core contract ${JSON.stringify(contract)}, but this agent-hub supports major ${AREV_CONTRACT_MAJORS.join(", ")}; `
    + `run \`asuite update arev ahub\` to install the matching releases, or install an agent-review inside ${AREV_RANGE}`;
}

export function assertArevContract(contract: unknown): void {
  if (!arevContractOk(contract)) throw new Error(arevContractRefusal(contract));
}

/** The CORE_CONTRACT a staged package's src/core.ts exports (undefined when absent). */
export function readArevContract(source: string): string | undefined {
  return /export const CORE_CONTRACT = "(\d+\.\d+\.\d+)"/.exec(source)?.[1];
}
