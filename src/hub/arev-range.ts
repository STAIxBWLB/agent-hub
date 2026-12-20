import packageJson from "../../package.json";

/**
 * #2024: the first-party review core is declared as `>=X.Y.Z <1.0.0` (floor 0.25.0, the first release that publishes `coreContract` in
 * its package.json), so a core release inside the contract reaches users without a hub release. The contract major, not the version number, decides
 * whether the core is compatible. Same shape as the agent-mem host API range in agent-mem-range.ts.
 */
// used-by: test/arev-core-contract.test.ts
export const AREV_RANGE: string = packageJson.dependencies["@staix/agent-review"];
/** The CORE_CONTRACT majors this hub supports. A new major is a reviewed hub change (raise it here with the tests). */
const AREV_CONTRACT_MAJORS: readonly number[] = [2, 3];

/** The declared form: `>=0.M.P <1.0.0` with the floor at or above 0.25.0. */
export function isArevFloorRange(value: unknown): boolean {
  const match = /^>=0\.(\d+)\.(\d+) <1\.0\.0$/.exec(typeof value === "string" ? value : "");
  return !!match && Number(match[1]) >= 25;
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
  return `@staix/agent-review reports core contract ${JSON.stringify(contract)}, but this agent-hub supports majors ${AREV_CONTRACT_MAJORS.join(", ")}; `
    + `run \`asuite update arev ahub\` to install the matching releases, or install an agent-review inside ${AREV_RANGE}`;
}

export function assertArevContract(contract: unknown): void {
  if (!arevContractOk(contract)) throw new Error(arevContractRefusal(contract));
}

const AREV_CONDUCTOR_CONTRACT_MIN = "3.2.0";

export type ArevCommandInput =
  | { op: "host" | "packet" | "run" | "show" | "record" | "gate"; id: number }
  | {
    op: "resolve";
    id: number;
    finding: string;
    record: string;
    as: "accepted" | "fixed" | "false_positive" | "deferred";
    issue?: string;
    evidence?: string[];
    rationale?: string;
  }
  | {
    op: "decide";
    id: number;
    as: "redesign" | "narrow" | "split" | "continue";
    rationale: string;
    record?: string;
    base?: string;
  };

const commandText = (value: unknown, max = 512): value is string => typeof value === "string" && !!value.trim()
  && value.isWellFormed() && !/[\p{Cc}\p{Cf}]/u.test(value) && Buffer.byteLength(value) <= max;
const commandRecord = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const commandBase = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
function commandObject(raw: unknown, keys: readonly string[]): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const prototype = Object.getPrototypeOf(raw);
  if (prototype !== Object.prototype && prototype !== null) return;
  const row = raw as Record<string, unknown>;
  return Object.keys(row).every(key => keys.includes(key)) && Object.values(row).every(value => value !== undefined) ? row : undefined;
}

// used-by: src/cli/commands/arev.ts
export function cleanArevCommandInput(raw: unknown): ArevCommandInput | undefined {
  const common = ["op", "id"] as const;
  const row = commandObject(raw, [...common, "finding", "record", "as", "issue", "evidence", "rationale", "base"]);
  if (!row || typeof row.op !== "string" || typeof row.id !== "number" || !Number.isSafeInteger(row.id) || row.id < 1) return;
  const { op, id } = row;
  if (["host", "packet", "run", "show", "record", "gate"].includes(op)) {
    return Object.keys(row).length === common.length ? { op: op as "host" | "packet" | "run" | "show" | "record" | "gate", id } : undefined;
  }
  if (op === "decide") {
    if (!["redesign", "narrow", "split", "continue"].includes(String(row.as)) || !commandText(row.rationale, 4000)
      || row.record !== undefined && !commandRecord(row.record) || row.base !== undefined && !commandBase(row.base)
      || row.record !== undefined && row.base !== undefined) return;
    return {
      op, id, as: row.as as "redesign" | "narrow" | "split" | "continue", rationale: row.rationale,
      ...(typeof row.record === "string" ? { record: row.record } : {}), ...(typeof row.base === "string" ? { base: row.base } : {}),
    };
  }
  if (op !== "resolve" || !commandText(row.finding, 4096) || !commandRecord(row.record)
    || !["accepted", "fixed", "false_positive", "deferred"].includes(String(row.as))
    || row.issue !== undefined && !commandText(row.issue) || row.rationale !== undefined && !commandText(row.rationale, 4000)) return;
  if (row.evidence !== undefined && (!Array.isArray(row.evidence) || row.evidence.length > 8 || row.evidence.some(item => !commandText(item)))) return;
  return {
    op, id, finding: row.finding, record: row.record, as: row.as as "accepted" | "fixed" | "false_positive" | "deferred",
    ...(typeof row.issue === "string" ? { issue: row.issue } : {}),
    ...(Array.isArray(row.evidence) ? { evidence: [...row.evidence] as string[] } : {}),
    ...(typeof row.rationale === "string" ? { rationale: row.rationale } : {}),
  };
}

