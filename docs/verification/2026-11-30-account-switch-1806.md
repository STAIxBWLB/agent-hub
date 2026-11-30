# Claude and Codex account-switch probe

Refs #1806 AC1. Measured 2026-11-30 from the executables selected on PATH:
Claude Code 2.1.332 and Codex CLI 0.146.0. The Codex result applies to 0.146.0.
The issue's reference to 0.172.0 is a different version. All executed probes
used fresh temporary `HOME`, `CODEX_HOME`, `CLAUDE_CONFIG_DIR` and
`AGENTHUB_HOME`, with a cleared environment and a scratch working directory.
No real account, credentials, reset, existing app-server or running hub was
used.

## Model-free results

| AC1 | Evidence collected | Native result |
| --- | --- | --- |
| (a) Claude in-session login change | `claude --version`, `claude --help` and `claude auth --help` ran successfully. The hub's `statusline-tee.ts` consumes Claude's `rate_limits` from stdin and records a measurement when the `rate_limits` object is present. A new timestamp describes the render, and the quota fields carry no proof of an account switch. | Unverified. Which quota windows render before the first response after switching, and whether the channel stays attached, need the live observation below. |
| (b) Codex login change in one home | `codex app-server generate-ts --out "$scratch/protocol"` generated the installed wire types. `ServerNotification.ts` declares `account/updated` and `account/rateLimits/updated`. `AccountUpdatedNotification` carries nullable `authMode` and `planType`. `ClientRequest.ts` declares `account/rateLimits/read`. The hub's adapter sends that read on its current connection. | Unverified. A supported notification does not establish that a running process reloads login changes made by a separate CLI or emits the notification. |
| (c) Codex thread resume from another home | `codex resume --help` accepts a session ID. The generated `ThreadResumeParams` describes disk lookup by ID and describes protocol alternatives using an explicit rollout path or history. Those are different requests from an ordinary resume by ID. | Unverified. The schema does not establish visibility of a thread from another home or under another account. |

