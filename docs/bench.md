# Benchmarks

`ahub bench` runs a fixed set of tasks against the agents attached to a hub and compares configurations (#251). A run
records each attempt's outcome and the #247 measures of the task (tokens, time, review rounds, rework), never the
suite's text, the verify command's output or the agents' words. CooperBench (`docs/cooperbench.md`) stays the
rigorous native study of this repository; `ahub bench` is for any project.

## A bench project

Each attempt resets the work tree, so a run refuses every project but one kept for benchmarks: a git repository whose
`.agenthub/config.json` has

```json
{ "bench": { "enabled": true } }
```

and that passes these checks before anything changes:

- the project is the root of its repository (a reset acts on the whole repository);
- nothing under `.agenthub/` is tracked, in the tree or in any ref the suite names (a checkout would replace the hub's own
  files): `git rm -r --cached .agenthub`, ignore it, commit;
- every ref the suite names is a commit (it is pinned to that commit for the whole run, so a branch an agent moves
  later changes nothing);
- the tree is clean (`.agenthub/` aside).

The reset also deletes ignored files (`git clean -x`): keep the suite file, hidden verify scripts and anything else the
run needs outside the tree, and let `setup` recreate what an attempt needs (dependencies, local settings).

Between attempts the runner checks out the task's pinned commit (`git checkout --force --detach <commit>`), runs
`git clean -ffdx -e /.agenthub` and confirms the tree is clean; a step that fails says why. A run that finishes returns
to the branch (or commit) it started on; a run that stops leaves the tree as its last attempt left it. Either way the
runner says so if a branch or tag the suite names moved or was deleted during the run (a ref given as a hash, relative
to another such as `main~1`, or by a name that is both a branch and a tag is not tracked).

## Suite file

JSON, kept outside the bench project's tree (a relative path is read from the directory you run `ahub` in). Unknown
fields, a missing `verify` and duplicate ids are refused with the task and the field named.

```json
{
  "name": "parser-fixes",
  "tasks": [
    { "id": "csv-quote", "title": "Fix quoted commas in src/csv.ts", "detail": "parse('\"a,b\",c') must give two fields",
      "class": "implement", "owner": "codex", "ref": "3f2c1aa", "setup": "bun install --frozen-lockfile",
      "verify": "bun test test/csv.test.ts", "timeout_s": 1800 }
  ]
}
```

| Field | Meaning |
| --- | --- |
| `name` | the suite's label, kept in the records |
| `id` | the task's label, kept in the records |
| `title`, `detail` | what the hub proposes (never recorded) |
| `class` | the task class; `implement` when absent, since a hub without a model cannot triage |
| `owner` | the peer to propose it to; absent lets routing choose |
| `ref` | the commit the attempt starts from |
| `setup` | a shell command before the task is proposed (bounded, 5 min) |
| `verify` | a shell command run in the tree the agents left; exit 0 is a pass (bounded, 10 min) |
| `timeout_s` | 10 to 86400 seconds from the start of the attempt to approval |

`setup` and `verify` run in their own process group: at the bound, on Ctrl-C and when the command exits, everything in
that group is stopped, so nothing keeps writing into the next attempt's tree (a process that leaves the group, as a
daemon does, is not followed).

`name`, `id` and the arm label are stored; keep them free of anything private.

## Running

Start the peers of the configuration under test (`ahub claude`, `ahub codex`, `ahub pi`, their models, permission
modes and `routing.toml`), then:

```bash
ahub bench run ../suites/suite.json --arm baseline --repeat 5
ahub bench run ../suites/suite.json --arm ripwire-on --repeat 5 --tasks b,a,c   # --tasks also sets the order
```

Only a person or the configured conductor can run a suite (#933: the hub admits and audits the conductor's run; other agent shells are refused). Each attempt resets the tree to `ref`, runs `setup`, proposes
the task as the console does, waits until it is approved or `timeout_s` passes, then runs `verify`. Outcomes:

- `pass`: approved and `verify` exited 0;
- `fail`: approved and `verify` exited non-zero or ran out of time (`verify timeout`);
- `timeout`: not approved in time. The run stops there, because an agent may still be working in the tree the next
  attempt would reset; settle the open task on the board before the next run;
- `error`: the reset, `setup` or the proposal failed, the hub stopped, or a person interrupted the run (the reason is
  one of a closed list).

Ctrl-C stops the run at its next check, also inside `setup` or `verify`: the attempt in progress is recorded as
`error` (`interrupted`), a task still open on the board is named, and the run reads `stopped`. An interrupt after
`verify` has finished keeps that attempt's outcome and drops its measures. A run whose runner died without its end
record reads `interrupted`.

## Store

`~/.agenthub/bench/<run id>.jsonl` (directory 0700, files 0600), one file per run, shared by every bench project on the
machine. Schema `agent-hub.bench/v1`:

- `run` header: suite name and SHA-256 of the suite file, arm, fingerprint (the peers attached at the start, with the requested model and
  permission mode where the hub's status reports them: today the model for Pi only, and each peer's add-ons by name and
  version as `ahub research addons` detects them (docs/research.md); the SHA-256 of `routing.toml`; the
  hub version), the declared add-on `condition` when the arm has one, task order, repeats, the runner's process.
- `attempt`: arm, task id, repeat, outcome, error reason, verify exit code, hub task id, start, end, duration, and, for an
  approved task, its #247 measures (tokens, wall and active time, review rounds, changes requested, failed checks, first
  pass, turns, files changed, models). They are read once the turns started since the task's proposal have ended (the
  runner waits only while their peers are still busy or paused, at most 10 minutes), so the turn that approved the task is
  counted; that wait is not part of the attempt's duration. A timeout or an error has none, nor has an attempt whose
  wait was interrupted, ran out with the turn still open, or could not read the hub's status while it was open.