export type ArevConductorAction = Readonly<{
  project: string;
  revision: string;
  head: string;
} & (
  | ({ kind: "decide"; pr: number; as: "redesign" | "narrow" | "split" | "continue"; rationale: string }
    & ({ record: string } | { record: null; base: string }))
  | {
    kind: "resolve";
    pr: number | "none";
    record: string;
    finding: string;
    as: "accepted" | "fixed" | "false_positive" | "deferred";
    rationale?: string;
    evidence?: readonly string[];
    issue?: string;
  }
)>;

export interface ArevConductorConfirmation {
  actor: string;
  instruction: string;
  digest: string;
}

export interface ArevConductorCore {
  conductorSnapshot(cwd: string, options?: { home?: string }): {
    project: string;
    revision: string;
    events: readonly unknown[];
  };
  applyConductorAction(
    cwd: string,
    action: ArevConductorAction,
    confirm: (action: ArevConductorAction, digest: string) => ArevConductorConfirmation | undefined,
    options?: { home?: string },
  ): { status: "applied" | "already_applied"; event: unknown };
}

export type ArevConductorCapability =
  | { ok: true; core: ArevConductorCore }
  | { ok: false; reason: string };

// used-by: test/arev-core-contract.test.ts
export function arevConductorContractOk(contract: unknown): boolean {
  const match = /^(\d+)\.(\d+)\.\d+$/.exec(typeof contract === "string" ? contract : "");
  return !!match && Number(match[1]) === 3 && Number(match[2]) >= 2;
}

// used-by: test/arev-core-contract.test.ts
export function arevConductorCapability(contract: unknown, candidate: unknown): ArevConductorCapability {
  const update = `run \`asuite update arev ahub\` to install an agent-review with core contract ${AREV_CONDUCTOR_CONTRACT_MIN} or later and both conductor host functions`;
  if (!arevConductorContractOk(contract)) return { ok: false, reason: `this agent-review does not provide core contract ${AREV_CONDUCTOR_CONTRACT_MIN} or later; ${update}` };
  const core = candidate && typeof candidate === "object" ? candidate as Partial<ArevConductorCore> : {};
  if (typeof core.conductorSnapshot !== "function" || typeof core.applyConductorAction !== "function") {
    return { ok: false, reason: `this agent-review does not export conductorSnapshot and applyConductorAction; ${update}` };
  }
  return { ok: true, core: core as ArevConductorCore };
}

export async function loadArevConductorCapability(): Promise<ArevConductorCapability> {
  try {
    const candidate: unknown = await import("@staix/agent-review/core");
    const contract = (candidate as { CORE_CONTRACT?: unknown }).CORE_CONTRACT;
    return arevConductorCapability(contract, candidate);
  } catch {
    return { ok: false, reason: "the @staix/agent-review core could not be loaded; run `asuite update arev ahub` to install matching releases" };
  }
}
