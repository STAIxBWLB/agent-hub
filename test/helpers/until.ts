// #1830 S5a: the byte-identical `until` declarations that test files used to repeat, one export per shape.
// A test imports the one whose loop bound, sleep, timeout and failure behavior it had, as `until`; nothing here unifies those variants.
import { expect } from "bun:test";

export const untilThrowTries500Sleep10P1 = async (condition: () => boolean, label: string) => { for (let i = 0; i < 500 && !condition(); i++) await Bun.sleep(10); if (!condition()) throw new Error(`timed out waiting for ${label}`); };

export async function untilExpectTries500Sleep10P1(condition: () => boolean, what = "condition"): Promise<void> {
  for (let n = 0; n < 500 && !condition(); n++) await Bun.sleep(10);
  expect(condition(), what).toBe(true);
}

export const untilExpectDeadlineTimeoutSleep10AsyncP1 = async (condition: () => boolean | Promise<boolean>, label: string, timeout = 4000) => {
  const deadline = Date.now() + timeout;
  while (!(await condition()) && Date.now() < deadline) await Bun.sleep(10);
  expect(await condition(), label).toBe(true);
};

export const untilReturnDeadlineMsSleep5P1 = async (condition: () => boolean, ms = 3000) => { const end = Date.now() + ms; while (!condition() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 5)); return condition(); };

export const untilThrowLoopSleepIntervalAsyncP1 = async (condition: () => boolean | Promise<boolean>, label: string, attempts = 100, interval = 10) => {
  for (let i = 0; i < attempts && !(await condition()); i++) await Bun.sleep(interval);
  if (!(await condition())) throw new Error(`timed out waiting for ${label}`);
};

export async function untilExpectDeadline3000Sleep5P1(check: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!check() && Date.now() < deadline) await Bun.sleep(5);
  expect(check()).toBe(true);
}

export const untilExpectTries400Sleep10P1 = async (condition: () => boolean) => {
  for (let n = 0; n < 400 && !condition(); n++) await Bun.sleep(10);
  expect(condition()).toBe(true);
};

export const untilExpectTries600Sleep10P1 = async (condition: () => boolean, label: string) => {
  for (let i = 0; i < 600 && !condition(); i++) await Bun.sleep(10);
  expect(condition(), label).toBe(true);
};

export async function untilExpectTries200Sleep5P1(check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(5);
  expect(check()).toBe(true);
}

export async function untilExpectTries400Sleep5P1(ready: () => boolean, label: string) {
  for (let n = 0; n < 400 && !ready(); n++) await Bun.sleep(5);
  expect(ready(), label).toBe(true);
}

export async function untilExpectTries100Sleep1P1(condition: () => boolean) { for (let i = 0; i < 100 && !condition(); i++) await Bun.sleep(1); expect(condition()).toBe(true); }

export const untilThrowTries400Sleep10P1 = async (cond: () => boolean, what = "condition") => { for (let i = 0; i < 400 && !cond(); i++) await Bun.sleep(10); if (!cond()) throw new Error(`timed out waiting for ${what}`); };

export const untilThrowLoopSleep20P1 = async (condition: () => boolean, label: string, attempts = 300) => { for (let i = 0; i < attempts && !condition(); i++) await Bun.sleep(20); if (!condition()) throw new Error(`timed out waiting for ${label}`); };

export const untilExpectTries200SleepXP1 = async (cond: () => boolean) => {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(cond()).toBe(true);
};

export async function untilExpectTries400Sleep5P1V2(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 400 && !condition(); attempt++) await Bun.sleep(5);
  expect(condition()).toBe(true);
}

type UntilCondition = () => boolean;

function countedUntil(attempts: number, interval: number): (condition: UntilCondition) => Promise<void>;
function countedUntil(attempts: number, interval: number, label: true): (condition: UntilCondition, label: string) => Promise<void>;
function countedUntil(attempts: number, interval: number, defaultLabel: string): (condition: UntilCondition, label?: string) => Promise<void>;
function countedUntil(attempts: number, interval: number, labelPolicy?: true | string) {
  return async (condition: UntilCondition, label?: string): Promise<void> => {
    for (let attempt = 0; attempt < attempts && !condition(); attempt++) await Bun.sleep(interval);
    const ready = condition();
    if (labelPolicy === undefined) expect(ready).toBe(true);
    else expect(ready, label === undefined && typeof labelPolicy === "string" ? labelPolicy : label).toBe(true);
  };
}

export const until150TriesAt5Ms = countedUntil(150, 5);
export const until400TriesAt10MsWithLabel = countedUntil(400, 10, true);
export const until300TriesAt5Ms = countedUntil(300, 5);
export const until300TriesAt5MsWithLabel = countedUntil(300, 5, true);
export const until300TriesAt3Ms = countedUntil(300, 3);
export const until300TriesAt10MsWithLabel = countedUntil(300, 10, true);
export const until200TriesAt10Ms = countedUntil(200, 10);
export const until600TriesAt5MsWithLabel = countedUntil(600, 5, true);
export const until500TriesAt10Ms = countedUntil(500, 10);
export const until350TriesAt10Ms = countedUntil(350, 10);
export const until400TriesAt10MsWithDefaultLabel = countedUntil(400, 10, "condition");
export const until200TriesAt5MsWithLabel = countedUntil(200, 5, true);
export const until200TriesAt10MsWithLabel = countedUntil(200, 10, true);
export const until2000TriesAt5MsWithLabel = countedUntil(2000, 5, true);
export const until1000TriesAt5MsWithLabel = countedUntil(1000, 5, true);
export const until100TriesAt5Ms = countedUntil(100, 5);

