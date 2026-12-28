#!/usr/bin/env bash
# The one gate: typecheck, plugin bundle freshness, package contents, unit + integration tests. Non-zero on any failure.
set -euo pipefail
cd "$(dirname "$0")/.."

# #610: `--changed [<base>]` runs every non-test step and only the tests the change touches (scripts/changed-tests.mjs).
# Agents run it before a PR; the full gate is CI's on both OSes.
changed=0
changed_base=""
if [ "${1:-}" = "--changed" ]; then changed=1; changed_base=${2:-}; fi

# #548: `AHUB_CHECK_SHARD=i/n` runs one slice of the full suite, balanced by the recorded per-file times in scripts/test-timings.json (bun test --shard --timings:
# every file runs in exactly one shard). Shard 1 also runs the steps that must happen once per gate (docs, typecheck, roles, bundle, package); the others only install and test.
# Hosted CI sets the slice explicitly. A CI slice always uses the full suite's selection.
shard="${AHUB_CHECK_SHARD:-}"
if [ -n "$shard" ]; then
  case "$shard" in
    [1-9]/[1-9]|[1-9]/[1-9][0-9]|[1-9][0-9]/[1-9][0-9]) ;;
    *) echo "check: AHUB_CHECK_SHARD must be i/n, such as 2/4 (got '$shard')" >&2; exit 2 ;;
  esac
  if [ "${shard%%/*}" -lt 1 ] || [ "${shard%%/*}" -gt "${shard##*/}" ]; then echo "check: AHUB_CHECK_SHARD $shard: i must be between 1 and n" >&2; exit 2; fi
  if [ "$changed" -eq 1 ]; then echo "check: AHUB_CHECK_SHARD and --changed cannot be combined" >&2; exit 2; fi
fi

# #2399: AHUB_CHECK_SHARDS=2..4 runs one full selection as that many concurrent bun shards inside this single admitted run: one heavy-job slot, one verdict,
# and the split and weights CI already uses (Bun's --shard over scripts/test-timings.json). It never narrows to a changed-file subset (a subset stays a
# subset, below), and it never combines with AHUB_CHECK_SHARD, which selects one slice of the suite rather than fanning the suite out.
explicit_shards=${AHUB_CHECK_SHARDS-}
shards=${explicit_shards:-1}
if [ -z "${AHUB_CHECK_SHARD+x}" ] && [ -z "${AHUB_CHECK_SHARDS+x}" ]; then
  case "$(uname -s)" in
    Linux) shards=4 ;;
    *) shards=2 ;;
  esac
fi
case "$shards" in
  1|2|3|4) ;;
  *) echo "check: AHUB_CHECK_SHARDS must be 1, 2, 3 or 4 (got '$shards')" >&2; exit 2 ;;
esac
if [ "$shards" -gt 1 ] && [ -n "$shard" ]; then echo "check: AHUB_CHECK_SHARDS and AHUB_CHECK_SHARD cannot be combined" >&2; exit 2; fi

# #1577 entry 3: every step that can end the gate names itself. `step NAME CMD...` runs CMD and, when it exits non-zero, prints one
# `check: FAILED step 'NAME' (exit N)` line (a GitHub annotation too under Actions) and exits with CMD's own status, so a red shard never
# needs its log read to find the step. It changes no exit status and retries nothing.
failed_line() {
  echo "check: FAILED $1" >&2
  if [ -n "${GITHUB_ACTIONS:-}" ]; then echo "::error title=check failed::$1"; fi
}
step() {
  local name=$1 rc=0
  shift
  "$@" || rc=$?
  if [ "$rc" -ne 0 ]; then failed_line "step '$name' (exit $rc)"; exit "$rc"; fi
}

