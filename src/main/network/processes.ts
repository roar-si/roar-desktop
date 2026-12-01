/**
 * Address spelling shared by flow and packet correlation. Process attribution
 * itself is the network engine's (`internal/procattr`): it attributes every
 * flow it serves, in transparent and proxy mode alike.
 */

/** IPv4-mapped IPv6 addresses name the same socket as their IPv4 spelling. */
export function normalizeAddress(address: string): string {
  const value = address.trim().toLowerCase()
  return value.startsWith('::ffff:') ? value.slice(7) : value
}
