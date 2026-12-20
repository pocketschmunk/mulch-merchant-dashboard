import { CUSTOMER_TRACKING_POLICY, customerTrackingBrowser, customerTrackingScriptDescriptor } from './customer-tracking';
import type { CustomerTrackingBrowser, CustomerTrackingConsent, CustomerTrackingResult } from './customer-tracking';

export const blankShopperTrackingConsent = (): CustomerTrackingConsent => ({ policyVersion: CUSTOMER_TRACKING_POLICY,
  analytics: false, googleAnalytics: false, googleAds: false, browserTags: false, metaAds: false, adUserData: false, adPersonalization: false });
export type ShopperTrackingNotice = 'off' | 'loading' | 'active' | 'unavailable' | 'expired' | 'revoked' | 'revocation-unconfirmed';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ownedRuntimes = new WeakMap<Window, { storeId: string; runtime: CustomerTrackingBrowser }>();

/** This buyer-authorized endpoint identifies the original store, not a tracking publication.
 * Only the public script/consent endpoints can authorize current published tracking. */
export async function shopperTrackingStore(checkoutId: string, token: string, signal: AbortSignal, target: Window = window): Promise<string | null> {
  if (!UUID.test(checkoutId) || !/^[A-Za-z0-9_-]{16,512}$/.test(token)) return null;
  try {
    const response = await target.fetch(`/api/customer-presentation/checkouts/${checkoutId}`, { credentials: 'omit', cache: 'no-store',
      redirect: 'error', referrerPolicy: 'no-referrer', signal, headers: { Accept: 'application/json', 'X-Mulch-Checkout-Token': token } });
    if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) return null;
    const value: unknown = await response.json();
    return !signal.aborted && value && typeof value === 'object' && 'storeId' in value && typeof value.storeId === 'string' && UUID.test(value.storeId)
      ? value.storeId.toLowerCase() : null;
  } catch { return null; }
}

/** In-memory, exact-store controller. No provider calls, storage, payment work or raw error output.
 * Financial handlers only report facts; they never await this optional queue. Unknown outcomes
 * are not replayed. Facts consented while the script is loading retain their genuine IDs. */
