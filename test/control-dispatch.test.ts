import { expect, test } from "bun:test";
import { dispatchControlMessage } from "../src/hub/control/dispatch.ts";
import type { ControlMessage, DaemonScope } from "../src/hub/control/scope.ts";

test("unknown control labels preserve the rid reply and cannot reach inherited table keys", () => {
  const replies: Record<string, unknown>[] = [];
  const scope = {} as DaemonScope;
  const send = (msg: ControlMessage["msg"]) => dispatchControlMessage(scope, {
    sock: {} as ControlMessage["sock"], c: { authed: false }, msg, reply: body => { replies.push(body); },
  });
  for (const type of ["constructor", "__proto__", "toString", "new_client_op", ["status"]]) {
    send({ t: type, rid: 1 });
    expect(replies.pop()).toEqual({
      t: String(type), ok: false, error: `this hub does not know "${type}" (restart it: ahub kill && ahub up)`,
    });
  }
  send({ t: "new_client_op" });
  expect(replies).toEqual([]);
});
