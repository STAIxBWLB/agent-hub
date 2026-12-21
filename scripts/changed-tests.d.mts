export function changedFiles(base?: string, root?: string): string[];
export function selectTests(
  changed: string[],
  root?: string,
  explain?: (message: string) => void,
): "ALL" | string[];
