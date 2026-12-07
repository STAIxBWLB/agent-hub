// #2024: the one place the hub loads `@staix/agent-review/core`. Loading never throws: the CLI commands that repair an unsupported install
// (`ahub status`, `ahub upgrade`) import this module too. Every hub AREV operation (a packet, a ledger write, a reviewer-pool walk) calls
// `assertArevCore()` first, so no core call runs from a core whose contract this hub does not support.
import { CORE_CONTRACT } from "@staix/agent-review/core";
import { assertArevContract } from "./arev-range.ts";

/** Refuse, naming the installed contract and the fix, when the loaded core's contract is not supported. `contract` is for tests. */
export function assertArevCore(contract: unknown = CORE_CONTRACT): void { assertArevContract(contract); }

export * from "@staix/agent-review/core";
