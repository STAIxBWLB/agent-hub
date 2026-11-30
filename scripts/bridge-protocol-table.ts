import { readFileSync, writeFileSync } from "node:fs";
import { VERSION } from "../src/version.ts";
import { PROTOCOL, PROTOCOL_MIN } from "../src/hub/control-client.ts";
import { BRIDGE_PROTOCOL_RELEASES, DEFAULT_BRIDGE_WINDOW, bridgeProtocolWindow } from "../src/hub/protocol-window.ts";

const doc = new URL("../docs/operations.md", import.meta.url);
const start = "<!-- BRIDGE_PROTOCOL_RELEASES:BEGIN -->";
const end = "<!-- BRIDGE_PROTOCOL_RELEASES:END -->";
const [current, , , latestTag, publishedThrough] = BRIDGE_PROTOCOL_RELEASES.at(-1)!;
if (current !== PROTOCOL || latestTag !== `v${VERSION}`) {
  throw new Error("bridge protocol table does not match the current wire version and package tag; update its final release row");
}
const now = Date.parse(publishedThrough);
const implemented = bridgeProtocolWindow(DEFAULT_BRIDGE_WINDOW, PROTOCOL_MIN, now);
const block = [
  start, "",
  "| Bridge protocol | First stable tag | First date (UTC) | Latest stable tag | Latest date (UTC) |",
  "| --- | --- | --- | --- | --- |",
  ...BRIDGE_PROTOCOL_RELEASES.map(row => `| ${row.join(" | ")} |`), "",
  `Through ${publishedThrough}, the default accepted window is ${implemented.vMin}–${implemented.v}. Protocol 15 or older needs a fresh session.`, "",
  end,
].join("\n");

const text = readFileSync(doc, "utf8");
const from = text.indexOf(start), to = text.indexOf(end);
if (from < 0 || to <= from) throw new Error("missing bridge protocol table markers");
const next = text.slice(0, from) + block + text.slice(to + end.length);
switch (process.argv[2]) {
  case "--write": writeFileSync(doc, next); break;
  case "--check": if (next !== text) throw new Error("bridge protocol table is stale; run bun scripts/bridge-protocol-table.ts --write"); break;
  default: throw new Error("usage: bun scripts/bridge-protocol-table.ts --write|--check");
}
