# AOT receipt for the whole CLI and one daemon (Refs #2357)

Measured at `3e871ee6050794333daa43f30b652da030ae1443` (the commit that added `scripts/benchmarks/aot-cli-daemon.ts`; the product tree is unchanged from main at 6e48650d0), Bun 1.5.0, ahub 0.68.0. The owner decided on 2026-12-20 that #2385 converts to AOT unconditionally, so this receipt is input for that work, not a gate. Thresholds below are reported as measured.

Platforms: macOS arm64 (local) and Linux x86_64 (dgx01 container via `dot remote run`). Every run uses a private `HOME`, `AGENTHUB_HOME`, `TMPDIR` and a disposable project. No compiled executable touched a real hub. The Linux commit field in the raw JSON is empty because the mirror has no `.git`.

## Entry points and assets

```
bun build --compile --aot src/cli/main.js \
  --asset templates --asset package.json --asset plugins \
  --asset scripts/check-docs.mjs --asset src/ui/index.html --outfile ahub-aot
bun build --compile --aot scripts/benchmarks/aot-daemon-entry.ts <same assets> --outfile daemon-aot
```

Without the five `--asset` flags the build succeeds, `--help` and `--version` work, but `ahub init` fails with ENOENT on `/templates/config.json` (all 10 equivalence cases differ, because the shared `init` step fails). The compiled whole CLI cannot start a daemon: `ahub up` captures and spawns the package tree, so the daemon legs compile `aot-daemon-entry.ts` and drive it with the JIT CLI. The executable is 173 MB on macOS arm64.

## AC1: `bun check --aot src/cli/main.js`

Identical classes on both platforms except Linux reports 15 TS100098 where macOS reports 16 (not investigated). No error blocks compilation. All are warnings.

| Code | Count (macOS) | Class |
| --- | --- | --- |
| TS100058 non-constant RegExp (13, in `web-fetch.ts`, `rooms/store-validate.ts` and two dependencies) | 13 | works unchanged, compiled at run time |
| TS100098 reads a file path absent from the executable (`templates/*`, `package.json`, `plugins/agent-hub/server.js`, `scripts/check-docs.mjs`, `src/ui/index.html`, `.git`) | 16 | needs a build flag (`--asset`), except `.git` which is a runtime repo lookup and is fine |
| TS100096 dynamic `require()` created at run time | 3 | needs a code change, not made, unless built with `--aot-allow-code-from-disk` |
| TS100064 non-constant import path | 1 | needs a build flag (`--aot-allow-code-from-disk`) or an entry point |
| TS100173 `@staix/agent-mem` session-brief worker looked up on disk | 1 | needs a code change in the dependency (ship beside the executable, find via `process.execPath`), not made. Not on the measured paths |
| TS100175 `@staix/agent-mem` folder passed to code that lists it | 1 | needs a build flag (`--asset node_modules/@staix/agent-mem`) or the dependency change above |

Blocks compilation: none.

## AC2: source-assumption groups (counted at this commit under `src/`)

- `process.execPath`: 33 files, listed below. Outcome: works unchanged for the ones that only print or compare it. The spawn sites (`ahub up`, adapters that re-run the CLI) re-enter the compiled executable, not `bun <script>`, so they need a code change, described, not made. The daemon start is the one that matters here.
- `import.meta.dir` / `url` / `path` / `file`: 43 files. Works with the five `--asset` flags (templates, package.json, plugins, check-docs, UI), as the equivalence run shows.
- dynamic `import()` with a non-literal specifier: 2 sites (TS100064 and TS100096 above). Works with `--aot-allow-code-from-disk` or needs a code change.
- `readFileSync` / `Bun.file`: 98 files. Works unchanged where the path is an asset or user data. The 16 TS100098 paths need `--asset`.

`process.execPath` files:

- `src/adapters/claude-implementer.ts`
- `src/adapters/conformance/acp.ts`
- `src/adapters/conformance/codex.ts`
- `src/adapters/conformance/local-pi.ts`
- `src/adapters/conformance/owned-acp.ts`
- `src/adapters/presets.ts`
- `src/adapters/relay-launcher.ts`
- `src/cli/agents-presets.ts`
- `src/cli/commands/launch-line.ts`
- `src/cli/commands/recovery.ts`
- `src/cli/console.ts`
- `src/cli/hook-program.ts`
- `src/cli/init.ts`
- `src/cli/install-paths.ts`
- `src/cli/main.ts`
- `src/cli/recovery-launch.ts`
- `src/cli/recovery-package.ts`
- `src/cli/recovery-version-preflight.ts`
- `src/cli/smoke-pty.ts`
- `src/cli/upgrade-keep-plan.ts`
- `src/cli/upgrade-runtime.ts`
- `src/hub/claude-shell-wrapper.ts`
- `src/hub/code-facts.ts`
- `src/hub/control/board-messages.ts`
- `src/hub/daemon.ts`
- `src/hub/lifecycle.ts`
- `src/hub/manager.ts`
- `src/hub/release-admission.ts`
- `src/hub/runtime-capture-prune.ts`
- `src/hub/sdlc-release.ts`
- `src/hub/text-projection.ts`
- `src/pi/dependency-publish.ts`
- `src/pi/task-dependencies.ts`

