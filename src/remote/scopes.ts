/**
 * This server advertises two coarse scopes rather than Loyverse's nineteen.
 *
 * A merchant connecting from a phone almost always wants to ask questions, not
 * refund receipts, and asking them to reason about RECEIPTS_WRITE against
 * ITEMS_WRITE is a worse consent screen than "read" against "read and write".
 * The mapping below is the only place the two vocabularies meet.
 */

export const READ_SCOPE = "loyverse:read";
export const WRITE_SCOPE = "loyverse:write";

export const SUPPORTED_SCOPES = [READ_SCOPE, WRITE_SCOPE] as const;

/** Every Loyverse permission our read-only tools need. */
const LOYVERSE_READ = [
  "MERCHANT_READ",
  "STORES_READ",
  "EMPLOYEES_READ",
  "SHIFTS_READ",
  "POS_DEVICES_READ",
  "PAYMENT_TYPES_READ",
  "SUPPLIERS_READ",
  "ITEMS_READ",
  "INVENTORY_READ",
  "CUSTOMERS_READ",
  "RECEIPTS_READ",
  "TAXES_READ",
];

/** The additional permissions the write tools need. */
const LOYVERSE_WRITE = [
  "ITEMS_WRITE",
  "INVENTORY_WRITE",
  "CUSTOMERS_WRITE",
  "RECEIPTS_WRITE",
  "SUPPLIERS_WRITE",
  "TAXES_WRITE",
  "POS_DEVICES_WRITE",
];

/** Translate the scopes granted to us into the ones we ask Loyverse for. */
export function toLoyverseScopes(scopes: string[]): string[] {
  const wanted = new Set(LOYVERSE_READ);
  if (scopes.includes(WRITE_SCOPE)) {
    for (const scope of LOYVERSE_WRITE) wanted.add(scope);
  }
  return [...wanted];
}

/** Default when a client asks for nothing in particular. Read only, deliberately. */
export function normaliseScopes(requested: string[] | undefined): string[] {
  if (!requested || requested.length === 0) return [READ_SCOPE];
  const granted = requested.filter((s): s is string =>
    (SUPPORTED_SCOPES as readonly string[]).includes(s),
  );
  // Write implies read; a token carrying only write would fail every read tool.
  if (granted.includes(WRITE_SCOPE) && !granted.includes(READ_SCOPE)) granted.push(READ_SCOPE);
  return granted.length > 0 ? granted : [READ_SCOPE];
}

export function canWrite(scopes: string[]): boolean {
  return scopes.includes(WRITE_SCOPE);
}
