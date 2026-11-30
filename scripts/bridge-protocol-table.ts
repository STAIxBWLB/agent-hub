import { readFileSync, writeFileSync } from "node:fs";
import { VERSION } from "../src/version.ts";
import { PROTOCOL, PROTOCOL_MIN } from "../src/hub/control-client.ts";

const mode = process.argv[2];
if (mode !== "--check" && mode !== "--write") {
  throw new Error("usage: bun scripts/bridge-protocol-table.ts --write|--check");
}
const tablePath = "src/hub/protocol-window.ts";
const docPath = "docs/operations.md";
const doc = new URL(`../${docPath}`, import.meta.url);
const expectedTag = `v${VERSION}`;
const start = "<!-- BRIDGE_PROTOCOL_RELEASES:BEGIN -->";
const end = "<!-- BRIDGE_PROTOCOL_RELEASES:END -->";
function refuse(cause: string, repair: string): never {
  throw new Error(`${cause}. ${repair} The expected tag from package.json is ${expectedTag}. Use the planned UTC publication date, then run bun scripts/bridge-protocol-table.ts --write`);
}

const { BRIDGE_PROTOCOL_RELEASES, DEFAULT_BRIDGE_WINDOW, bridgeProtocolWindow } = await import("../src/hub/protocol-window.ts")
  .catch(() => refuse(`bridge protocol table is missing or unreadable in ${tablePath}`, `Restore the table in ${tablePath}.`));
const last = BRIDGE_PROTOCOL_RELEASES?.at(-1);
if (!last) refuse(`bridge protocol table is missing or empty in ${tablePath}`, `Restore the table in ${tablePath}.`);
const [current, , , latestTag, publishedThrough] = last;
if (current < PROTOCOL) {
  refuse(`bridge protocol table has protocol ${current}, but PROTOCOL is ${PROTOCOL}`, `Add a new protocol row in ${tablePath}; the previous row stays frozen.`);
}
if (current !== PROTOCOL) {
  refuse(`wrong bridge protocol: the final row is ${current}, but PROTOCOL is ${PROTOCOL}`, `Correct the protocol row in ${tablePath}.`);
}
if (latestTag !== expectedTag) {
  refuse(`wrong bridge release tag: the final row has ${latestTag}`, `Update the final row in ${tablePath}.`);
}
const now = Date.parse(publishedThrough);
if (!Number.isFinite(now)) refuse("invalid latest publication date in the final bridge protocol row", `Correct the date in ${tablePath}.`);
const implemented = bridgeProtocolWindow(DEFAULT_BRIDGE_WINDOW, PROTOCOL_MIN, now);
const block = [
  start, "",
  "| Bridge protocol | First stable tag | First date (UTC) | Latest stable tag | Latest date (UTC) |",
  "| --- | --- | --- | --- | --- |",
  ...BRIDGE_PROTOCOL_RELEASES.map(row => `| ${row.join(" | ")} |`), "",
  `Through ${publishedThrough}, the default accepted window is ${implemented.vMin}–${implemented.v}. Protocol 15 or older needs a fresh session.`, "",
  end,
].join("\n");

let text: string;
try { text = readFileSync(doc, "utf8"); }
catch { refuse(`bridge protocol table document is missing or unreadable: ${docPath}`, `Restore ${docPath} and its table markers.`); }
const from = text.indexOf(start), to = text.indexOf(end);
if (from < 0 || to <= from || from !== text.lastIndexOf(start) || to !== text.lastIndexOf(end)) {
  refuse(`bridge protocol table markers are missing, repeated or out of order in ${docPath}`, `Restore one ordered BRIDGE_PROTOCOL_RELEASES marker pair in ${docPath}.`);
}
const next = text.slice(0, from) + block + text.slice(to + end.length);
if (mode === "--write") writeFileSync(doc, next);
else if (next !== text) refuse(`generated bridge protocol block is stale in ${docPath}`, `Use the checked-in rows in ${tablePath} to regenerate ${docPath}.`);
