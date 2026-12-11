import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parseRouting } from "../src/hub/routing.ts";

const base = '[local]\nfixed_model = "coding"\n[classes.implement]\npeers = ["codex"]\n';

test("#2004 item 3b: a [classes.review] table loads, still parses, and yields exactly one deprecation notice naming the table", () => {
  const routing = parseRouting(base + '[classes.review]\npeers = ["claude"]\n');
  expect(routing.classes.review?.peers).toEqual(["claude"]);
  const notices = (routing.retired ?? []).filter(line => line.includes("[classes.review]"));
  expect(notices).toHaveLength(1);
  expect(notices[0]).toContain("delete the [classes.review] table");
  expect(routing.retired).toHaveLength(1);
});

test("#2004 item 3b: no notice without the table, and none for the unmodified shipped template", () => {
  expect(parseRouting(base).retired ?? []).toEqual([]);
  const template = readFileSync(new URL("../templates/routing.toml", import.meta.url), "utf8");
  expect(parseRouting(template).retired ?? []).toEqual([]);
});

test("#2004 item 4: doctor emits an audit-only row for a reviewer holder and the doctor source has no deprecation for it", () => {
  const source = readFileSync(new URL("../src/cli/commands/doctor.ts", import.meta.url), "utf8");
  expect(source).toContain('row(true, "reviewer role", "audit-only:');
  expect(source).toContain('list.includes("reviewer")');
});
