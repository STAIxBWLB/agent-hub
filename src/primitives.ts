import { createHash } from "node:crypto";

/**
 * Leaf of the import graph (#1830 S1): no import from this repository, so every light entry (#1778) may import it.
 * Share primitives here only when the local implementations have identical behavior.
 */
export const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

export const sha256Hex = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex");
export const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

export const asRecord = (value: unknown): Record<string, unknown> | undefined => isRecord(value) ? value : undefined;

export const recordOrEmpty = (value: unknown): Record<string, unknown> => isRecord(value) ? value : {};