# One heavy job per repo (#398): every worktree shares the git common dir, so a second gate waits here instead of
# depending on a chat message being read in time. AHUB_CHECK_LOCK_WAIT_S bounds the wait (0 fails at once).
# ponytail: liveness is `kill -0`, so a reused pid keeps a crashed holder's slot until its directory is removed by
# hand, and two waiters reaping the same dead holder can both start; move the slot into the hub if either bites.
heavy_lock=""
release_heavy() { if [ -n "$heavy_lock" ]; then rm -rf "$heavy_lock"; heavy_lock=""; fi; }
if common=$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null); then
  lock="$common/ahub-heavy.lock"
  wait_s=${AHUB_CHECK_LOCK_WAIT_S:-1800}
  waited=0
  until mkdir "$lock" 2>/dev/null; do
    holder=$(cat "$lock/owner" 2>/dev/null || true)
    pid=${holder%% *}
    if [ -n "$pid" ] && ! kill -0 "$pid" 2>/dev/null; then rm -rf "$lock"; continue; fi
    if [ "$waited" -ge "$wait_s" ]; then echo "check: heavy-job slot still held by ${holder:-an unknown run} ($lock)" >&2; exit 1; fi
    if [ "$waited" -eq 0 ]; then echo "check: waiting for the heavy-job slot held by ${holder:-a starting run}" >&2; fi
    sleep 5; waited=$((waited + 5))
  done
  heavy_lock=$lock
  echo "$$ since $(date '+%H:%M:%S') in $PWD" > "$lock/owner"
  trap release_heavy EXIT
fi

if [ -z "$shard" ] || [ "${shard%%/*}" = "1" ]; then AHUB_CHECK_ROADMAP=1 step "docs check" node scripts/check-docs.mjs; fi
# The install's own output stays quiet inside the wrapped command: a redirection on this line would cover `step` too and swallow the
# `::error` annotation failed_line prints for GitHub Actions.
step "bun install" bash -c 'bun install --frozen-lockfile >/dev/null'
# Release N-1, the older supported protocol floor and the review writer from before contract 4 are separately exact-locked test fixtures, never root CLI dependencies.
for fixture_dir in test/fixtures/protocol-v16 test/fixtures/release-n-1 test/fixtures/review-contract-3; do
  if [ -f "$fixture_dir/package.json" ]; then step "fixture install $fixture_dir" bash -c 'cd "$1" && bun install --frozen-lockfile >/dev/null' _ "$fixture_dir"; fi
done
if [ -z "$shard" ] || [ "${shard%%/*}" = "1" ]; then
  if [ "$(uname -s)" = "Darwin" ]; then
    # ponytail: the 5120 MiB heap is about twice the measured 2.45 GiB peak and leaves headroom on the 7 GB runner; split the program with incremental builds or project references when it no longer fits.
    NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--max-old-space-size=5120" step "typecheck" bun x tsc --noEmit
  else
    step "typecheck" bun x tsc --noEmit
  fi
  step "ahead-of-time check" bun check --aot src/cli/main.js
  step "compatibility source review" bun scripts/compat-source-review.ts
  step "roles check" bun scripts/check-roles.ts
  step "hardcoded-values inventory" bun scripts/inventory-hardcoded-values.ts --check   # #719 (#1180): unknown keys may only shrink, never grow
  step "unused exports" bun scripts/unused-exports.ts --check   # #1649: an export of src/ that nothing imports may only shrink, never grow
  step "light entry import graph" bun scripts/check-import-graph.ts --check
  step "cli output inventory" bun scripts/cli-output-inventory.ts --check   # #1654 T4: a help or renderer change that ages the committed snapshot fails here, not at review
  step "refusal continuations" bun scripts/refusal-inventory.ts --check
  step "readme facts" bun scripts/readme-facts.ts   # #1268: generated doc facts match package.json and .bun-version (`--write` fixes)
  step "bundle freshness" bun scripts/build.mjs --check
  step "package contents" node scripts/check-package.mjs # includes the standalone pet host, JXA and HTML assets
fi

