/** Compatibility exports; the project MCP layer is native adapter policy. */
export { JCODE_MCP_FILE, JCODE_MCP_NAME, jcodeMcpEntry, jcodeMcpReady, configureJcodeMcp, jcodeExtraMcpServers, splitJcodeMcpServers, jcodeMcpInventory, jcodeMcpReport } from "../adapters/definitions/native-cli-jcode-mcp.ts";
export { jcodeOwnHome, sameJcodeHome, hubJcodeHomePath, planJcodeHome, applyJcodeHome, jcodeLoginCommand, type JcodeHomePlan } from "../adapters/definitions/native-cli-jcode-home.ts";
