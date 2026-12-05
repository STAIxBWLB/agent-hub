// Types for the @staix/repo-tools check-docs fixtures, which the package ships as plain .mjs without declarations (#1938).
declare module "*/fixtures/check-docs/repository.mjs" {
  export function fixture(run: (root: string, stamp: string, git: (...args: string[]) => string) => void): void;
}
declare module "*/fixtures/check-docs/scenarios.mjs" {
  export function applyScenario(setup: string, root: string, stamp: string, git: (...args: string[]) => string): void;
}
