import { expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function runWarmUp(mode: "ok" | "failed" | "missing" | "hanging", runner: "hosted" | "actions-only" | "local" = "hosted") {
  const root = mkdtempSync(join(tmpdir(), "ahub-check-warm-gh-"));
  const bin = join(root, "bin"), log = join(root, "calls"), pidFile = join(root, "gh.pid");
  try {
    mkdirSync(bin);
    mkdirSync(join(root, "scripts"));
    for (const file of ["check.sh", "progress-tee.sh", "hang-watch.sh"]) {
      copyFileSync(join(import.meta.dir, "../scripts", file), join(root, "scripts", file));
    }
    writeFileSync(join(root, "scripts/check-owned-processes.mjs"), "");
    writeFileSync(join(root, "scripts/record-test-process.mjs"), "");
    const executable = (name: string, body: string) => writeFileSync(join(bin, name), "#!/bin/bash\n" + body + "\n", { mode: 0o755 });
    executable("warm-git", `echo git >> "$PROBE_LOG"`);
    executable("bun", `if [ "$1" = test ]; then echo suite >> "$PROBE_LOG"; echo '(pass) fixture [1ms]' >&2; fi`);
    if (mode !== "missing") executable("warm-gh", `
      printf 'gh|%s|%s|%s\\n' "$*" "$GH_PROMPT_DISABLED" "$GH_NO_UPDATE_NOTIFIER" >> "$PROBE_LOG"
      printf '%s\\n' "$$" > "$PROBE_PID"
      echo fake-private-output
      echo fake-private-error >&2
      ${mode === "hanging" ? "exec /bin/sleep 60" : mode === "failed" ? "exit 1" : "exit 0"}
    `);
    if (mode === "hanging") executable("sleep", `
      if [ "$*" = 15 ]; then
        echo 'watchdog 15' >> "$PROBE_LOG"
        for (( attempt=0; attempt<100; attempt++ )); do [ ! -s "$PROBE_PID" ] || break; /bin/sleep 0.01; done
        exec /bin/sleep 0.1
      fi
      exec /bin/sleep "$@"
    `);
    const child = Bun.spawnSync(["/bin/bash", "scripts/check.sh"], {
      cwd: root, timeout: 5000,
      env: {
        PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        AHUB_CHECK_SHARD: "2/4", AHUB_CHECK_WARM_GH: join(bin, "warm-gh"), AHUB_CHECK_WARM_GIT: join(bin, "warm-git"),
        ...(runner !== "local" ? { GITHUB_ACTIONS: "true" } : {}),
        ...(runner === "hosted" ? { RUNNER_ENVIRONMENT: "github-hosted" } : {}),
        PROBE_LOG: log, PROBE_PID: pidFile,
      },
      stdout: "pipe", stderr: "pipe",
    });
    const calls = readFileSync(log, "utf8").trim().split("\n");
    if (mode === "hanging" && existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, "utf8"));
      expect(() => process.kill(pid, 0)).toThrow();
    }
    const stdout = child.stdout.toString(), stderr = child.stderr.toString();
    expect(child.exitCode, stderr).toBe(0);
    expect(stdout).toContain("check: OK (shard 2/4)");
    expect(stdout + stderr).not.toContain("fake-private");
    return { calls, lines: stderr.split("\n").filter(line => line.startsWith("check: gh warm-up")) };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

for (const mode of ["ok", "failed", "missing", "hanging"] as const) {
  test(`the hosted shard reports a redacted gh warm-up for ${mode}`, () => {
    const { calls, lines } = runWarmUp(mode);
    const gh = "gh|auth status --hostname github.com|1|1";
    expect(calls.filter(line => line.startsWith("gh|"))).toEqual(mode === "missing" ? [] : [gh]);
    expect(calls.slice(-2)).toEqual(["git", "suite"]);
    if (mode === "hanging") expect(calls).toContain("watchdog 15");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(new RegExp(`^check: gh warm-up \\d+ ms \\(${mode === "hanging" ? "timed out" : mode}\\)$`));
  }, 8000);
}

test("a local shard does not call gh even when an override is set", () => {
  expect(runWarmUp("ok", "local")).toEqual({ calls: ["git", "suite"], lines: [] });
}, 8000);

test("a simulated Actions shard without a hosted runner does not call gh", () => {
  expect(runWarmUp("ok", "actions-only")).toEqual({ calls: ["git", "suite"], lines: [] });
}, 8000);
