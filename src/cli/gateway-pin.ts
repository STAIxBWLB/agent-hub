import { lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readEditable } from "../hub/config-edit.ts";
import { configRepositoryPresent, configTracked } from "../hub/config-trust.ts";
import { objectSpan, skip } from "./json-text-spans.ts";

/** Keep every other value, including its original spelling and whitespace. */
function withoutPin(text: string): string | undefined {
  try { JSON.parse(text); } catch { throw new Error("repair invalid config.local.json before removing the pin"); }
  const start = skip(text, 0);
  if (text[start] !== "{") throw new Error("config.local.json must be a JSON object");
  const blocks = objectSpan(text, start).members.filter(m => m.key === "omniroute");
  if (!blocks.length) return;
  const block = blocks[0]!;
  if (blocks.length !== 1 || text[block.valueStart] !== "{") throw new Error("expected one omniroute object");
  const { members } = objectSpan(text, block.valueStart);
  const pins = members.filter(m => m.key === "urls");
  if (!pins.length) return;
  if (pins.length !== 1) throw new Error("remove duplicate omniroute.urls keys first");
  const pin = pins[0]!, index = members.indexOf(pin);
  const next = members[index + 1], previous = members[index - 1];
  const from = !next && previous ? skip(text, previous.valueEnd) : pin.keyStart;
  const to = next ? skip(text, pin.valueEnd) + 1 : pin.valueEnd;
  const result = text.slice(0, from) + text.slice(to);
  JSON.parse(result);
  return result;
}

export function removeGatewayPin(root: string): string | undefined {
  const name = "config.local.json", file = join(root, ".agenthub", name);
  const text = readEditable(root, name);
  if (text === null) return;
  const edited = withoutPin(text);
  if (edited === undefined) return;
  if (configRepositoryPresent(root) && configTracked(root, name) !== false)
    throw new Error("confirm config.local.json is untracked before removing the pin");
  const original = lstatSync(file);
  if (!original.isFile() || original.nlink !== 1 || original.uid !== process.getuid?.() || !readFileSync(file).equals(Buffer.from(text)))
    throw new Error("expected an unchanged owner-controlled UTF-8 config.local.json");
  const backup = file + ".bak-" + Date.now(), temp = file + "." + crypto.randomUUID() + ".tmp";
  writeFileSync(backup, text, { flag: "wx", mode: 0o600 });
  writeFileSync(temp, edited, { flag: "wx", mode: 0o600 });
  try {
    const current = lstatSync(file);
    if (current.dev !== original.dev || current.ino !== original.ino || current.ctimeMs !== original.ctimeMs || readEditable(root, name) !== text)
      throw new Error("config.local.json changed during removal; inspect the backup and retry");
    renameSync(temp, file);
  } catch (error) { unlinkSync(temp); throw error; }
  return backup;
}
