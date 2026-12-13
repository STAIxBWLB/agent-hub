/** Positive existence evidence for this live scan only. A directory or a pattern needs Git's own match list. */
export function trackedLiteralHits(paths: Iterable<string>, read: (batch: string[]) => string[]): Set<string> {
  const hits = new Set<string>();
  const batch = new Set<string>();
  let bytes = 0;
  const flush = () => {
    if (!batch.size) return;
    for (const name of read([...batch])) if (batch.has(name)) hits.add(name);
    batch.clear();
    bytes = 0;
  };
  for (const path of paths) {
    // A replacement character in decoded Git output cannot prove a byte-for-byte match.
    if (path.startsWith(":") || path.endsWith("/") || /[*?\[�]/.test(path) || hits.has(path) || batch.has(path)) continue;
    const size = Buffer.byteLength(path) + 1;
    if (batch.size >= 128 || bytes + size > 16 * 1024) flush();
    batch.add(path);
    bytes += size;
  }
  flush();
  return hits;
}
