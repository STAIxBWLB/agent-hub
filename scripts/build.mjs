// Bundles the Claude channel server and native hook/worker entry points into the plugin dir (the marketplace copies
// only that dir) and stamps the package version into the plugin manifest. `--check` fails when a committed bundle or manifest is stale.
import { readFileSync, writeFileSync } from "node:fs";
import { publishedCompatText } from "../src/cli/agents-latest-table.ts";
import { hoistedModulePaths } from "./bundle-paths.mjs";

// Bun.build output differs between Bun versions, and CI builds with .bun-version: re-run once under that Bun (#591).
const pinned = readFileSync(".bun-version", "utf8").trim();
if (Bun.version !== pinned) {
  if (process.env.AHUB_BUILD_PINNED_BUN) {
    console.error(`build: bun x bun@${pinned} ran Bun ${Bun.version}; the bundle must be built with Bun ${pinned} (.bun-version)`);
    process.exit(1);
  }
  const run = Bun.spawnSync([process.execPath, "x", `bun@${pinned}`, "scripts/build.mjs", ...process.argv.slice(2)],
    { stdio: ["inherit", "inherit", "inherit"], env: { ...process.env, AHUB_BUILD_PINNED_BUN: "1" } });
  process.exit(run.exitCode ?? 1);
}

const out = "plugins/agent-hub/server.js";
const launcherOut = "plugins/agent-hub/relay-launcher.js";
const kimiHookOut = "plugins/agent-hub/kimi-hook.js";
const policyWorkerOut = "plugins/agent-hub/kimi-review-policy-worker.js";
const manifest = "plugins/agent-hub/.claude-plugin/plugin.json";
const roleNotice = readFileSync("templates/roles/NOTICE.md", "utf8");
const roleNoticeOut = "plugins/agent-hub/ROLE-NOTICE.md";
// #1808 T5: the release publishes its COMPAT table as data; `ahub agents --latest` reads the newest release's copy. It sits beside the other plugin outputs, so the package contents check already lists it.
const compatOut = "plugins/agent-hub/compat.json";
const version = JSON.parse(readFileSync("package.json", "utf8")).version;
const compatTable = publishedCompatText(version);

const result = await Bun.build({ entrypoints: ["src/adapters/claude-relay.ts", "src/adapters/relay-launcher.ts", "src/cli/kimi-facts-hook.ts"], target: "bun", minify: false });
if (!result.success) {
  console.error(result.logs.join("\n"));
  process.exit(1);
}
const output = async (name) => {
  const found = result.outputs.find(candidate => candidate.path.endsWith(`/${name}`));
  if (!found) throw new Error(`build output missing: ${name}`);
  return hoistedModulePaths(await found.text());
};
const code = await output("claude-relay.js");
const launcher = await output("relay-launcher.js");
const kimiHook = await output("kimi-facts-hook.js");
const policyWorker = await Bun.build({ entrypoints: ["src/adapters/kimi-review-policy-worker.ts"], target: "bun", minify: false });
if (!policyWorker.success) {
  console.error(policyWorker.logs.join("\n"));
  process.exit(1);
}
const policyWorkerCode = hoistedModulePaths(await policyWorker.outputs[0].text());
const bundles = [[out, code], [launcherOut, launcher], [kimiHookOut, kimiHook], [policyWorkerOut, policyWorkerCode]];
const runtimeAdapterMarker = /^\/\/ (?:\.\/)?src\/adapters\/(?:acp|codex-appserver|pi)\.ts$/gm;

const stamped = `${JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf8")), version }, null, 2)}\n`;

const read = (file) => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
};

if (process.argv.includes("--check")) {
  const forbidden = [...code.matchAll(runtimeAdapterMarker)].map(match => match[0].slice(3));
  if (forbidden.length) {
    console.error(`build: ${out} contains runtime adapter sources: ${forbidden.join(", ")}`);
    process.exit(1);
  }
  const stale = [...bundles, [manifest, stamped], [roleNoticeOut, roleNotice], [compatOut, compatTable]].filter(([file, want]) => read(file) !== want).map(([file]) => file);
  if (stale.length) {
    console.error(`${stale.join(", ")} stale against package.json ${version}: run "bun run build" and commit the result`);
    process.exit(1);
  }
} else {
  writeFileSync(roleNoticeOut, roleNotice);
  writeFileSync(compatOut, compatTable);
  for (const [file, source] of bundles) writeFileSync(file, source);
  writeFileSync(manifest, stamped);
}
for (const [file, source] of bundles) {
  const lines = source.split("\n").length - Number(source.endsWith("\n"));
  console.log(`${file}: ${lines} lines, ${Buffer.byteLength(source)} bytes`);
}
