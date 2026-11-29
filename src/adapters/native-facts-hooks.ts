import { AGY_FACTS_HOOK } from "./agy/hooks.ts";
import { KIMI_TUI_FACTS_HOOK } from "./kimi-tui-facts.ts";
import type { NativeFactsPort } from "./registry-types.ts";

export const NATIVE_FACTS_HOOKS = Object.freeze({
  agy: AGY_FACTS_HOOK,
  kimi: KIMI_TUI_FACTS_HOOK,
});

export function nativeFactsHook(peer: string): NativeFactsPort | undefined {
  return Object.hasOwn(NATIVE_FACTS_HOOKS, peer) ? NATIVE_FACTS_HOOKS[peer as keyof typeof NATIVE_FACTS_HOOKS] : undefined;
}
