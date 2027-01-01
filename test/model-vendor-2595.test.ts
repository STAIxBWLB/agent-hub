import { expect, test } from "bun:test";
import { assertDefinitionCoherence, assertNativeCapabilityScope, definitionOf, modelVendorOf } from "../src/adapters/registry.ts";

test("#2595 a peer id or a recorded name maps to the vendor its adapter declares", () => {
  const names = ["codex", "openai", "gpt-5", "GPT", "claude-arev-runner", "Anthropic", "kimi", "qwen3-coder", "qwen3.5"];
  expect(names.map(modelVendorOf)).toEqual(["openai", "openai", "openai", "openai", "anthropic", "anthropic", "moonshot", "alibaba", "alibaba"]);
  expect(["pi", "local", "jcode", "agy", "someone", ""].map(modelVendorOf)).toEqual(Array(6).fill(undefined));
});

test("#2595 vendors are lowercase names", () => {
  const qwen = definitionOf("qwen")!;
  const declare = (modelVendors: unknown) => ({ ...qwen, modelVendors }) as typeof qwen;
  expect(() => assertDefinitionCoherence(declare(["alibaba"]))).not.toThrow();
  for (const bad of [[], "alibaba", ["Alibaba"], [1]]) expect(() => assertDefinitionCoherence(declare(bad))).toThrow("modelVendors");
});
