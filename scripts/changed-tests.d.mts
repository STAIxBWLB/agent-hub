export function changedFiles(base?: string, root?: string): string[];
export function selectTests(changed: string[], root?: string, reasons?: string[]): "ALL" | string[];
export function resolveSpecifier(fromFile: string, specifier: string, root?: string): string[];
export function closure(entry: string, importers: Map<string, string[]>, root?: string, unbounded?: Set<string>): { tests: string[]; reason: string | null };