In the 0.146.0 native source, the app-server's own successful ChatGPT login
reloads its authentication manager and emits `account/updated`. The rate-limit
read asks the same manager for authentication. Those paths do not establish
what happens when a different process changes the scratch home's login. See
[the tagged account processor](https://github.com/openai/codex/blob/rust-v0.146.0/codex-rs/app-server/src/request_processors/account_processor.rs).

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

## Person-run observations (not run)

Use disposable accounts and homes and run only from a terminal the person
controls. These steps make live provider requests. Keep raw provider responses,
device codes, logins and thread IDs out of the receipt. Report quota percentages
and reset timestamps only if they are needed to distinguish the two fixture
accounts, and label those accounts A and B.

In Bash, run this from the repository root. Keep the same shell for the
remaining blocks. The environment function takes only the test home and
explicit command arguments.

```bash
repo="$(git rev-parse --show-toplevel)"
probe="$(mktemp -d)"
probe="$(cd "$probe" && pwd -P)"
mkdir -p "$probe"/{project,home,claude,hub,codex-a,codex-b}
git -C "$probe/project" init -q
clean() {
  local codex_home="$1"
  shift
  env -i PATH="$PATH" TERM="${TERM:-xterm}" HOME="$probe/home" \
    CODEX_HOME="$codex_home" CLAUDE_CONFIG_DIR="$probe/claude" \
    AGENTHUB_HOME="$probe/hub" "$@"
}
```

### Claude statusline and channel

Create a scratch hub and pass only its local MCP server to the scratch Claude
session. The local configuration includes the tee through the ordinary
`ahub claude` launcher.

```bash
(cd "$probe/project" && clean "$probe/codex-a" bun "$repo/src/cli/main.js" init --yes --no-jcode-home --no-memory)
(cd "$probe/project" && clean "$probe/codex-a" bun "$repo/src/cli/main.js" up --no-agents --no-console)
jq -n --arg bundle "$repo/plugins/agent-hub/server.js" \
  '{mcpServers:{"agent-hub":{command:"bun",args:[$bundle]}}}' > "$probe/claude-mcp.json"
(
  sleep 3
  cd "$probe/project" || exit
  for ((sample = 0; sample < 150; sample++)); do
    clean "$probe/codex-a" bun "$repo/src/cli/main.js" status --json |
      jq -c '{claude:(.peers.claude | {state,attachMode,attachEvidence})}'
    jq -c '{at,five_hour:(.rate_limits.five_hour | {used_percentage,resets_at}),
      seven_day:(.rate_limits.seven_day | {used_percentage,resets_at})}' \
      "$probe/project/.agenthub/state/claude-usage.json" 2>/dev/null
    sleep 2
  done
) > "$probe/claude-observations.jsonl" &
observer=$!
(cd "$probe/project" && clean "$probe/codex-a" bun "$repo/src/cli/main.js" claude --mcp-config "$probe/claude-mcp.json")
kill "$observer" 2>/dev/null || true
wait "$observer" 2>/dev/null
(cd "$probe/project" && clean "$probe/codex-a" bun "$repo/src/cli/main.js" kill)
```

In the scratch Claude TUI, authenticate A and send one neutral prompt to establish
a statusline baseline. Confirm channel attachment. Run `/login` and select B
in the same TUI, then wait for a statusline render before sending another
prompt. Compare fixture samples before the switch, after login but before a
response, and after the first response. Note whether the channel remained
attached at the sampled times. To distinguish uninterrupted attachment from
a reconnect between samples, also check the scratch hub's attach/detach events
during the interval without copying other log text. Missing renders or equal
quota readings are inconclusive.

### Codex login change with the same app-server

Authenticate A in the scratch Codex home before starting the probe. The Python
process starts one app-server via stdio and asks the person to switch the same
scratch home while that server stays alive. It identifies the notification by
method and prints only selected quota windows. It never calls `account/read`.

```bash
(cd "$probe/project" && clean "$probe/codex-a" codex login --device-auth)
(
cd "$probe/project" || exit
clean "$probe/codex-a" python3 - <<'PY'
import json
import queue
import subprocess
import threading
import time

app = subprocess.Popen(
    ["codex", "app-server", "--listen", "stdio://"],
    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    text=True, bufsize=1,
)
frames = queue.Queue()

def read_frames():
    for line in app.stdout:
        try:
            frames.put(json.loads(line))
        except ValueError:
            continue

def send(message):
    app.stdin.write(json.dumps(message) + "\n")
    app.stdin.flush()

def wait_for_reply(request_id):
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        frame = frames.get(timeout=max(0.01, deadline - time.monotonic()))
        if frame.get("method") == "account/updated":
            print("observed account/updated")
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
           for key in ("primary", "secondary")})

threading.Thread(target=read_frames, daemon=True).start()
try:
    send({"id": 1, "method": "initialize",
          "params": {"clientInfo": {"name": "quota-probe", "version": "0.1.0"}}})
    wait_for_reply(1)
    send({"method": "initialized"})
    limits(2)
    input("Press Enter to switch only the scratch account to B: ")
    subprocess.run(["codex", "logout"], check=True)
    subprocess.run(["codex", "login", "--device-auth"], check=True)
    limits(3)
    time.sleep(5)
    while not frames.empty():
        if frames.get_nowait().get("method") == "account/updated":
            print("observed account/updated")
finally:
    app.terminate()
    app.wait(timeout=10)
PY
)
```

Record whether the same process returned B's limits without restarting and
whether `account/updated` arrived. Compare the numbers with a fresh process
using the same scratch home if the result is ambiguous. No notification within
this sample establishes only that none was observed in that interval.

### Codex resume by thread ID in a different home

The prior step changes home A's login to B. For this test, sign home A back in as
A, and authenticate scratch home B separately. The probe pipes events through
`jq` and writes only the first session's thread ID to a scratch file.

```bash
(cd "$probe/project" && clean "$probe/codex-a" codex logout)
(cd "$probe/project" && clean "$probe/codex-a" codex login --device-auth)
(cd "$probe/project" && clean "$probe/codex-b" codex login --device-auth)
(
  set -o pipefail
  cd "$probe/project" || exit
  clean "$probe/codex-a" codex exec --json 'Reply with the single word fixture.' |
    jq -r 'select(.type == "thread.started") | .thread_id' > "$probe/thread-id"
)
thread="$(cat "$probe/thread-id")"
if [ -n "$thread" ]; then
  (cd "$probe/project" && clean "$probe/codex-b" codex resume "$thread")
fi
```

Before attempting the cross-home resume, confirm the original command finished
successfully and wrote exactly one ID. Record whether the second TUI resumed the
same thread or reported it missing or refused. An unrelated fresh thread is a
failed continuation. Preserve the scratch homes until the person has compared
the results, then remove the scratch directory without copying its contents.
