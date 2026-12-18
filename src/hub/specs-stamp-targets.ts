/** Preview and instructed execution must agree on exactly the same literal operands. */
export function stampTargets(targets: readonly string[]): boolean {
  return targets.length > 0 && targets.length <= 32 && new Set(targets).size === targets.length
    && targets.every(target => /^[A-Za-z0-9][A-Za-z0-9._/-]{0,255}$/.test(target) && !target.includes(".."));
}