export function createShopperTrackingConsent(storeId: string, target: Window, notify: (state: ShopperTrackingNotice) => void = () => {}) {
  let choices = blankShopperTrackingConsent(), revision = 0, disposed = false, ready = false;
  let runtime: CustomerTrackingBrowser | null = null, loading: Promise<CustomerTrackingBrowser> | null = null;
  let script: HTMLScriptElement | null = null, cancelLoad: (() => void) | null = null;
  let expiryTimer: number | null = null;
  let cartId: string | null = null, checkout: { id: string; token: string } | null = null;
  let attempt = false, paid = false, queue = Promise.resolve();
  const sent = new Set<string>(), acknowledged = new Set<string>();
  const say = (state: ShopperTrackingNotice) => { if (!disposed) { try { notify(state); } catch { /* Optional UI cannot affect checkout. */ } } };
  const current = (stamp: number) => !disposed && choices.analytics && stamp === revision;
  function load(): Promise<CustomerTrackingBrowser> {
    if (loading) return loading;
    loading = new Promise((resolve, reject) => {
      const known = ownedRuntimes.get(target), existing = customerTrackingBrowser(target);
      if (known?.storeId === storeId && existing === known.runtime) { runtime = known.runtime; resolve(runtime); return; }
      // A policy version alone cannot establish the store authority of a pre-existing global.
      if ((target as Window & { MulchTracking?: unknown }).MulchTracking) { reject(new Error('Unavailable')); return; }
      let descriptor: ReturnType<typeof customerTrackingScriptDescriptor>;
      try { descriptor = customerTrackingScriptDescriptor(storeId, target.location.origin); } catch { reject(new Error('Unavailable')); return; }
      script = target.document.createElement('script');
      script.src = descriptor.src; script.crossOrigin = descriptor.crossOrigin; script.referrerPolicy = descriptor.referrerPolicy; script.async = true;
      let settled = false;
      const finish = (value?: CustomerTrackingBrowser) => {
        if (settled) return; settled = true; target.clearTimeout(timer); cancelLoad = null;
        if (script) { script.onload = null; script.onerror = null; }
        if (value) { runtime = value; ownedRuntimes.set(target, { storeId, runtime: value }); resolve(value); }
        else { script?.remove(); reject(new Error('Unavailable')); }
      };
      const timer = target.setTimeout(() => finish(), 10000);
      cancelLoad = () => finish();
      script.onload = () => {
        const value = customerTrackingBrowser(target);
        if (!value || ['trackCart', 'trackCheckout', 'trackPaymentAttempt', 'trackVerifiedPayment'].some(key => typeof value[key as keyof CustomerTrackingBrowser] !== 'function')) finish();
        else finish(value);
      };
      script.onerror = () => finish();
      target.document.head.appendChild(script);
    });
    return loading;
  }
  function append(job: () => Promise<void>) {
    const stamp = revision;
    queue = queue.then(job).catch(() => { if (current(stamp)) say('unavailable'); });
  }
  async function flush(stamp: number) {
    if (!current(stamp) || !ready || !runtime) return;
    const client = runtime;
    const once = async (key: string, send: () => Promise<CustomerTrackingResult>) => {
      if (!current(stamp)) return false;
      if (sent.has(key)) return acknowledged.has(key);
      sent.add(key); // Reserve before sending; a rejected/lost response is never assumed safe to replay.
      const result = await send();
      if (!current(stamp)) return false;
      if (result.recorded === true || result.duplicate === true) { acknowledged.add(key); return true; }
      say('unavailable'); return false;
    };
    if (cartId) { const id = cartId; if (!await once(`cart:${id}`, () => client.trackCart(id))) return; }
    if (!current(stamp) || !checkout) return;
    const buyer = checkout;
    if (!await once(`checkout:${buyer.id}`, () => client.trackCheckout(buyer.id, buyer.token))) return;
    if (!current(stamp) || checkout?.id !== buyer.id) return;
    if (attempt && !await once(`attempt:${buyer.id}`, () => client.trackPaymentAttempt(buyer.id, buyer.token))) return;
    if (paid) await once(`paid:${buyer.id}`, () => client.trackVerifiedPayment(buyer.id, buyer.token));
  }
  const schedule = () => { const stamp = revision; if (choices.analytics) append(() => flush(stamp)); };
  function consent(value: CustomerTrackingConsent): void {
    if (disposed) return;
    if (value.policyVersion !== CUSTOMER_TRACKING_POLICY || Object.keys(blankShopperTrackingConsent()).some(key => key !== 'policyVersion' && typeof value[key as keyof CustomerTrackingConsent] !== 'boolean')
      || value.googleAds && !value.adUserData || value.adPersonalization && !value.adUserData) { say('unavailable'); return; }
    if (value.analytics && JSON.stringify(value) === JSON.stringify(choices)) return;
    const previous = runtime;
    choices = { ...value }; const stamp = ++revision; ready = false; attempt = false; paid = false;
    if (expiryTimer !== null) target.clearTimeout(expiryTimer); expiryTimer = null;
    sent.clear(); acknowledged.clear();
    if (!value.analytics) {
      say('revoked');
      // Runtime revocation synchronously denies provider purposes before its network response.
      try { void previous?.revoke().then(result => { if (!disposed && stamp === revision && !result.revoked) say('revocation-unconfirmed'); })
        .catch(() => { if (!disposed && stamp === revision) say('revocation-unconfirmed'); }); } catch { say('revocation-unconfirmed'); }
      return;
    }
    say('loading');
    let revoking: Promise<unknown> = Promise.resolve();
    try { if (previous) revoking = previous.revoke(); } catch { say('unavailable'); return; }
    // Attach a handler now even if a preceding optional request is still in flight.
    const revoked = revoking.then(() => true, () => false);
    append(async () => {
      if (!await revoked) { if (current(stamp)) say('unavailable'); return; }
      if (!current(stamp)) return;
      const client = await load();
      if (!current(stamp)) return;
      const result = await client.setConsent({ ...value });
      if (!current(stamp)) return;
      if (!result.sessionId || result.revoked) { say('unavailable'); return; }
      const expiresAt = (result as { expiresAt?: unknown }).expiresAt;
      const remaining = typeof expiresAt === 'string' ? Date.parse(expiresAt) - Date.now() : 86400000;
      if (!Number.isFinite(remaining) || remaining <= 0) { choices = blankShopperTrackingConsent(); say('expired'); void client.revoke().catch(() => {}); return; }
      expiryTimer = target.setTimeout(() => {
        if (!current(stamp)) return;
        revision++; ready = false; choices = blankShopperTrackingConsent(); attempt = false; paid = false;
        sent.clear(); acknowledged.clear(); expiryTimer = null; say('expired');
        try { void client.revoke().catch(() => {}); } catch { /* Expiry already stops local collection. */ }
      }, Math.min(remaining, 86400000));
      ready = true; say('active'); await flush(stamp);
    });
  }
  return {
    consent,
    cart(id: string) { if (!disposed && UUID.test(id)) { cartId = id; schedule(); } },
    checkout(id: string, token: string) {
      if (!disposed && UUID.test(id) && /^[A-Za-z0-9_-]{16,512}$/.test(token)) {
        if (checkout?.id !== id) { attempt = false; paid = false; }
        checkout = { id, token }; schedule();
      }
    },
    paymentAttempt(id: string) { if (!disposed && choices.analytics && checkout?.id === id) { attempt = true; schedule(); } },
    verifiedPayment(id: string) { if (!disposed && choices.analytics && checkout?.id === id) { paid = true; schedule(); } },
    dispose() {
      if (disposed) return; disposed = true; revision++; choices = blankShopperTrackingConsent(); ready = false;
      cartId = null; checkout = null; attempt = false; paid = false; sent.clear(); acknowledged.clear(); cancelLoad?.(); script?.remove();
      if (expiryTimer !== null) target.clearTimeout(expiryTimer); expiryTimer = null;
      try { void runtime?.revoke().catch(() => {}); } catch { /* Financial scope cleanup must always proceed. */ }
    },
    settled: () => queue,
  };
}
export type ShopperTrackingController = ReturnType<typeof createShopperTrackingConsent>;
