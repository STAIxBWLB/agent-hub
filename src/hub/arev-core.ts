// #2024: the one place the hub loads `@staix/agent-review/core`. The contract is checked here, when the module first loads, so no hub path
// reaches a core call (buildPacket, packetSettings, readLedger, recordReview, ...) from a core whose contract this hub does not support.
import { CORE_CONTRACT } from "@staix/agent-review/core";
import { assertArevContract } from "./arev-range.ts";

assertArevContract(CORE_CONTRACT);

export * from "@staix/agent-review/core";
