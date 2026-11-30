type Refuse = (message: string) => never;

export function refuseNeverAskWithoutYes(fail: Refuse): never {
  return fail("never-ask requires --yes; nothing was changed");
}

export function refuseSynthesisTaskMismatch(fail: Refuse): never {
  return fail("synthesis manifest names another task; refresh its task binding and retry");
}

export function refuseRepeatedProjectSelector(fail: Refuse): never {
  return fail("--project may appear only once");
}

export function refuseMissingProjectSelector(fail: Refuse): never {
  return fail("--project needs a path or project ID");
}
