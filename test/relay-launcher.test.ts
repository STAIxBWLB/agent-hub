import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { realPath } from "../src/hub/project.ts";

const plugin = resolve(import.meta.dir, "../plugins/agent-hub");
const { args } = (await Bun.file(join(plugin, ".mcp.json")).json()).mcpServers["agent-hub"] as { args: string[] };
const ping = '{"jsonrpc":"2.0","id":7,"method":"ping"}';

const probeBodies = {
  match: "printf '1\\n'",
  mismatch: "printf '2\\n'",
  failure: "printf '1\\n'; exit 11",
  timeout: "exec /bin/sleep 20",
  "exec-error": '/bin/rm -- "$0"; printf "1\\n"',
};

for (const scenario of ["match", "missing", "mismatch", "failure", "timeout", "exec-error"] as const) {
  test(`Claude plugin relay selection: ${scenario}`, async () => {
    const root = realPath(mkdtempSync(join(tmpdir(), "ahub-launch-")));
    try {
      const bin = join(root, "suite bin"), state = join(root, ".agenthub", "state"), log = join(root, "asuite.log");
      mkdirSync(bin);
      mkdirSync(state, { recursive: true });
      writeFileSync(join(root, ".agenthub", "config.json"), "{}");
      if (scenario !== "missing") writeFileSync(join(bin, "asuite"), `#!/bin/sh
printf '%s\\n' "$*" >> "$FIXTURE_LOG"
if [ "$#" -eq 3 ] && [ "$1" = mcp-shim ] && [ "$2" = ahub ] && [ "$3" = --contract ]; then
  ${probeBodies[scenario]}
  exit 0
fi
[ "$#" -eq 2 ] && [ "$1" = mcp-shim ] && [ "$2" = ahub ] || exit 12
IFS= read -r line || exit 13
printf '%s|%s|%s\\n' "$$" "$FIXTURE_MARKER" "$line"
`, { mode: 0o700 });

      if (scenario !== "missing" && scenario !== "timeout") Bun.spawnSync([join(bin, "asuite")], { env: { PATH: bin, FIXTURE_LOG: "/dev/null" } }); // warm the fresh executable outside the 500 ms probe
      const child = Bun.spawn([process.execPath, ...args.map(arg => arg.replace("${CLAUDE_PLUGIN_ROOT}", plugin))], {
        cwd: root,
        env: { PATH: bin, HOME: root, AGENTHUB_HOME: join(root, "hub"), AMEM_HOME: join(root, "amem"),
          AGENTHUB_PROJECT_DIR: root, AGENTHUB_STATE_DIR: state, AGENTHUB_MODE: "tools", AGENTHUB_PEER_ID: "codex",
          FIXTURE_LOG: log, FIXTURE_MARKER: "inherited" },
        stdin: "pipe", stdout: "pipe", stderr: "pipe", timeout: 5000, killSignal: "SIGKILL",
      });
      child.stdin.write(ping + "\n");
      child.stdin.end();
      const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect(code, stderr).toBe(0);
      if (scenario === "match") {
        expect(stdout).toBe(`${child.pid}|inherited|${ping}\n`);
        expect(readFileSync(log, "utf8")).toBe("mcp-shim ahub --contract\nmcp-shim ahub\n");
      } else {
        expect(stdout).toBe('{"result":{},"jsonrpc":"2.0","id":7}\n');
        if (scenario !== "missing") expect(readFileSync(log, "utf8")).toBe("mcp-shim ahub --contract\n");
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}
