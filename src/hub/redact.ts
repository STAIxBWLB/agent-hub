/**
 * #1409: one bounded, single-line diagnostic for a message that may be shown to a peer or written to hub.log. A failed git push, a
 * subprocess error or a JSON body can carry a credential, so URL userinfo, token shapes, an Authorization header (any scheme, including a
 * Basic base64 pair) and quoted or bare key assignments are replaced before the text leaves its code path. Callers pass their own cap.
 */
export function screenDiagnosticText(text: string, cap: number): string {
  const screened = text
    .replace(/[\u0000-\u001f\u007f]+/gu, " ")
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/giu, "$1redacted@")
    .replace(/\b(?:gh[pousr]_|github_pat_|sk-|xox[abprs]-)[A-Za-z0-9_-]{8,}/gu, "redacted")
    // #1409 round 3: the key may be quoted (`"Authorization": "opaque"`), the value may be a quoted string, and it may carry a scheme with a
    // credential that is not a token shape (an opaque session value). The whole value goes, up to the field end.
    .replace(/\b(["']?(?:proxy-)?authorization["']?\s*[:=]\s*)(?:(?:basic|bearer|digest|negotiate|ntlm|apikey)\s+)?("[^"]*"|'[^']*'|[^\s,;}]+)/giu, "$1redacted")
    .replace(/\b(basic|bearer|digest|negotiate|ntlm|apikey)\s+(?:[A-Za-z0-9._~+/=-]{6,}|"[^"]*"|'[^']*')/giu, "$1 redacted")
    .replace(/(["']?(?:token|api[_-]?key|apikey|password|passwd|pwd|secret|client[_-]?secret|(?:proxy-)?authorization)["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s"',;}]+)/giu, "$1redacted")
    .replace(/\s+/gu, " ")
    .trim();
  return screened.length > cap ? screened.slice(0, cap) : screened;
}
