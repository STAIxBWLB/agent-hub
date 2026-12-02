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

export const untilExpectTries300Sleep10P1 = async (condition: () => boolean) => { for (let i = 0; i < 300 && !condition(); i++) await Bun.sleep(10); expect(condition()).toBe(true); };

export async function untilExpectDeadline3000Sleep5P1(check: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!check() && Date.now() < deadline) await Bun.sleep(5);
  expect(check()).toBe(true);
}

export async function untilExpectTries500Sleep10P1V2(condition: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 500 && !condition(); attempt++) await Bun.sleep(10);
  expect(condition(), label).toBe(true);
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

export const untilExpectTries500Sleep10P1V3 = async (condition: () => boolean, what: string) => { for (let i = 0; i < 500 && !condition(); i++) await Bun.sleep(10); expect(condition(), what).toBe(true); };

export async function untilExpectTries100Sleep1P1(condition: () => boolean) { for (let i = 0; i < 100 && !condition(); i++) await Bun.sleep(1); expect(condition()).toBe(true); }

export const untilThrowTries400Sleep10P1 = async (cond: () => boolean, what = "condition") => { for (let i = 0; i < 400 && !cond(); i++) await Bun.sleep(10); if (!cond()) throw new Error(`timed out waiting for ${what}`); };

export async function untilExpectTries500Sleep10P1V4(condition: () => boolean, name: string) {
  for (let attempt = 0; attempt < 500 && !condition(); attempt++) await Bun.sleep(10);
  expect(condition(), name).toBe(true);
}

export const untilThrowLoopSleep20P1 = async (condition: () => boolean, label: string, attempts = 300) => { for (let i = 0; i < attempts && !condition(); i++) await Bun.sleep(20); if (!condition()) throw new Error(`timed out waiting for ${label}`); };

export const untilExpectTries300Sleep10P1V2 = async (check: () => boolean) => { for (let i = 0; i < 300 && !check(); i++) await Bun.sleep(10); expect(check()).toBe(true); };

export const untilExpectTries200SleepXP1 = async (cond: () => boolean) => {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(cond()).toBe(true);
};

export async function untilExpectTries400Sleep5P1V2(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 400 && !condition(); attempt++) await Bun.sleep(5);
  expect(condition()).toBe(true);
}

export const untilExpectTries300Sleep10P1V3 = async (f: () => boolean) => { for (let i = 0; i < 300 && !f(); i++) await Bun.sleep(10); expect(f()).toBe(true); };

export const untilExpectTries300Sleep10P1V4 = async (ok: () => boolean) => { for (let i = 0; i < 300 && !ok(); i++) await Bun.sleep(10); expect(ok()).toBe(true); };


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
