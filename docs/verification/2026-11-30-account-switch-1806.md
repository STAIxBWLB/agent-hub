# Claude and Codex account-switch probe

Refs #1806 AC1. Measured 2026-11-30 using Claude Code 2.1.332 and the
fnm-managed npm installation of Codex CLI 0.172.0. The Codex binary's
installation bin directory was placed first in the cleared probe environment,
and `codex --version` confirmed 0.172.0. The Homebrew installation was excluded.
All CLI probes used fresh temporary `HOME`, `CODEX_HOME`, `CLAUDE_CONFIG_DIR`
and `AGENTHUB_HOME` with a scratch working directory. No real provider
account or credential was used. No existing session, app-server or hub was used.

## Model-free results

| AC1 | Evidence collected | Native result |
| --- | --- | --- |
| (a) Claude in-session login change | `claude --version`, `claude --help` and `claude auth --help` ran successfully. The hub's `statusline-tee.ts` consumes Claude's `rate_limits` from stdin and records a measurement when the `rate_limits` object is present. A new timestamp describes the render, and the quota fields carry no proof of an account switch. | Unverified. Which quota windows render before the first response after switching, and whether the channel stays attached, need the live observation below. |
| (b) Codex login change in one home | `codex app-server generate-ts --out "$scratch/protocol"` generated the installed wire types. `ServerNotification.ts` declares `account/updated` and `account/rateLimits/updated`. `AccountUpdatedNotification` carries nullable `authMode` and `planType`. `ClientRequest.ts` declares `account/rateLimits/read`. The hub's adapter sends that read on its current connection. | Unverified. A supported notification does not establish that a running process reloads login changes made by a separate CLI or emits the notification. |
| (c) Codex thread resume from another home | `codex resume --help` accepts a session ID. The generated `ThreadResumeParams` describes disk lookup by ID and describes protocol alternatives using an explicit rollout path or history. Those are different requests from an ordinary resume by ID. | Unverified. The schema does not establish visibility of a thread from another home or under another account. |

In the 0.172.0 native source, the app-server's own successful ChatGPT login
reloads its authentication manager and emits `account/updated`. The rate-limit
read asks that manager for authentication. The source also has a separate
login notification path that neither identifies a particular account nor
attests to a switch made by an external CLI. Those paths do not establish
what happens when a different process changes the scratch home's login. See
[the tagged account processor](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/app-server/src/request_processors/account_processor.rs).

The command `bun test test/codex-budget-reset.test.ts` passed both tests under
the same isolation. Its fake app-server demonstrated a quota read through the
existing hub proxy and stopping its poll on detach. It simulated a reset. It did
not simulate or observe a native account switch, an `account/updated` event or
cross-home thread discovery.

Keep the proposed fail-closed behavior until the corresponding live case is
verified. For Claude, quota stays unknown after a switch until safe session
evidence exists. For Codex, an `account/updated` event can trigger a quota read
without attesting to a different account. A different home needs an explicit
restart and a checkpoint or new-thread path when continuation is unverified.
No model-free result contradicted these decisions.

The first scratch rehearsal in a fresh worktree without its frozen
dependencies reached `up` and exited 1 with
`ahub: memory runtime dependency identity/version mismatch`. After
`bun install --frozen-lockfile` in that worktree, the no-agent rehearsal ran
`init --yes --no-jcode-home --no-memory`, `up --no-agents --no-console`,
`status --json` and `kill` successfully. The filter returned the hub version
and null Claude attachment fields.

The documented Claude block was rehearsed in a pseudoterminal using a fake
`claude`. The fake received the scratch `HOME` and `CLAUDE_CONFIG_DIR`.
Normal exit, a short rehearsal timeout (exit 124), nonzero exit and a failed
status sample followed by a successful one all left the shell and the
observations available. In each case the observer and scratch hub stopped,
and explicit cleanup removed only the marked scratch folder. A failed fake
Codex command also left the shell and the Claude observations in place.
These checks cover the scripts, the hub launcher and environment forwarding.
Claude's use of the Keychain rests on the official documentation below.

## Person-run observations (not run)

