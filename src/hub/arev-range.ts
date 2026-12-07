import packageJson from "../../package.json";

/**
 * #2024: the first-party AREV core is declared as `>=X.Y.Z <1.0.0` (X.Y.Z at or above 0.22.0, the first release with contract 1.3.0), so a new
 * agent-review release reaches users without a hub release; the core's `CORE_CONTRACT`, not its version number, decides compatibility.
 */
// used-by: test/arev-core-contract.test.ts
export const AREV_RANGE: string = packageJson.dependencies["@staix/agent-review"];
/** The core contract this hub supports: major 1, minor at least 3. A new contract major is a reviewed hub change. */
const AREV_CONTRACT_RANGE = { major: 1, minMinor: 3 } as const;

/** The declared form `>=X.Y.Z <1.0.0` with X.Y.Z at or above 0.22.0. */
export function isArevFloorRange(value: unknown): boolean {
  const match = /^>=0\.(\d+)\.(\d+) <1\.0\.0$/.exec(typeof value === "string" ? value : "");
  return match !== null && Number(match[1]) >= 22;
}

/** Whether `version` is a plain release that satisfies the declared range. */
export function arevVersionInRange(version: unknown, range: string = AREV_RANGE): boolean {
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version) || !isArevFloorRange(range)) return false;
  return Bun.semver.satisfies(version, range);
}

/** Whether a `CORE_CONTRACT` string is major 1 with minor at least 3. */
export function arevContractOk(contract: unknown): boolean {
  const match = /^(\d+)\.(\d+)\.\d+$/.exec(typeof contract === "string" ? contract : "");
  return match !== null && Number(match[1]) === AREV_CONTRACT_RANGE.major && Number(match[2]) >= AREV_CONTRACT_RANGE.minMinor;
}

/** A repair that does not run through this hub (the hub may be what refuses): asuite, or a global install when asuite is absent. */
export function arevRepairHint(target = "the release you want"): string {
  return `run \`asuite update arev ahub\`, or, when asuite is absent, \`bun add -g @staix/agent-hub@${target}\``;
}

/** Refuse a loaded AREV core whose contract this hub does not support, naming the fix. */
export function assertArevContract(contract: unknown): void {
  if (arevContractOk(contract)) return;
  throw new Error(`the loaded @staix/agent-review declares CORE_CONTRACT ${JSON.stringify(contract)}, which this hub does not support (needs ${AREV_CONTRACT_RANGE.major}.${AREV_CONTRACT_RANGE.minMinor}.x or a later 1.x minor); install an agent-review release in ${AREV_RANGE} or upgrade agent-hub: ${arevRepairHint()}`);
}