- `end`: end time, and `stopped` (`timeout`, `interrupted`, `error`) when the run did not finish.

## Reading results

```bash
ahub bench list                               # runs on this machine
ahub bench status                             # the run in progress
ahub bench report <run> [--json]              # per task and overall
ahub bench compare baseline ripwire-on [--suite parser-fixes] [--json]
ahub bench export --format csv
```

Measures: pass rate and median wall time (over attempts that did not end in `error`), first-pass rate, median tokens
and mean rework (over approved attempts). `compare` takes run ids or arm labels (an arm means all its runs that are
over, a run a timeout stopped included, since each attempt carries its own outcome), sets the first as the baseline and
gives each other arm's difference with a 95% bootstrap interval (1000 resamples, fixed seed, so the same records give
the same interval). Below 5 attempts counted for a measure in either arm, its difference is marked inconclusive. Runs of
different suites, or of different versions of one suite file, are not compared unless you pass `--mixed`; name runs by
id to compare within one version. Agents may
read all of this. CSV columns: run, suite, arm, task, repeat, outcome, error, verifyExit, hubTask, startedAt, endedAt,
ms, tokens, wallMs, activeMs, reviewRounds, changesRequested, checkFailed, firstPass, turns, filesChanged, models.

The dashboard's Benchmarks section shows the latest runs with their progress (the attempt in progress, elapsed time and
attempts left while one runs) and, per suite with two or more arms, a bar per arm and measure with its number as text.

## Add-on arms (#248)

`--addon <name>=on|off` (repeatable; names: `claude-mem`, `ponytail`, `ripwire`, `open-code-review`, `codex-plugin`,
`dot-admit`, `lean`) declares an arm's add-on state. Before anything is recorded or reset, the runner reads each attached peer's
add-ons: an add-on declared `on` must be with at least one of them and one declared `off` with none; otherwise the run is
refused and names the add-on. The header keeps the declaration as
`condition.addons`, and every attempt names its arm. The study for one add-on is its arms with every add-on on, that one
off, and all off, on the same suite, refs and peers, interleaved and with the task order randomized per run:

```bash
ahub bench run ../suites/s.json --arm all-on --addon claude-mem=on --addon ponytail=on --addon ripwire=on --repeat 5
ahub bench run ../suites/s.json --arm ripwire-off --addon claude-mem=on --addon ponytail=on --addon ripwire=off --repeat 5
ahub bench run ../suites/s.json --arm all-off --addon claude-mem=off --addon ponytail=off --addon ripwire=off --repeat 5
ahub bench compare all-on ripwire-off all-off
```

`--memory off|claude-mem|native|both` declares which memory the arm's hub runs with (#258): `off` is neither
claude-mem nor hub memory, `claude-mem` only claude-mem, `native` only hub memory, `both` both. The runner reads the
project's `memory.enabled` and `memory.native` and refuses a mismatch before anything runs; restart the hub after
changing them. The header keeps it as `condition.memory`.

Switching an add-on is the person's setup between runs (a plugin's `enabledPlugins` entry, PATH); the runner only
checks it. CooperBench (`docs/cooperbench.md`) keeps every add-on off by design, so add-on arms run here.

## A fair comparison

- Change one thing per arm (a model, a permission mode, an add-on, a routing rule) and keep the suite, the refs and the
  peers otherwise the same; the fingerprint records the routing file, the hub version and what the status reports of
  each peer, so note the rest (models, permission modes, add-ons) in the arm label.
- Repeat: agents are not deterministic. Five attempts per task and arm is the floor for a comparison; more narrows the
  interval.
- Randomize the order per run with `--tasks` (for example `--tasks "$(jq -r '.tasks[].id' ../suites/suite.json | shuf | paste -sd, -)"`)
  and interleave the arms' runs, so quota, time of day and provider load do not line up with one arm.
- Keep `verify` independent of the agents' own tests where you can: a hidden test the agents never see measures the
  outcome, not their opinion of it.