test_args=()
if [ "$changed" -eq 1 ]; then
  selection=$(node scripts/changed-tests.mjs ${changed_base:+"$changed_base"}) || { rc=$?; failed_line "step 'changed-tests selection' (exit $rc)"; exit "$rc"; }
  if [ "$selection" = "ALL" ]; then echo "check: --changed selected the full suite" >&2
  elif [ -z "$selection" ]; then echo "check: --changed found no affected tests"; echo "check: OK (changed)"; exit 0
  else
    while IFS= read -r file; do test_args+=("$file"); done <<< "$selection"
    echo "check: --changed runs ${#test_args[@]} test files" >&2
  fi
fi
# A subset stays a subset (#2399 AC1): fanning out is for the full selection, whose split is the one the CI shards already use. A narrowed run stays serial.
if [ "$shards" -gt 1 ] && [ ${#test_args[@]} -gt 0 ]; then
  if [ -n "$explicit_shards" ]; then
    echo "check: AHUB_CHECK_SHARDS=$shards needs the full suite, not ${#test_args[@]} selected test files; running them serially" >&2
  fi
  shards=1
fi

# #2434: an explicit serial full run cannot finish under the default backstop when the recorded suite is already longer.
hang_s=${AHUB_CHECK_HANG_S:-2700}
if [ "$explicit_shards" = 1 ] && [ -z "$shard" ] && [ ${#test_args[@]} -eq 0 ] && [ -z "${AHUB_CHECK_HANG_S:-}" ]; then
  recorded_s=$(node -p 'Math.ceil(Object.values(require("./scripts/test-timings.json").files).reduce((sum, ms) => sum + ms, 0) / 1000)') || { rc=$?; failed_line "step 'serial timing estimate' (exit $rc)"; exit "$rc"; }
  if [ "$recorded_s" -gt "$hang_s" ]; then
    echo "check: AHUB_CHECK_SHARDS=1 estimates ${recorded_s}s for the full suite, above AHUB_CHECK_HANG_S=${hang_s}s. Unset AHUB_CHECK_SHARDS or set AHUB_CHECK_HANG_S explicitly." >&2
    exit 2
  fi
fi

if [ -n "$shard" ] || [ "$shards" -gt 1 ]; then
  if [ -n "$shard" ]; then
    test_args=("--shard=$shard" "--timings=scripts/test-timings.json")
    echo "check: shard $shard of the full suite (scripts/test-timings.json)" >&2
  fi
  # #548: a shard starts the suite cold. Several tests run the system git (PATH=/usr/bin:/bin) with a 1000 ms timeout; on a fresh hosted macOS runner the first execs of /usr/bin/git
  # (the Xcode shim, then the real binary) take over a second, and each is killed at the timeout before it can finish, so the first tests that use it fail (hosted shards 3 and 4 of PR #954:
  # 8 tests, all at the 1000 ms timeout, where the same tests take about 140 ms in an unsharded leg that has run git earlier). One unbounded exec warms it. Failure to warm is not a failure.
  # A local fan-out (#2399) starts each of its shards the same way, so it warms once here, before the first of them, and never in a plain unsharded run.
  # A hosted GitHub runner (GITHUB_ACTIONS=true and RUNNER_ENVIRONMENT=github-hosted) also probes gh once.
  # Pi and the local worker wait for the same auth status check.
  # ponytail: warm only git and gh, and measure gh. If more first-use delays show up, trace the slow step before adding another warm-up.
  if [ "${GITHUB_ACTIONS:-}" = true ] && [ "${RUNNER_ENVIRONMENT:-}" = github-hosted ]; then
    warm_gh() (
      local executable=$1 pid watchdog result=ok
      if ! command -v "$executable" >/dev/null 2>&1; then printf 'missing\n'; return; fi
      # Use separate process groups so the timeout also stops any probe descendants.
      set -m
      GH_PROMPT_DISABLED=1 GH_NO_UPDATE_NOTIFIER=1 "$executable" auth status --hostname github.com >/dev/null 2>&1 &
      pid=$!
      (
        sleep 15
        if kill -0 -- "-$pid" 2>/dev/null; then
          printf 'timed out\n'
          kill -KILL -- "-$pid" 2>/dev/null || true
        fi
      ) &
      watchdog=$!
      wait "$pid" 2>/dev/null || result=failed
      kill -KILL -- "-$watchdog" 2>/dev/null || true
      wait "$watchdog" 2>/dev/null || true
      printf '%s\n' "$result"
    )
    # Bash time has millisecond precision on both runners, without another executable.
    gh_warm_result=$(export LC_ALL=C; TIMEFORMAT='%3R'; { time warm_gh "${AHUB_CHECK_WARM_GH:-gh}"; } 2>&1)
    gh_warm_elapsed=${gh_warm_result##*$'\n'}
    gh_warm_class=${gh_warm_result%%$'\n'*}
    gh_warm_seconds=${gh_warm_elapsed%.*}
    gh_warm_fraction=${gh_warm_elapsed#*.}
    echo "check: gh warm-up $((10#$gh_warm_seconds * 1000 + 10#$gh_warm_fraction)) ms ($gh_warm_class)" >&2
  fi
  warm_git=${AHUB_CHECK_WARM_GIT:-/usr/bin/git}
  if [ -x "$warm_git" ]; then "$warm_git" --version >/dev/null 2>&1 || true; fi
fi
# The shard is this script's own business and is already in $shard and test_args: the test runner and everything it spawns must not inherit it. A test that runs a scratch check.sh
# (test/check-lock.test.ts copies process.env) would otherwise skip the shard-1-only steps it expects, and fail in any shard but 1 (a rebalance of the timings would turn the macOS gate red).
# A scratch check.sh spawned by a test must explicitly inherit serial mode once full selections fan out by default (#2434).
suites=$shards
unset AHUB_CHECK_SHARD
export AHUB_CHECK_SHARDS=1

tests=0
# #610: the temp root is the OS per-user temp dir, never an inherited TMPDIR that may sit inside an agent's home.
os_tmp=$(getconf DARWIN_USER_TEMP_DIR 2>/dev/null || echo /tmp)
check_tmp=$(mktemp -d "${os_tmp%/}/ahub-check.XXXXXX")
check_tmp=$(cd "$check_tmp" && pwd -P)
export BUN_OPTIONS="${BUN_OPTIONS:+$BUN_OPTIONS }--preload=$PWD/scripts/record-test-process.mjs"

# #2399: one slot per suite. With AHUB_CHECK_SHARDS=1 there is one suite and its directory is the run root itself, exactly as before; with 2..4 each
# suite gets its own directory under the root, so its TMPDIR, run root, process ledger, progress file, summary and output fifo are never another's:
# a leaked child, a fixture's port or a summary row of one suite cannot be read as the other's.
suite_dir=()
suite_progress=()
suite_summary=()
suite_tee=()
suite_bun=()
suite_watch=()
suite_status=()
suite_leaks=()
suite_started=()
preserve_tmp=1
starting_suite=0
pending_signal=0
interrupt_check() {
  # Defer an interrupt until the new shard's PIDs have been recorded for cleanup.
  if [ "$starting_suite" -eq 1 ]; then pending_signal=$1; else exit "$1"; fi
}
cleanup_check() {
  local status=$? slot
  trap - EXIT INT TERM
  if [ "$suites" -gt 1 ]; then
    for ((slot=1; slot<=suites; slot++)); do
      if [ -n "${suite_watch[slot]:-}" ]; then kill "${suite_watch[slot]}" 2>/dev/null || true; fi
      if [ -n "${suite_bun[slot]:-}" ]; then kill -TERM "${suite_bun[slot]}" 2>/dev/null || true; fi
    done
    for ((slot=1; slot<=suites; slot++)); do
      if [ -n "${suite_dir[slot]:-}" ] && [ -n "${suite_tee[slot]:-}" ]; then stop_suite "$slot"; fi
    done
  else
    for ((slot=1; slot<=${#suite_tee[@]}; slot++)); do
      if [ -n "${suite_tee[slot]:-}" ]; then kill "${suite_tee[slot]}" 2>/dev/null || true; fi
    done
    for ((slot=1; slot<=${#suite_bun[@]}; slot++)); do
      if [ -n "${suite_bun[slot]:-}" ]; then
        kill -TERM "${suite_bun[slot]}" 2>/dev/null || true
        wait "${suite_bun[slot]}" 2>/dev/null || true
      fi
    done
    for ((slot=1; slot<=${#suite_watch[@]}; slot++)); do
      if [ -n "${suite_watch[slot]:-}" ]; then kill "${suite_watch[slot]}" 2>/dev/null || true; fi
    done
  fi
  if [ "$preserve_tmp" -eq 0 ]; then rm -rf "$check_tmp"; fi
  release_heavy
  exit "$status"
}
trap cleanup_check EXIT
trap 'interrupt_check 130' INT
trap 'interrupt_check 143' TERM

# 20 s per test, not Bun's 5 s: in Bun 1.3.14 a test timeout that fires while Bun.spawnSync runs can start the next
# test inside spawnSync's own event loop, where a spawnSync then spins at full CPU for good (#115: the stacks of two
# local hangs under load; the macOS CI hang of 0.12.5 matches them). Bun 1.4.2 still starts the next test there (#121,
# checked directly; not rechecked on 1.4.4: a minimal repro did not trigger it on 1.4.2 either); the spin was not reproduced on demand on either version, so the timeout and the watchdog stay.
# A run that hangs anyway is sampled and stopped long before the CI job limit; a normal run takes about two minutes.
# Human CLI fixtures must not inherit the coding agent running this gate. Clear the
# runner's OS environment before Bun starts; identity tests set their own child markers.
# An `ahub claude` session also carries its hub's project, state dir and launch identity:
# a fixture's plugin would send that project at hello and be refused by the fixture hub.
# #610: and not the person's git config (a global ignore hid fixture files) or color settings (NO_COLOR and a dumb
# TERM broke the ANSI goldens); tests that need either set it themselves.
# #516: the watchdog stops a run on lost progress, not on elapsed time. Bun prints its results on stderr: they go through a fifo to
# scripts/progress-tee.sh, which passes every line on to this script's stderr unchanged and appends one byte to the progress file for each result
# line or file header, and hang-watch.sh polls that file's size. Stdout stays untouched. A fifo and a filter of its own, not a pipe or a
# process substitution: with a pipe `$!` would be the filter and `wait` its status, so the watchdog would stop the filter and leave bun
# running and a failing suite would read as passing; a process substitution cannot be waited on with a bound, and a leaked fixture child that
# keeps the output open must not hold the gate before the leak scan names it.
start_suite() { # <slot> <count> [test args...]: one runner with its own filter, watchdog and leak ledger
  local slot=$1 count=$2 dir fifo
  local runner=()
  shift 2
  if [ "$count" -eq 1 ]; then dir=$check_tmp
  else
    dir=$(mktemp -d "$check_tmp/suite.XXXXXX")
    dir=$(cd "$dir" && pwd -P)
  fi
  suite_dir[slot]=$dir
  suite_started[slot]=$SECONDS
  suite_progress[slot]="$dir/test-progress.txt"
  suite_summary[slot]="$dir/test-summary.txt"
  : > "$dir/owned-processes.jsonl"
  : > "${suite_progress[slot]}"
  : > "${suite_summary[slot]}"
  fifo="$dir/test-output.fifo"
  mkfifo "$fifo"
  scripts/progress-tee.sh "${suite_progress[slot]}" "${suite_summary[slot]}" < "$fifo" >&2 &
  suite_tee[slot]=$!
  runner=(env -u AGENTHUB_PEER_ID -u AGENTHUB_DELIVERY_ONLY -u AGENTHUB_CHANNEL -u CLAUDECODE -u CLAUDE_CODE_SESSION_ID -u CODEX_THREAD_ID
    -u AGENTHUB_PROJECT_DIR -u AGENTHUB_STATE_DIR -u AGENTHUB_INSTANCE_ID -u AGENTHUB_LAUNCH_ID -u NO_COLOR
    TMPDIR="$dir" AHUB_CHECK_RUN_ROOT="$dir" AHUB_CHECK_PROCESS_LEDGER="$dir/owned-processes.jsonl"
    GIT_CONFIG_GLOBAL=/dev/null TERM=xterm-256color bun test --timeout 20000)
  if [ "$count" -gt 1 ]; then
    node scripts/check-shard-runner.mjs "$dir" "$dir/owned-processes.jsonl" "${suite_summary[slot]}" "${runner[@]}" "$@" 2> "$fifo" &
    suite_bun[slot]=$!
  else
    "${runner[@]}" "$@" 2> "$fifo" &
    suite_bun[slot]=$!
  fi
  # A suite still printing test results is slow, not hung (hosted ubuntu runs of 14-17 minutes were cut at 1080 s while passing tests line
  # by line): the quiet bound (AHUB_CHECK_QUIET_S, 300 s without a result line or file header) is the hang detector and AHUB_CHECK_HANG_S the backstop.
  # A healthy serial full run now takes about 4100 s of test time. The 2700 s default is a per-suite backstop with the default fan-out (#2434).
  # A hung run is still stopped by the quiet bound within AHUB_CHECK_QUIET_S, long before this one; hosted CI sets its own value per shard.
  # #2399: each suite of a local fan-out gets the same two bounds, on its own progress file: a shard that stops printing is the hung one, whatever the others are doing.
  scripts/hang-watch.sh "${suite_bun[slot]}" "$hang_s" "${suite_progress[slot]}" "${AHUB_CHECK_QUIET_S:-300}" &
  suite_watch[slot]=$!
}
stop_suite() { # <slot>: let its runner finish, stop its watchdog and filter, then scan for the processes it leaked
  local slot=$1 status=0
  if [ -n "${suite_bun[slot]:-}" ]; then wait "${suite_bun[slot]}" || status=$?
  else kill "${suite_tee[slot]}" 2>/dev/null || true; fi
  suite_status[slot]=$status
  suite_bun[slot]=""
  if [ -n "${suite_watch[slot]:-}" ]; then
    kill "${suite_watch[slot]}" 2>/dev/null || true # its work is done: never let it watch a pid that may be reused
    wait "${suite_watch[slot]}" 2>/dev/null || true
    suite_watch[slot]=""
  fi
  # The filter ends when every writer has closed the fifo: wait a bounded time for the last lines, then let it go (a leaked child still holds it,
  # and the leak scan below reports that).
  for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 "${suite_tee[slot]}" 2>/dev/null || break; sleep 0.5; done
  kill "${suite_tee[slot]}" 2>/dev/null || true
  wait "${suite_tee[slot]}" 2>/dev/null || true
  suite_tee[slot]=""
  # The Bun preload records each current-run Bun process's PID, start time, and process
  # group at startup. The final scan uses those identities to include children that outlive
  # the daemon. Run this after test failures as well.
  suite_leaks[slot]=0
  node scripts/check-owned-processes.mjs "${suite_dir[slot]}" "${suite_dir[slot]}/owned-processes.jsonl" || suite_leaks[slot]=$?
}
report_suite() { # <slot>: one line that says which step ended it and what was running, whether or not a `(fail)` line exists (#1577 entry 3)
  local slot=$1 summary_file cause tag=""
  summary_file=${suite_summary[slot]}
  # A run cut by the watchdog or a signal exits 128+N; a runner or preload crash exits with no failing test at all.
  # Bun prints every failing test a second time in its `N tests failed:` recap after the last file, and that repeat is the same
  # line byte for byte (the recorded duration included), so this counts distinct rows. The recap carries no file header, so the
  # last `H` row is still the file that was running when the run ended.
  fails=$(grep '^F ' "$summary_file" 2>/dev/null | sort -u | wc -l | tr -d '[:space:]' || true)
  last_file=$(grep '^H ' "$summary_file" 2>/dev/null | tail -1 | cut -c3- || true)
  first_fail=$(grep '^F ' "$summary_file" 2>/dev/null | head -1 | cut -c3- | cut -c1-160 || true)
  if [ "${fails:-0}" -gt 0 ]; then cause="$fails failing test(s), first: ${first_fail}"
  elif [ "${suite_status[slot]}" -gt 128 ]; then cause="the test runner was stopped by signal $((${suite_status[slot]} - 128)) (the quiet or total watchdog, or a CI cancel) with no failing test line"
  else cause="the test runner exited with no failing test line (a crash, a preload or an argument error)"; fi
  if [ "$suites" -gt 1 ]; then tag=" [shard $slot/$suites]"; fi
  failed_line "step 'bun test' (exit ${suite_status[slot]})$tag: $cause; last test file started: ${last_file:-none}"
}

# #613: and no ORCA_* variable (src/hub/orca-env.ts names the launcher's four; the whole prefix goes): a run from an Orca pane would otherwise open real tabs and agents there.
while IFS= read -r orca_var; do unset "$orca_var"; done < <(compgen -e | grep '^ORCA_' || true)
for ((slot=1; slot<=suites; slot++)); do
  if [ "$suites" -eq 1 ]; then start_suite "$slot" 1 ${test_args[@]+"${test_args[@]}"}
  else
    starting_suite=1
    start_suite "$slot" "$suites" "--shard=$slot/$suites" "--timings=scripts/test-timings.json"
    starting_suite=0
    if [ "$pending_signal" -ne 0 ]; then exit "$pending_signal"; fi
  fi
done
for ((slot=1; slot<=suites; slot++)); do stop_suite "$slot"; done

leaks=0
for ((slot=1; slot<=suites; slot++)); do
  status=${suite_status[slot]}
  files=$(grep -c '^H ' "${suite_summary[slot]}" 2>/dev/null || true)
  failed=$(grep '^F ' "${suite_summary[slot]}" 2>/dev/null | sort -u | wc -l | tr -d '[:space:]' || true)
  reported=1
  if grep -q '^M$' "${suite_summary[slot]}" 2>/dev/null || ! grep -q '^R ' "${suite_summary[slot]}" 2>/dev/null; then reported=0; fi
  if [ "$suites" -gt 1 ]; then
    echo "check: shard $slot/$suites: ${files:-0} test files, ${failed:-0} failing, $((SECONDS - suite_started[slot]))s, completion report $([ "$reported" -eq 1 ] && echo printed || echo missing)" >&2
  fi
  if [ "$status" -ne 0 ]; then report_suite "$slot"
  elif [ "$suites" -gt 1 ] && [ "$reported" -eq 0 ]; then
    # #2399 AC2: a shard that exits clean without the runner's own completion line cannot be counted as a pass, or the aggregate verdict would
    # borrow a green from a worker that died after its last result line.
    failed_line "step 'bun test' (exit 0) [shard $slot/$suites]: no completion report (no 'Ran N tests across M files' line), so this shard's slice is unaccounted"
    status=1
  fi
  if [ "$status" -ne 0 ] && [ "$tests" -eq 0 ]; then tests=$status; fi
  if [ "${suite_leaks[slot]}" -ne 0 ]; then
    if [ "$suites" -gt 1 ]; then failed_line "step 'leaked process scan' (exit ${suite_leaks[slot]}) [shard $slot/$suites]"
    else failed_line "step 'leaked process scan' (exit ${suite_leaks[slot]})"; fi
    leaks=${suite_leaks[slot]}
  fi
done
if [ "$tests" -ne 0 ] || [ "$leaks" -ne 0 ]; then
  echo "check: preserved test fixtures at $check_tmp" >&2
  if [ "$leaks" -ne 0 ]; then exit 1; fi
  exit "$tests"
fi
preserve_tmp=0
if [ -n "$shard" ]; then echo "check: OK (shard $shard)"
elif [ "$suites" -gt 1 ]; then
  if [ "$changed" -eq 1 ]; then echo "check: OK (changed, $suites shards)"; else echo "check: OK ($suites shards)"; fi
elif [ "$changed" -eq 1 ] && [ ${#test_args[@]} -gt 0 ]; then echo "check: OK (changed)"; else echo "check: OK"; fi
