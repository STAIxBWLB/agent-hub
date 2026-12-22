/** GitHub owner/repository slugs are case-insensitive. Missing identities never match. */
export function sameReceiptRepo(left: string | undefined, right: string | undefined): boolean {
  return typeof left === "string" && typeof right === "string" && left.toLowerCase() === right.toLowerCase();
}
