import { expect, test } from "bun:test";
import { assessVersion } from "../src/adapters/compat.ts";

test("Kimi 2.10.0 admits the exact capability listing without machine trust (#888)", () => {
  expect(assessVersion("kimi-capabilities", "2.10.0", [])).toEqual({ ok: true, state: "verified", version: "2.10.0" });
  for (const version of ["2.9.9", "2.10.0-rc.1", "2.10.1"]) {
    expect(assessVersion("kimi-capabilities", version, [])).toMatchObject({ ok: false, state: "refused", version });
  }
});

test("Kimi 2.10.0 listing evidence leaves reviewer isolation and TUI completion refused (#888)", () => {
  for (const id of ["kimi-review", "kimi-tui"] as const) {
    expect(assessVersion(id, "2.10.0", []), id).toMatchObject({ ok: false, state: "refused", version: "2.10.0" });
  }
});
