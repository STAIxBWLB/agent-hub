// #2341: Bun.build writes a `// node_modules/...` comment above each bundled module. Under Bun's isolated linker the
// path runs through `node_modules/.bun/<name>@<version>/node_modules/<name>/`, so a local build differs from CI's
// hoisted build. Rewrite those comments to the hoisted form so the committed bundle is the same under either linker.
// ponytail: maps every isolated path to the top-level hoisted path. A dependency the hoisted layout nests under
// another package (a version conflict) would still differ; add the nesting rule here if the lockfile ever gets one.
const ISOLATED_MODULE_COMMENT = /^\/\/ node_modules\/\.bun\/[^/\n]+\/node_modules\//gm;

export function hoistedModulePaths(source) {
  return source.replace(ISOLATED_MODULE_COMMENT, "// node_modules/");
}