export const untilExpectTries300Sleep10P1 = countedUntil(300, 10);
export const until500TriesAt10MsWithLabel = countedUntil(500, 10, true);

function deadlineUntil(defaultTimeout: number, interval: number) {
  return async (condition: UntilCondition, timeout = defaultTimeout) => {
    const end = Date.now() + timeout;
    while (!condition() && Date.now() < end) await Bun.sleep(interval);
    expect(condition()).toBe(true);
  };
}

export const until3000MsAt10Ms = deadlineUntil(3000, 10);
export const until5000MsAt10Ms = deadlineUntil(5000, 10);
export const until10000MsAt10Ms = deadlineUntil(10000, 10);

export async function until8000MsAt20MsWithLabel(condition: UntilCondition, label: string, timeout = 8000): Promise<void> {
  const end = Date.now() + timeout;
  while (!condition() && Date.now() < end) await Bun.sleep(20);
  expect(condition(), label).toBe(true);
}

// #1830 S5f: the remaining declarations, one factory per body shape. Each export keeps the loop bound, sleep, parameters and failure behavior of the declarations it replaced; nothing here unifies two shapes that differ in any of them.
type UntilAsyncCondition = () => boolean | Promise<boolean>;
const sleepTimeout = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** Tries then throws `timed out waiting for <label>`; sync condition. */
function throwTries(tries: number, interval: number, defaultLabel: string) {
  return async (condition: UntilCondition, label: string = defaultLabel) => {
    for (let i = 0; i < tries && !condition(); i++) await Bun.sleep(interval);
    if (!condition()) throw new Error(`timed out waiting for ${label}`);
  };
}
export const untilThrowTries300Sleep10P1 = throwTries(300, 10, "condition");

/** Async condition, tries and interval as parameters with defaults, then throws. */
function asyncThrowTries(defaultAttempts: number, defaultInterval: number) {
  return async (condition: UntilAsyncCondition, label: string, attempts = defaultAttempts, interval = defaultInterval) => {
    for (let i = 0; i < attempts && !(await condition()); i++) await Bun.sleep(interval);
    if (!(await condition())) throw new Error(`timed out waiting for ${label}`);
  };
}
export const untilThrowAsyncAttempts200Interval10P1 = asyncThrowTries(200, 10);
export const untilThrowAsyncAttempts400Interval10P1 = asyncThrowTries(400, 10);

/** Sync condition, a label and an attempts parameter, then throws. */
function throwAttempts(defaultAttempts: number, interval: number) {
  return async (condition: UntilCondition, label: string, attempts = defaultAttempts) => {
    for (let i = 0; i < attempts && !condition(); i++) await Bun.sleep(interval);
    if (!condition()) throw new Error(`timed out waiting for ${label}`);
  };
}
export const untilThrowAttempts400Sleep20P1 = throwAttempts(400, 20);

/** Sync condition and a tries parameter, expect without a label. */
function expectTriesParam(defaultTries: number, interval: number) {
  return async (condition: UntilCondition, tries = defaultTries) => {
    for (let i = 0; i < tries && !condition(); i++) await Bun.sleep(interval);
    expect(condition()).toBe(true);
  };
}
export const untilExpectTriesParam400Sleep5P1 = expectTriesParam(400, 5);
export const untilExpectTriesParam400Sleep10P1 = expectTriesParam(400, 10);

/** Sync condition, a label and an attempts parameter, expect with the label. */
function expectLabelAttempts(defaultAttempts: number, interval: number) {
  return async (condition: UntilCondition, label: string, attempts = defaultAttempts): Promise<void> => {
    for (let i = 0; i < attempts && !condition(); i++) await Bun.sleep(interval);
    expect(condition(), label).toBe(true);
  };
}
export const untilExpectLabelAttempts300Sleep20P1 = expectLabelAttempts(300, 20);

/** Async condition, tries, expect with an optional label. It evaluates the condition once more after the loop; a condition with side effects that the removed declaration stopped calling on success needs `untilReturnEarlyAsyncTries500Sleep10P1`. */
function asyncExpectTries(tries: number, interval: number) {
  return async (condition: UntilAsyncCondition, label?: string) => {
    for (let i = 0; i < tries && !(await condition()); i++) await Bun.sleep(interval);
    expect(await condition(), label).toBe(true);
  };
}
export const untilExpectAsyncTries400Sleep5P1 = asyncExpectTries(400, 5);
export const untilExpectAsyncTries500Sleep10P1 = asyncExpectTries(500, 10);
export const untilExpectAsyncTries300Sleep10P1 = asyncExpectTries(300, 10);