## AC3: whole CLI, 30 runs, 2 warm-up, compiled vs JIT (ms, MB)

| Platform | Op | JIT p50 / p95 wall | AOT p50 / p95 wall | p50 wall change | JIT p50 RSS | AOT p50 RSS |
| --- | --- | --- | --- | --- | --- | --- |
| macOS arm64 | `--help` | 94.70 / 121.07 | 24.21 / 39.98 | -74.4% | 75.0 | 36.1 |
| macOS arm64 | `--version` | 22.47 / 23.97 | 9.66 / 11.74 | -57.0% | 22.1 | 15.0 |
| Linux x86_64 | `--help` | 125.16 / 127.94 | 16.25 / 18.24 | -87.0% | 49.0 | 47.3 |
| Linux x86_64 | `--version` | 5.40 / 5.98 | 3.33 / 4.41 | -38.2% | 19.3 | 19.3 |

No failed runs.

## AC4: one daemon, 40 board rounds (propose, list, show), idle window 600 s

The idle window was 600 s, not one hour. Numbers are after warm-up and after the 600 s idle.

| Platform | Variant | RSS warm | RSS idle | Idle CPU | Board round trip p95 |
| --- | --- | --- | --- | --- | --- |
| macOS arm64 | JIT | 184.1 | 324.1 | 5.67% | 116.66 ms |
| macOS arm64 | AOT | 82.0 | 118.8 | 5.09% | 116.72 ms |
| Linux x86_64 | JIT | 121.3 | 115.7 | 0.33% | 145.53 ms |
| Linux x86_64 | AOT | 72.6 | 70.6 | 0.17% | 141.85 ms |

The macOS idle CPU of about 5% for both variants comes from the daemon's own activity on a busy shared Mac, so it is the same for both and is not an AOT effect. JIT RSS grew 76% on macOS during idle, AOT 45%. A one hour run was not made.

## AC5: equivalence

Ten cases (`--version`, `--help`, `help task`, `help daemon`, `specs list`, `status`, `board` with no hub, `doctor`, an unknown command, `check-path --hook` outside a hub), each after `init --no-specs` in a private git project, compared on exit code and stdout plus stderr with ids and paths normalized. All 10 are equal on both platforms with the five assets. Without the assets none is equal, because `init` fails (cause above).

## AC6: thresholds from #2336, as measured

| Target | Platform | Threshold | Result | Met |
| --- | --- | --- | --- | --- |
| CLI p50 wall at least 25% lower | macOS arm64 | `--help`, `--version` | -74.4%, -57.0% | yes |
| CLI p50 wall at least 25% lower | Linux x86_64 | `--help`, `--version` | -87.0%, -38.2% | yes |
| Daemon RSS at least 20% lower | macOS arm64 | warm, idle | -55.5%, -63.3% | yes |
| Daemon RSS at least 20% lower | Linux x86_64 | warm, idle | -40.1%, -39.0% | yes |
| Daemon board p95 no more than 10% worse | macOS arm64 | | +0.05% | yes |
| Daemon board p95 no more than 10% worse | Linux x86_64 | | -2.5% | yes |

The daemon legs use a compiled `aot-daemon-entry.ts`, not `ahub up`, so a shipped daemon still needs the `process.execPath` spawn change in AC2.

## #2385 T1: can the retained-runtime store and recovery staging hold an executable

Not as written, and no code change was made here. `src/cli/recovery-package.ts` stages and verifies a package tree: it requires `node_modules`, a scope directory and a `source` directory with `src` (`lstatSync(...).isDirectory()`, refusing symlinks and any entry that is not a file or directory), and copies assets with `cpSync` recursively. A single compiled executable fails that layout check. Holding one needs a second package kind: a regular file with its mode bits, a size and a sha256 digest in place of the tree walk, copied with a temp file and rename, plus the five assets from AC2 beside it. The store itself only keeps bytes under a path, so the change is confined to the layout and inspection steps.

## Reproduce

`bun scripts/benchmarks/aot-cli-daemon.ts cli|daemon|equiv --exe <ahub-aot> [--daemon-exe <daemon-aot>] [--runs 30] [--idle-seconds 600] [--ops 40]`. The header of the script has the build commands.
