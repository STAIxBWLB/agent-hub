import { registerConsoleConformance } from "@staix/agent-console/conformance";
import plugin from "../src/ui/plugin.ts";

// #1632, #1635: the published console's own kit over this plugin: manifest, every panel, the declared lineage read and the revision contract.
registerConsoleConformance(plugin);