/** Sync condition, the deadline label as a parameter with a default timeout. */
function deadlineLabel(defaultTimeout: number, interval: number) {
  return async (condition: UntilCondition, label: string, timeout = defaultTimeout) => {
    const deadline = Date.now() + timeout;
    while (!condition() && Date.now() < deadline) await Bun.sleep(interval);
    expect(condition(), label).toBe(true);
  };
}
export const untilExpectDeadline5000Sleep10LabelP1 = deadlineLabel(5000, 10);

/** Async condition with a label and a timeout. */
function asyncDeadlineLabel(defaultTimeout: number, interval: number) {
  return async (condition: UntilAsyncCondition, label: string, timeout = defaultTimeout) => {
    const deadline = Date.now() + timeout;
    while (!(await condition()) && Date.now() < deadline) await Bun.sleep(interval);
    expect(await condition(), label).toBe(true);
  };
}
export const untilExpectDeadline3500Sleep15AsyncLabelP1 = asyncDeadlineLabel(3500, 15);

export const until2000MsAt5Ms = deadlineUntil(2000, 5);
export const until2500MsAt5Ms = deadlineUntil(2500, 5);

/** Returns the condition's last value after a deadline, sleeping with setTimeout. */
function returnDeadline(defaultMs: number, interval: number) {
  return async (condition: UntilCondition, ms = defaultMs) => { const end = Date.now() + ms; while (!condition() && Date.now() < end) await sleepTimeout(interval); return condition(); };
}
function returnDeadlineAsync(defaultMs: number, interval: number) {
  return async (condition: UntilAsyncCondition, ms = defaultMs) => { const end = Date.now() + ms; while (!(await condition()) && Date.now() < end) await sleepTimeout(interval); return await condition(); };
}
export const untilReturnDeadline8000Sleep20P1 = returnDeadline(8000, 20);
export const untilReturnDeadline8000Sleep20AsyncP1 = returnDeadlineAsync(8000, 20);

/** Yields to setImmediate between checks. */
export async function untilExpectImmediateTries200P1(condition: UntilCondition): Promise<void> {
  for (let attempt = 0; attempt < 200 && !condition(); attempt++) await new Promise<void>(resolve => setImmediate(resolve));
  expect(condition()).toBe(true);
}

/** Sleeps with setTimeout; sync condition, expect without a label. */
function expectTriesTimeout(tries: number, interval: number) {
  return async (condition: UntilCondition) => {
    for (let i = 0; i < tries && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, interval));
    expect(condition()).toBe(true);
  };
}
export const untilExpectTries400Sleep5XP1 = expectTriesTimeout(400, 5);
export const untilExpectTries200Sleep10XP1 = expectTriesTimeout(200, 10);

/** performance.now deadline, throws with the label. */
export const untilThrowPerfDeadline5000Sleep10P1 = async (condition: UntilCondition, label: string) => {
  const deadline = performance.now() + 5000;
  while (!condition() && performance.now() < deadline) await Bun.sleep(10);
  if (!condition()) throw new Error(`timed out waiting for ${label}`);
};

/** A millisecond budget counted as ms / 10 sleeps of 10 ms. */
export const untilExpectMs3000Sleep10P1 = async (condition: UntilCondition, ms = 3000) => { for (let i = 0; i < ms / 10 && !condition(); i++) await Bun.sleep(10); expect(condition()).toBe(true); };
export const untilExpectLabelMs4000Sleep10P1 = async (condition: UntilCondition, label: string, ms = 4000) => { for (let i = 0; i < ms / 10 && !condition(); i++) await Bun.sleep(10); expect(condition(), label).toBe(true); };
export const untilExpectDiagnosticTries300Sleep10P1 = async (condition: UntilCondition, diagnostic?: () => string) => { for (let i = 0; i < 300 && !condition(); i++) await Bun.sleep(10); expect(condition(), diagnostic?.()).toBe(true); };
export const untilExpectDiagnosticMs6000Sleep10P1 = async (condition: UntilCondition, diagnostic?: () => string, ms = 6000) => { for (let i = 0; i < ms / 10 && !condition(); i++) await Bun.sleep(10); expect(condition(), diagnostic?.()).toBe(true); };
export async function untilExpectDiagnosticTries400Sleep5P1(condition: UntilCondition, diagnostic: () => string = () => "adapter barrier not reached") {
  for (let n = 0; n < 400 && !condition(); n++) await Bun.sleep(5);
  expect(condition(), diagnostic()).toBe(true);
}

/** Stops calling the async condition as soon as it holds, as the declaration it replaced did (the condition makes a request and assigns state, so a repeat call on success is observable). */
export async function untilReturnEarlyAsyncTries500Sleep10P1(condition: UntilAsyncCondition, label: string) {
  for (let attempt = 0; attempt < 500; attempt++) { if (await condition()) return; await Bun.sleep(10); }
  expect(await condition(), label).toBe(true);
}
