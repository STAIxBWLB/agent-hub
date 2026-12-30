import { afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerConsoleConformance } from "@staix/agent-console/conformance";
import plugin from "../src/ui/plugin.ts";

// #1632, #1635: the published console's own kit over this plugin: manifest, every panel, the declared lineage read and the revision contract.
// The kit makes temp homes of its own and leaves them behind unless it is given one.
const home = mkdtempSync(join(tmpdir(), "ahub-acon-conformance-"));
registerConsoleConformance(plugin, { home });
afterAll(() => rmSync(home, { recursive: true, force: true }));
