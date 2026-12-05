# Source

`cases.json`, `repository.mjs` and `scenarios.ts` are copied unchanged from `STAIxBWLB/repo-tools` at
`82424e6db25023884254f7dd2325189b8e6b931f` (tag `v0.1.0`, path `fixtures/check-docs/`). The npm package `@staix/repo-tools@0.1.0`
lists only `src`, `bin`, `README.md` and `LICENSE` in `files`, so its fixtures are not installed. `test/check-docs-fixtures.test.ts` runs
these cases against `scripts/check-docs.mjs`. When the package ships its fixtures, point the test at
`node_modules/@staix/repo-tools/fixtures/check-docs/` and delete this directory.
