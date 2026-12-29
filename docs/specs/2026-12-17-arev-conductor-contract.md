# Task-bound AREV commands (Refs #2255)

The hub takes the owner, execution root and filed head from one public task. For a PR it checks the checkout origin and GitHub's open PR, head and base. Without a PR it checks the checkout HEAD and the local remote default branch. No command selects another repository, executable, prompt, path or review host.

## Commands

The console and the configured conductor can use the first six operations with `ahub arev <id>`. Append `--json` for structured output.

| Operation | Result |
| --- | --- |
| `host` | Preview the core rotation for the implementer and installed executables. The runner accounts for cooldowns at launch. |
| `packet` | Read a local range packet id and unit and exclusion counts. A live PR runner may add a PR contract. |
| `show` | Read the filed pins, record, recorded verdict, gate, hold and available ledger revision. Only screened summaries leave the daemon. |
| `gate` | Read the same result. Exit nonzero if the gate is missing or open. |
| `run --head <sha> --base <sha>` | Request the existing reviewer at these pins, sharing the filing pass's slot, deduplication and attempt limit. Inspect `show` for completion. Additional counted retries use the existing reviewer assignment policy. |
| `record --head <sha> --base <sha> --record <digest>` | Apply the existing record with its gate through the ordinary board path. A carried blocker keeps the review open. |
| `resolve`, `decide` | In the attested conductor session only, select an exact instruction for this task and operation. A task RPC cannot supply these operands. |

## One exact instruction

Use the pins and ledger revision from `show`. The person types one of these forms in the configured conductor's managed Claude session. Use full commit ids and full record and revision digests.

```text
/agent-hub:ahub run arev <id> resolve <finding> --pr <n|none> --head <sha> --base <sha> --record <digest> --revision <digest> --as accepted --rationale <public words>
/agent-hub:ahub run arev <id> decide --pr <n> --head <sha> --base <sha> --record <digest|none> --revision <digest> --as <redesign|narrow|split|continue> --rationale <public words>
```

Use `--pr none` for the no-PR thread of this head. Only a stopped PR with no record on its new head can use `--record none`. Keep the public rationale within 500 characters and the exact instruction grammar. The agent runs `ahub instructed run` once without arguments. The matching `ahub arev <id> resolve` or `decide` selector can consume the same instruction. Neither a free-form intent nor a tool argument can create it.

The hub checks the same live session, unique role, task incarnation, project and target after waits. The exact instruction is single-use. The shared provider writer requires both conductor APIs and a supported core from 3.2 onward. The reported-choice path (#2465) still requires core 4.3 in major 4. Ordinary reviews keep their own version checks.

AREV binds the actor, snapshot and action digest. The board records the peer and receipt. If the reply is lost, inspect the ledger and task first. Fresh confirmation of the identical request while its event is still last can recover the result and finish a missing board write. A changed actor or choice cannot reuse it. A fresh, different action needs the new revision. A disposition cannot approve the board, ready a draft, post a status or authorize another operation. A carried id omitted from the latest record needs a separate authorized disposition before the same subject can pass.

## Reproduce with synthetic tasks

Run from a checkout with the frozen dependencies installed.

```sh
(cd test/fixtures/review-contract-3 && bun install --frozen-lockfile)
env -u AGENTHUB_HOME bun test --timeout 20000 -t '#2255' test/arev-command-2255.test.ts test/arev-review-2004.test.ts test/review-decision-2465.test.ts test/instructed-tier.test.ts
```

The reviewer fixture uses a fake executable in a scratch checkout, a real packet, the published ledger and gate, and an isolated board. The CLI fixture submits a synthetic transcript to a private test daemon, checks a wrong selector and a forged task request, then verifies one no-PR acceptance across a lost reply. The PR fixture supplies synthetic GitHub reads and checks a stopped PR before its new head has a record. The historical writer in `test/fixtures/review-contract-3` creates the carried-only case. Its version predates the conductor API. To check the minimum reader separately in a disposable checkout, install `@staix/agent-review@0.32.0` in a temporary package, confirm `CORE_CONTRACT` is `3.2.0` and point only the `provider` import in the carried-only test at that package's core. The expected refusal leaves the revision unchanged. No live reviewer or GitHub write is part of this procedure.
