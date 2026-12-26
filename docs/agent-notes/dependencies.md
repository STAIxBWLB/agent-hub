# Dependencies and upgrades

Read the relevant section before changing dependencies, core integrations or remote caches. Read the release section before an upgrade, release or ledger transition.

## Runtime and core contracts

- Use Bun for WebSocket, HTTP, SQLite, spawn and tests. Keep the MCP SDK a devDependency bundled into `plugins/agent-hub/server.js`.
- Keep `@staix/agent-review` on `>=0.37.0 <1.0.0`. Load only a supported `CORE_CONTRACT` major (2, 3 or 4 in `src/hub/arev-range.ts`). Recovery reads the same contract from the staged package.json. Review new majors explicitly.
- Keep `@staix/agent-mem` on `>=X.Y.Z <M.0.0`, with a floor of at least 0.33.0 and M the next major. Accept a new minor automatically only if its HOST_API_MIN to HOST_API_VERSION interval intersects the supported host range. Review new majors. Raise the floor or host range only after publication and compatibility review. Compatible releases within range need no hub change.

## Memory boundary

- Route new memory behavior to the agent-mem board via `hub_task_handoff`. Open a spec there first for features or behavior changes and pass it as `issue`. Send mechanical work directly. Its release follows its own AGENTS.md. Add no claude-mem worker calls via MemoryClient, src/memory/client.ts or src/memory/capture.ts.
- Import portable storage, sync, import, project/home and commands from `@staix/agent-mem`. Import Node-safe platform helpers from `@staix/agent-mem/platform`. Re-export deny, hardened git, realPath and process identity from that package through local, hub and Pi modules.
- Keep portable boundary checks in agent-mem CI. Never restore the removed local core or boundary checker. Preserve append-only schema, hash and path compatibility and incremental index equality with rebuild.
- Keep briefs, recall, client and capture in `src/memory/`, policy in `src/hub/memory-policy.ts`, peer tools in `src/hub/read-tools.ts`. Host policy and caller authority remain in the hub (see `docs/memory.md`).

## Remote dependency volumes

- Include every dependency input in `dependencyKey` before reusing node_modules. Cover bun.lock, every package.json, bunfig.toml, .npmrc, patches/ contents, Bun version, architecture and image digest.
- Refuse manifests with install lifecycle scripts. Never use `--ignore-scripts` or a writable shared cache to make a run pass. Count or prune a volume only when its name, project label and key label all agree.

## Release and upgrade order

- Release agent-mem first, then vault-mem and agent-review, then agent-hub. For a changed review core contract or ledger format, update supported majors in `src/hub/arev-range.ts` and the range check in `test/arev-core-contract.test.ts` for the next hub release. A major the hub ships ahead of its core release is pinned against a fixture core that enforces that contract (`test/review-ledger.test.ts`'s contract seam); the published release then needs no hub change. An in-range release with a supported contract and unchanged ledger needs no hub release.
- Run `asuite update arev ahub`. Verify `arev --version` is within the declared range and reports a supported contract.
- For an explicit Claude plugin refresh with compiled 0.70.0, run `bun x --package @staix/agent-hub@0.70.0 ahub setup`. With Suite builds of 0.71.0 or later, follow the setup command in `ahub doctor`.
- With compiled 0.70.0, run `bun x --package @staix/agent-hub@0.70.0 ahub upgrade --to 0.70.0` for that release. With npm or a Suite CLI of 0.71.0 or later with Bun and its matching package, in each running project run `ahub upgrade --to <version>` for the target hub version and check the version field of `ahub status --json`.
- Before the new arev writes to the ledger, run `ahub upgrade --all-stopped --to <version> --yes`. Verify every registered project reports the target version when running or has that version in its state directory's runtime.json when stopped.
