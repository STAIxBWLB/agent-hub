import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { packEntry } from './lib/npm-pack-shape.mjs';
import { isAgentMemFloorRange } from './lib/agent-mem-range.mjs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
assert.equal(manifest.name, '@staix/agent-hub');
assert.deepEqual(Object.keys(manifest.dependencies ?? {}).sort(), ['@staix/agent-mem', '@staix/agent-review', '@staix/cli-output'], 'Only the reviewed first-party packages may be runtime dependencies');
assert.match(manifest.dependencies['@staix/cli-output'], /^[0-9]+\.[0-9]+\.[0-9]+$/, 'The CLI output standard package must be pinned to an exact version');
// #2024: the AREV core is declared on a floor range >=0.X.Y <1.0.0 (floor at or above 0.22.0); its CORE_CONTRACT, not its version, decides compatibility.
const arevCore = manifest.dependencies['@staix/agent-review'];
assert(/^>=0\.([0-9]+)\.[0-9]+ <1\.0\.0$/.test(arevCore) && Number(/^>=0\.([0-9]+)/.exec(arevCore)[1]) >= 22, `The AREV core must declare a range of the form >=0.22.0 <1.0.0 (floor at or above 0.22.0), not ${JSON.stringify(arevCore)}`);
const memoryCore = manifest.dependencies?.['@staix/agent-mem'];
assert(isAgentMemFloorRange(memoryCore), `The memory core must declare a range of the form >=0.33.0 <1.0.0 (floor at or above 0.33.0, ceiling the next major), not ${JSON.stringify(memoryCore)}: a new minor ships without a hub release once its host API checks out, and a new major needs a reviewed raise`);
assert.notEqual(manifest.private, true);
assert.equal(manifest.publishConfig?.access, 'public');
assert.deepEqual(Object.keys(manifest.exports ?? {}).sort(), ['./adapter', './conformance', './ui-plugin'], 'Only the reviewed adapter, conformance and acon plugin entry points may be public');
assert.equal(manifest.exports?.['./adapter'], './src/adapters/public.ts');
assert.equal(manifest.exports?.['./conformance'], './src/adapters/conformance/index.ts');
assert.equal(manifest.exports?.['./ui-plugin'], './src/ui/plugin.ts'); // #935: the agent-console plugin
assert.deepEqual(manifest.bin, { ahub: 'src/cli/main.js', 'agent-hub': 'src/cli/main.js' });

function tree(directory) {
  return readdirSync(new URL(`../${directory}/`, import.meta.url), { withFileTypes: true })
    .flatMap((entry) => {
      const path = `${directory}/${entry.name}`;
      assert(!entry.isSymbolicLink(), `Runtime tree contains a symlink: ${path}`);
      return entry.isDirectory() ? tree(path) : [path];
    });
}

// Compare runtime assets and the public operating guides against npm's own pack list.
const expected = new Set([
  'package.json', 'README.md', 'LICENSE', 'CHANGELOG.md', 'THIRD_PARTY_NOTICES.md', 'scripts/check-docs.mjs',
  ...['src', 'templates', 'plugins', '.claude-plugin', 'docs'].flatMap(tree),
]);
const npmOut = (...args) => execFileSync('npm', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
// #1257: an npm whose `pack --json` shape differs is refused by name (the CI npm is pinned in check.yml), not with a TypeError.
const pack = packEntry(npmOut('pack', '--dry-run', '--json'), npmOut('--version').trim());
assert.equal(pack.name, manifest.name);
assert.equal(pack.version, manifest.version);
const actual = new Set(pack.files.map((file) => file.path));
for (const path of [
  ...expected,
  'src/cli/main.js', 'src/cli/main.ts', 'src/cli/statusline-tee.ts',
  '.claude-plugin/marketplace.json', 'plugins/agent-hub/server.js', 'plugins/agent-hub/relay-launcher.js',
  'plugins/agent-hub/.claude-plugin/plugin.json', 'plugins/agent-hub/.mcp.json',
  'templates/AGENTS.block.md',
  'templates/roles/NOTICE.md', 'plugins/agent-hub/ROLE-NOTICE.md',
  'templates/config.json', 'templates/routing.toml',
  'docs/operations.md', 'docs/quickstart.md',
]) {
  assert(actual.has(path), `npm package is missing runtime file: ${path}`);
}
for (const path of actual) {
  assert(expected.has(path), `Unexpected npm package file: ${path}`);
  assert(!/(^|\/)(test|tests|__tests__|\.github|node_modules|\.git)(\/|$)/.test(path),
    `Development files must not ship: ${path}`);
  assert(!/(^|\/)(\.env(?:\..*)?|\.npmrc|\.DS_Store)$|\.(?:test|spec)\.[^/]+$|\.(?:tgz|log)$/.test(path),
    `Unwanted npm package file: ${path}`);
}
// Nothing published may name an internal host (issue #74). The message gives the place, never the address:
// CI logs are public too.
// A sentence may end right after an address ("on <address>."): only a digit, or a dot followed by a digit,
// continues a dotted number.
const privateV4 = /(?<!\d\.?)(?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d{1,3}\.\d{1,3}(?!\.?\d)/;
for (const path of actual) {
  readFileSync(join(root, path), 'utf8').split('\n').forEach((line, i) => {
    assert(!privateV4.test(line), `Private IPv4 address in a published file: ${path}:${i + 1}`);
  });
}
console.log(`package: OK (${actual.size} files, ${manifest.name}@${manifest.version})`);
