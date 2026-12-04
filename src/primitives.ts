/**
 * Leaf of the import graph (#1830 S1): no import from this repository, so every light entry (#1778) may import it.
 * Shared type guards live here. Add one only when every local copy of it is the same function.
 */
export const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
