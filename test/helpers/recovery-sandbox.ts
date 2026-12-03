// #1830 S5i: the isolated project root and process environment shared by the conductor-recovery fixtures. The caller owns the root: it calls restoreEnv() and removes root in its own close().
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realPath } from "../../src/hub/project.ts";

export function recoverySandbox(prefix: string) {
  const root = realPath(mkdtempSync(join(tmpdir(), prefix))), stateDir = join(root, ".agenthub", "state"), home = join(root, "home");
  const overrides = Object.keys(process.env).filter(key => key.startsWith("OMNIROUTE_") || key.startsWith("CF_ACCESS_"));
  const keys = ["HOME", "PATH", "AGENTHUB_HOME", "AGENTHUB_PEER_ID", "AMEM_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "KIMI_CODE_HOME", "JCODE_HOME", "AGENTHUB_RECOVERY_OPERATION", "AGENTHUB_RECOVERY_CONDUCTOR", "AGENTHUB_RECOVERY_CONTINUATION", ...overrides];
  const old = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  for (const key of [...overrides, "AGENTHUB_PEER_ID", "AGENTHUB_RECOVERY_OPERATION", "AGENTHUB_RECOVERY_CONDUCTOR", "AGENTHUB_RECOVERY_CONTINUATION"]) delete process.env[key];
  Object.assign(process.env, { HOME: home, PATH: "/usr/bin:/bin", AGENTHUB_HOME: home, AMEM_HOME: join(home, "memory"), CLAUDE_CONFIG_DIR: join(home, "claude"), CODEX_HOME: join(home, "codex"), KIMI_CODE_HOME: join(home, "kimi"), JCODE_HOME: join(home, "jcode") });
  const restoreEnv = () => {
    for (const [key, value] of Object.entries(old)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  };
  return { root, stateDir, home, restoreEnv };
}
