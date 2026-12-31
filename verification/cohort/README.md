# Two-task cohort confirmation (Refs #2506)

## Assumptions and limits

The interval begins just after request one. Two distinct owners have given
their intents in a silent cohort. The first task is closed. Its owner can
stop once. Only the integrator can hand off, once, to a third owner. The
handoff invalidates its old intent and request together, so generation
equality represents revision equality here. A new request starts at one.

A single edit moves tree 0 to tree 1. Facts start current and may change
in either direction independently of the tree. The request cap is three
per revision. At the cap a valid check can still integrate. An invalid
check ends that revision as unresolved. Both outcomes are terminal here.

The model excludes additional members, reopened work, loss of silence,
delivery, fairness and progress. It does not establish daemon correctness.
The replay uses a controlled clock, with 3000 ms between checks. The
Tasks test also exercises an immediate retry inside the 2000 ms window.

## Graph and replay with Bun 1.5.0

From the repository root, run the following commands.

```sh
bun verification/cohort/model.ts | diff -u verification/cohort/vectors.txt -
env -u AGENTHUB_HOME bun test test/cohort-model.test.ts test/tasks.test.ts
```

The breadth-first search retains one shortest event prefix per state.
A vector gives the prefix (`start` means empty), then the expected phase,
target generation, target tree and request count after one more confirmation.
The test checks the recorded file byte for byte before replay. A nonempty
queue after a bound or interrupt gives `incomplete` and cannot emit vectors.

| Observation | Result |
| --- | --- |
| Distinct states / generated states / remaining queue | 131 / 319 / 0 |
| Waiting states probed | 100 |
| Real decisions | 69 requests, 11 integrated, 20 unresolved |
| Disagreements with the independent oracle | 0 original, 6 mutant |
| Modified trees rejected by real `holds` after mutant acceptance | 6 of 6 |

Generated counts the initial state and every enabled edge, including edges
to seen states. There are 50 stops, 36 edits, 32 handoffs, 100 facts toggles
and 100 confirmations. Terminal states add no edges. The prototype in
#2506 reported 400 generated. Its transition list is unavailable, so the
difference cannot be attributed to particular prototype edges.

The replay uses the public `Cohorts` API. Only the mutant's final probe
presents the requested tree in place of the actual one when the other
premises hold. For example, after `stop edit`, real completion requests
tree 1 and the mutant accepts tree 0. The separate `holds` check receives
the actual tree 1 and rejects it.

## Optional finite predicate check

`Cohort.tla` checks the acceptance implication and its converse over all
192 input tuples, including unreachable combinations. Each input is an
initial state with a stuttering step. The only switch in `MissingTree.cfg`
removes tree equality from acceptance while keeping the invariant fixed.
This check is separate from graph reachability and implementation replay.

Use a disposable remote container with Temurin 17.0.9+9 and the
[tla2tools 1.7.4 jar](https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar)
(TLC2 2.19, revision 5a47802). From the repository root with the jar
in the container's temporary directory, run the following commands. Run
TLC outside the checkout because a failed invariant leaves state files
that would change the test selection for `scripts/check.sh --changed`.

```sh
set -eu
scratch=$(mktemp -d)
cp verification/cohort/Cohort.tla verification/cohort/Cohort.cfg verification/cohort/MissingTree.cfg "$scratch/"
cd "$scratch"
echo "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88  /tmp/tla2tools.jar" | sha256sum -c -
java -version
tlc() {
  java -Xmx256m -XX:+UseParallelGC -XX:ActiveProcessorCount=2 -cp /tmp/tla2tools.jar tlc2.TLC -workers 1 -config "$1" Cohort.tla
}
tlc Cohort.cfg
rc=0
tlc MissingTree.cfg > control.log 2>&1 || rc=$?
test "$rc" -eq 12
grep -F "Invariant AcceptedTarget is violated" control.log
```

The full predicate passed with 384 generated, 192 distinct and zero queued.
The control exited 12 on `AcceptedTarget`. A parser or tool failure cannot
satisfy the control.
