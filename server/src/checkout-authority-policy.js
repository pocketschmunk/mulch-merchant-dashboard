/** Fixed shared one-minute budget for complete native catalog/Whop review,
 * including repeated freshness checks. Provider per-request timeouts are unchanged;
 * current entitlements, paid_until and verification expiry can only shorten it.
 * No environment, caller, store or user override grants a longer authority lease.
 */
export const NATIVE_CHECKOUT_AUTHORITY_MS = 60000;