Run these only with disposable A and B accounts from a terminal you control.
Keep login details, device codes, raw provider replies and thread IDs out of
the receipt. Where quotas differ, record only the selected percentages and
reset timestamps needed to tell A and B apart. Equal values are inconclusive.

### Credential isolation

Anthropic documents that on macOS a custom `CLAUDE_CONFIG_DIR` keys the login
Keychain entry to that directory. Its file fallback also lives in that
directory. The Claude probe requires a new directory and the expected version.
This is documented isolation. No Keychain item was inspected.
[Claude Code authentication](https://code.claude.com/docs/en/authentication#credential-management)

Codex documents `cli_auth_credentials_store = "file"` as storing CLI auth in
`CODEX_HOME/auth.json`. The tagged 0.172.0 file backend removes only that
home's auth file. Managed workstation requirements can force a different
store. Run the live Codex blocks only where there is no such override and no
managed enterprise or config-server login route. If uncertain, stop and leave
the result unverified, or use a disposable OS user or VM without existing
credentials. The blocks pin file mode in the scratch config and supply it on
each Codex command. They switch by logging into the scratch home, without
running the separate logout operation.
[Codex configuration reference](https://developers.openai.com/codex/config-reference)
[Tagged credential storage](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/login/src/auth/storage.rs)
[Tagged CLI login and logout](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/cli/src/login.rs)

### Start the probe shell

The blocks use Bash. After the coordinator's single repository `cd`, run
`bash` and paste the following. Activate the fnm environment before starting
Bash if needed. Success is the isolated binary paths and exact versions,
Claude `2.1.332 (Claude Code)` and Codex `codex-cli 0.172.0`. The block stops
before any probe on an absent prerequisite or a version mismatch. The paths
printed at the terminal are for the person and stay out of the receipt.
Each probe runs in its own subshell. A failed block keeps the interactive
shell and scratch results available. Run each block separately, reviewing its
exit report before starting another. The checkout must have its frozen Bun
dependencies installed.

```bash
set +e
repo="$(pwd -P)"
probe_parent="$(cd "${TMPDIR:-/tmp}" && pwd -P)"
probe=
if [ -n "$probe_parent" ]; then
  probe="$(mktemp -d "$probe_parent/ahub-1806.XXXXXX")"
fi
clean() {
  local codex_home="$1"
  shift
  env -i PATH="$PATH" TERM="${TERM:-xterm}" HOME="$probe/home" \
    CODEX_HOME="$codex_home" CLAUDE_CONFIG_DIR="$probe/claude" \
    AGENTHUB_HOME="$probe/hub" "$@"
}
probe_ready() {
  test -n "$probe" && test -f "$probe/.ahub-1806-ready" ||
    { printf 'Scratch setup or version check did not pass. Stop.\n' >&2; return 1; }
}
(
  set -euo pipefail
  test -n "$probe"
  touch "$probe/.ahub-1806-owned"
  test -f "$repo/src/cli/main.js" && test -f "$repo/plugins/agent-hub/server.js" || exit 1
  for bin in bun git jq python3 timeout; do
    command -v "$bin" >/dev/null || { printf 'Missing %s; stop.\n' "$bin"; exit 1; }
  done
  mkdir -p "$probe"/{project,home,claude,hub,codex-a,codex-b}
  timeout -k 5s 20s git -C "$probe/project" init -q
  for scratch_codex in "$probe/codex-a" "$probe/codex-b"; do
    printf 'cli_auth_credentials_store = "file"\n' > "$scratch_codex/config.toml"
  done
  cd "$probe/project"
  clean "$probe/codex-a" timeout -k 5s 20s bash -c '
    set -eu
    command -v codex
    command -v claude
    codex_version="$(codex --version)"
    claude_version="$(claude --version)"
    printf "%s\n%s\n" "$codex_version" "$claude_version"
    test "$codex_version" = "codex-cli 0.172.0"
    test "$claude_version" = "2.1.332 (Claude Code)"
  '
  touch "$probe/.ahub-1806-ready"
)
printf 'Scratch setup exit %s. Run a probe only after exit 0.\n' "$?"
```

### Claude statusline and channel

Success is a distinguishable pre-response quota observation and a recorded
channel state at each stage. Stop if startup, login, or channel attachment
fails, or if the two accounts cannot be distinguished. The bounded observer
captures selected fields only. The trap stops it and the newly started scratch
hub even if the launcher fails. The scratch project and empty hub registry from
the setup block are required.

```bash
(
  set -euo pipefail
  probe_ready
  cd "$probe/project"
  test ! -e "$probe/.ahub-1806-hub-running"
  observer=
  finish() {
    local result=$?
    trap - EXIT
    if [ -n "$observer" ]; then
      kill "$observer" 2>/dev/null || true
      wait "$observer" 2>/dev/null || true
    fi
    if [ -f "$probe/.ahub-1806-hub-running" ]; then
      clean "$probe/codex-a" timeout -k 5s 30s bun "$repo/src/cli/main.js" kill ||
        { printf 'Scratch hub stop failed. Keep the marker and check this scratch project with status.\n' >&2; exit 1; }
      unlink "$probe/.ahub-1806-hub-running"
    fi
    exit "$result"
  }
  trap finish EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  clean "$probe/codex-a" timeout -k 5s 30s bun "$repo/src/cli/main.js" init --yes --no-jcode-home --no-memory
  touch "$probe/.ahub-1806-hub-running"
  clean "$probe/codex-a" timeout -k 5s 30s bun "$repo/src/cli/main.js" up --no-agents --no-console
  jq -n --arg bundle "$repo/plugins/agent-hub/server.js" \
    '{mcpServers:{"agent-hub":{command:"bun",args:[$bundle]}}}' > "$probe/claude-mcp.json"

  duration=900
  deadline=$((SECONDS + duration))
  (
    trap 'exit 0' TERM
    sample_error() {
      jq -cn --argjson at "$sampled_at" --arg reason "$1" \
        '{kind:"sample_error",sampledAt:$at,reason:$reason}'
    }
    while (( SECONDS < deadline )); do
      sampled_at="$(date +%s)"
      if raw="$(clean "$probe/codex-a" timeout -k 1s 5s bun "$repo/src/cli/main.js" status --json 2>/dev/null)"; then
        if filtered="$(printf '%s\n' "$raw" | jq -ces --argjson at "$sampled_at" '
          if length == 1 and (.[0].peers|type) == "object" and (.[0].hubCheck.version|type) == "string"
          then .[0] | {kind:"status",sampledAt:$at,claude:(.peers.claude | {state,attachMode,attachEvidence}),hubCheck:(.hubCheck|{version})}
          else error("unexpected status shape") end' 2>/dev/null)"; then
          printf '%s\n' "$filtered"
        else
          sample_error 'unexpected status shape'
        fi
      else
        sample_error 'status call failed or timed out'
      fi
      if [ -f "$probe/project/.agenthub/state/claude-usage.json" ]; then
        jq -c --argjson at "$sampled_at" '{kind:"quota",sampledAt:$at,measuredAt:.at,
          five_hour:(.rate_limits.five_hour | {used_percentage,resets_at}),
          seven_day:(.rate_limits.seven_day | {used_percentage,resets_at})}' \
          "$probe/project/.agenthub/state/claude-usage.json" 2>/dev/null ||
          sample_error 'quota sample unreadable'
      fi
      sleep 2
    done
  ) > "$probe/claude-observations.jsonl" &
  observer=$!
  set -m
  result=0
  clean "$probe/codex-a" timeout -k 5s "${duration}s" bun "$repo/src/cli/main.js" claude --mcp-config "$probe/claude-mcp.json" || result=$?
  case "$result" in
    0) printf 'Claude exited normally. Keeping observations.\n' ;;
    124) printf 'Claude hit the 15-minute limit. Keeping observations.\n' ;;
    *) printf 'Claude exited with status %s. Keeping observations.\n' "$result" ;;
  esac
  exit "$result"
)
printf 'Claude probe exit %s. Inspect the observations before another block.\n' "$?"
```

In the scratch TUI, authenticate A and send one neutral prompt. Confirm channel
attachment. Run `/login` in the same TUI and select B. Wait for a statusline
render before sending another prompt. Compare samples before login, after login
but before a response, and after the first response. To prove uninterrupted
attachment rather than sampling an attached peer after a reconnect, check only
scratch attach/detach evidence for that interval. No live login or channel
continuity check was run for this receipt. A failed or missing sample is a gap
in evidence and does not establish uninterrupted attachment. The 15-minute
observer keeps sampling after a recorded status failure or unexpected shape.

### Codex login change with the same app-server

Success is a distinct post-switch quota from the same app-server, with the
presence or absence of `account/updated` recorded separately. Stop on an
initialization, login or quota read failure. The script labels each
notification by when it was received relative to the switch starting.
A notification alone is not proof that the quota reflects B.

```bash
(
set -euo pipefail
probe_ready
cat > "$probe/switch.py" <<'PYCODE'
import json
import queue
import select
import signal
import subprocess
import sys
import threading
import time

codex = ["codex", "-c", 'cli_auth_credentials_store="file"']
frames = queue.Queue()
switch_started = threading.Event()

def stop(signum, _frame):
    raise SystemExit(128 + signum)

signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGINT, stop)
app = subprocess.Popen(
    codex + ["app-server", "--listen", "stdio://"],
    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    text=True, bufsize=1,
)

def read_frames():
    try:
        for line in app.stdout:
            try:
                frame = json.loads(line)
            except ValueError:
                continue
            if isinstance(frame, dict):
                frames.put((switch_started.is_set(), frame))
    finally:
        frames.put((False, None))

def take_frame(timeout):
    try:
        after, frame = frames.get(timeout=timeout)
    except queue.Empty:
        return None
    if frame is None:
        raise SystemExit("app-server closed its output")
    if frame.get("method") == "account/updated":
        phase = "after switch began" if after else "before switch"
        print(f"observed account/updated: {phase}", flush=True)
    return frame

def send(message):
    app.stdin.write(json.dumps(message) + "\n")
    app.stdin.flush()

def wait_for_reply(request_id):
    deadline = time.monotonic() + 30
    while (remaining := deadline - time.monotonic()) > 0:
        frame = take_frame(remaining)
        if frame is None:
            break
        if frame.get("id") == request_id:
            if "error" in frame:
                raise SystemExit("app-server request failed")
            return frame.get("result") or {}
    raise SystemExit("app-server request timed out")

def limits(request_id):
    send({"id": request_id, "method": "account/rateLimits/read"})
    data = wait_for_reply(request_id).get("rateLimits") or {}
    print({key: {field: (data.get(key) or {}).get(field)
                 for field in ("usedPercent", "resetsAt")}
           for key in ("primary", "secondary")}, flush=True)

threading.Thread(target=read_frames, daemon=True).start()
try:
    send({"id": 1, "method": "initialize",
          "params": {"clientInfo": {"name": "quota-probe", "version": "0.1.0"}}})
    wait_for_reply(1)
    send({"method": "initialized"})
    limits(2)
    print("Press Enter to switch only the scratch account to B: ", end="", flush=True)
    if not select.select([sys.stdin], [], [], 120)[0] or not sys.stdin.readline():
        raise SystemExit("no confirmation from the terminal")
    switch_started.set()
    subprocess.run(codex + ["login", "--device-auth"], check=True, timeout=180)
    limits(3)
    deadline = time.monotonic() + 5
    while (remaining := deadline - time.monotonic()) > 0:
        if take_frame(remaining) is None:
            break
finally:
    if app.poll() is None:
        app.terminate()
        try:
            app.wait(timeout=10)
        except subprocess.TimeoutExpired:
            app.kill()
            app.wait(timeout=5)
PYCODE
(cd "$probe/project" && clean "$probe/codex-a" timeout --foreground -k 5s 190s codex -c 'cli_auth_credentials_store="file"' login --device-auth)
(cd "$probe/project" && clean "$probe/codex-a" timeout --foreground -k 15s 405s python3 "$probe/switch.py")
)
printf 'Codex switch probe exit %s. Stop this case on a nonzero exit.\n' "$?"
```

Choose A on the first device login and B when the script prompts. After the
switch, a quota matching A suggests the running process kept A for that read.
A missing notification establishes only that none arrived during the sample.
A failed read leaves the switch result unknown. The complete script was
rehearsed through a pseudoterminal with a fake Codex. Passing cases covered
a pre-switch notification plus two after the switch started, no post-switch
notification, a failed RPC and a timed-out RPC. Each case reaped its fake
app-server. The rehearsal checks the harness only.

### Codex resume by thread ID in a different home

Success requires the second TUI to continue the same thread under scratch
home B. If creating the thread or capturing exactly one ID fails, stop before
opening the second TUI. If resume is refused or opens a fresh thread, record
that result without exporting credentials, raw output or the fixture ID.

```bash
(
set -euo pipefail
probe_ready
(cd "$probe/project" && clean "$probe/codex-a" timeout --foreground -k 5s 190s codex -c 'cli_auth_credentials_store="file"' login --device-auth)
(cd "$probe/project" && clean "$probe/codex-b" timeout --foreground -k 5s 190s codex -c 'cli_auth_credentials_store="file"' login --device-auth)
(
  set -o pipefail
  cd "$probe/project" || exit 1
  clean "$probe/codex-a" timeout -k 5s 90s codex -c 'cli_auth_credentials_store="file"' exec --json 'Reply with the single word fixture.' |
    jq -r 'select(.type == "thread.started") | .thread_id // empty' > "$probe/thread-id"
)
test "$(wc -l < "$probe/thread-id" | tr -d ' ')" = 1
thread="$(cat "$probe/thread-id")"
test -n "$thread"
(cd "$probe/project" && clean "$probe/codex-b" timeout --foreground -k 5s 90s codex -c 'cli_auth_credentials_store="file"' resume "$thread")
)
printf 'Codex resume probe exit %s. Stop this case on a nonzero exit.\n' "$?"
```

### Read the observations and remove the scratch directory

Run the summary before cleanup. It prints the last sampled time, the failure
count and the selected records only.

```bash
(
  set -euo pipefail
  test -n "$probe"
  jq -s '{lastSampleAt:(map(.sampledAt)|max), failureCount:(map(select(.kind=="sample_error"))|length),
    observations:map({kind,sampledAt,reason,claude,hubCheck,measuredAt,five_hour,seven_day})}' \
    "$probe/claude-observations.jsonl"
)
printf 'Observation summary exit %s.\n' "$?"
```

Closing the shell leaves the folder and observations. To recover it in a new
Bash shell, list the marked scratch directories and paste one printed directory
at the prompt. Use the same temporary parent as the setup.

```bash
probe_parent="$(cd "${TMPDIR:-/tmp}" && pwd -P)"
(find "$probe_parent" -mindepth 2 -maxdepth 2 -type f -name .ahub-1806-owned -exec dirname {} \;)
IFS= read -r -p 'Paste the scratch directory from the list: ' probe
```

Use the final command after all probe processes have stopped and after reading
the summary. Success is an absent scratch directory. If the hub marker remains,
keep the directory and inspect the scratch hub's status, process ownership and
logs before retrying its stop. Never remove the marker to bypass that check.
Cleanup removes the marked scratch directory and its local Codex files. It
leaves the checkout, existing agent homes, macOS Keychain entries and remote
sign-ins alone.

```bash
(
  set -euo pipefail
  python3 -c 'import os, pathlib, shutil, sys
p = pathlib.Path(sys.argv[1])
parent = pathlib.Path(sys.argv[2])
marker = p / ".ahub-1806-owned"
if (p.is_symlink() or p.parent != parent or not p.name.startswith("ahub-1806.")
    or not p.is_dir() or p.stat().st_uid != os.getuid() or marker.is_symlink() or not marker.is_file()):
    raise SystemExit("refuse to remove an unmarked scratch directory")
hub_marker = p / ".ahub-1806-hub-running"
if hub_marker.exists() or hub_marker.is_symlink():
    raise SystemExit("scratch hub stop is unconfirmed; keep the directory")
shutil.rmtree(p)' "$probe" "$probe_parent"
  test ! -e "$probe"
)
printf 'Scratch cleanup exit %s.\n' "$?"
```
