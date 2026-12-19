import packageJson from "../../package.json";

/**
 * #2024: the first-party review core is declared as `>=X.Y.Z <1.0.0` (floor 0.25.0, the first release that publishes `coreContract` in
 * its package.json), so a core release inside the contract reaches users without a hub release. The contract major, not the version number, decides
 * whether the core is compatible. Same shape as the agent-mem host API range in agent-mem-range.ts.
 */
// used-by: test/arev-core-contract.test.ts
export const AREV_RANGE: string = packageJson.dependencies["@staix/agent-review"];
/** The CORE_CONTRACT majors this hub supports. A new major is a reviewed hub change (raise it here with the tests). */
const AREV_CONTRACT_MAJORS: readonly number[] = [2, 3, 4];

/** The declared form: `>=0.M.P <1.0.0` with the floor at or above 0.25.0. */
export function isArevFloorRange(value: unknown): boolean {
  const match = /^>=0\.(\d+)\.(\d+) <1\.0\.0$/.exec(typeof value === "string" ? value : "");
  return !!match && Number(match[1]) >= 25;
}

/** Whether `version` is a plain release that satisfies the declared range. */
export function arevVersionInRange(version: unknown, range: string = AREV_RANGE): boolean {
  return typeof version === "string" && /^\d+\.\d+\.\d+$/.test(version) && isArevFloorRange(range) && Bun.semver.satisfies(version, range);
}

/** The major a CORE_CONTRACT string `X.Y.Z` names, or undefined when it is not one. Behaviour is chosen by this major, never by the version. */
export function arevContractMajor(contract: unknown): number | undefined {
  const match = /^(\d+)\.\d+\.\d+$/.exec(typeof contract === "string" ? contract : "");
  return match ? Number(match[1]) : undefined;
}

/** Whether a CORE_CONTRACT string `X.Y.Z` has a supported major. */
export function arevContractOk(contract: unknown): boolean {
  const major = arevContractMajor(contract);
  return major !== undefined && AREV_CONTRACT_MAJORS.includes(major);
}

/** The refusal text, naming the fix, for a core whose contract this hub does not support. */
function arevContractRefusal(contract: unknown): string {
  return `@staix/agent-review reports core contract ${JSON.stringify(contract)}, but this agent-hub supports majors ${AREV_CONTRACT_MAJORS.join(", ")}; `
    + `run \`asuite update arev ahub\` to install the matching releases, or install an agent-review inside ${AREV_RANGE}`;
}

export function assertArevContract(contract: unknown): void {
  if (!arevContractOk(contract)) throw new Error(arevContractRefusal(contract));
}
