// The input is always text JSON.parse already accepted, so the scanner only has to find where values start and end.
export const skip = (text: string, at: number): number => { while (at < text.length && /\s/.test(text[at]!)) at++; return at; };
function stringEnd(text: string, at: number): number { at++; while (text[at] !== '"') { if (text[at] === "\\") at++; at++; } return at + 1; }
interface Member { key: string; keyStart: number; valueStart: number; valueEnd: number }
export interface ObjectSpan { start: number; end: number; members: Member[] }
function valueEnd(text: string, from: number): number {
  let at = skip(text, from);
  const c = text[at];
  if (c === '"') return stringEnd(text, at);
  if (c === "{") return objectSpan(text, at).end;
  if (c === "[") {
    at = skip(text, at + 1);
    if (text[at] === "]") return at + 1;
    for (;;) { at = skip(text, valueEnd(text, at)); if (text[at] === ",") { at = skip(text, at + 1); continue; } return at + 1; }
  }
  while (at < text.length && !/[\s,\]}]/.test(text[at]!)) at++;
  return at;
}
export function objectSpan(text: string, start: number): ObjectSpan {
  const members: Member[] = [];
  let at = skip(text, start + 1);
  if (text[at] === "}") return { start, end: at + 1, members };
  for (;;) {
    at = skip(text, at);
    const keyStart = at, keyEnd = stringEnd(text, at);
    const key = JSON.parse(text.slice(keyStart, keyEnd)) as string;
    at = skip(text, skip(text, keyEnd) + 1);
    const end = valueEnd(text, at);
    members.push({ key, keyStart, valueStart: at, valueEnd: end });
    at = skip(text, end);
    if (text[at] === ",") { at++; continue; }
    return { start, end: at + 1, members };
  }
}
/** Replace one existing value in validated JSON without re-encoding the surrounding text. */
export function replaceJsonValue(text: string, path: readonly (string | number)[], value: string): string {
  let start = skip(text, 0);
  let end = valueEnd(text, start);
  for (const key of path) {
    if (typeof key === "number" && text[start] === "[") {
      let at = skip(text, start + 1);
      for (let index = 0; index < key && text[at] !== "]"; index++) {
        const separator = skip(text, valueEnd(text, at));
        at = text[separator] === "," ? skip(text, separator + 1) : separator;
      }
      if (text[at] === "]") throw new Error("JSON array value is missing");
      start = at;
      end = valueEnd(text, start);
      continue;
    }
    const member = text[start] === "{" ? objectSpan(text, start).members.findLast(item => item.key === key) : undefined;
    if (!member) throw new Error("JSON object member is missing");
    start = member.valueStart;
    end = member.valueEnd;
  }
  return text.slice(0, start) + JSON.stringify(value) + text.slice(end);
}
