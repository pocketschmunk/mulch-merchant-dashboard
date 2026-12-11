import type { Requester } from './api';
import { ApiError, storePath } from './api';
import { createShopperApi, ShopperError } from './shopper-checkout';
import type { ShopperApi } from './shopper-checkout';

export const CHECKOUT_DOMAIN_BUYER_POLICY = 'mulch-domain-checkout-2026-12-10';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const validDate = (value: unknown) => value === null || (typeof value === 'string' && Number.isFinite(Date.parse(value)));
const invalid = () => new ApiError(503, 'checkout_domain_snapshot_invalid', 'The checkout domain snapshot could not be verified. No live domain is confirmed.');
export type CheckoutDomain = {
  id: string; hostname: string; state: 'pending' | 'verified' | 'blocked' | 'disabled'; verified: boolean; available: boolean; issue: string | null;
  instructions: { ownership: { type: 'TXT'; name: string; value: string }; routing: { type: 'CNAME'; name: string; value: string };
    removeAAAA: true; proxyMode: 'DNS only'; caaAuthorities: string[]; message: string };
  lastCheckedAt: string | null; verificationExpiresAt: string | null;
  ssl: { healthy: boolean; validFrom: string | null; expiresAt: string | null }; checkoutUrl: string | null;
};
export type CheckoutDomainsStatus = { storeId: string; sourceImplemented: boolean; nativeVerified: boolean; configured: boolean;
  schemaReady: boolean; domain: CheckoutDomain | null; available: boolean; registrationApproved: boolean; message: string };
export function checkoutDomainIsCurrent(status: CheckoutDomainsStatus | null, now = Date.now()): boolean {
  const domain = status?.domain;
  return !!status?.configured && status.schemaReady && status.available === true && status.nativeVerified === true
    && domain?.state === 'verified' && domain.verified === true && domain.available === true && domain.ssl.healthy === true
    && !!domain.verificationExpiresAt && Date.parse(domain.verificationExpiresAt) > now
    && !!domain.ssl.expiresAt && Date.parse(domain.ssl.expiresAt) >= Date.parse(domain.verificationExpiresAt);
}
export function parseCheckoutDomainsStatus(value: unknown, storeId: string): CheckoutDomainsStatus {
  if (!UUID.test(storeId) || !record(value) || value.storeId !== storeId || !['sourceImplemented', 'nativeVerified', 'configured', 'schemaReady', 'available', 'registrationApproved'].every(key => typeof value[key] === 'boolean')) throw invalid();
  let domain: CheckoutDomain | null = null;
  if (value.domain !== null) {
    const d = value.domain;
    if (!record(d) || typeof d.id !== 'string' || !UUID.test(d.id) || typeof d.hostname !== 'string' || !HOST.test(d.hostname)
      || !['pending', 'verified', 'blocked', 'disabled'].includes(String(d.state)) || typeof d.verified !== 'boolean' || typeof d.available !== 'boolean'
      || !(d.issue === null || (typeof d.issue === 'string' && /^[a-z_]{1,60}$/.test(d.issue)))
      || !validDate(d.lastCheckedAt) || !validDate(d.verificationExpiresAt) || !record(d.ssl) || typeof d.ssl.healthy !== 'boolean'
      || !validDate(d.ssl.validFrom) || !validDate(d.ssl.expiresAt) || !record(d.instructions)) throw invalid();
    const i = d.instructions;
    if (!record(i.ownership) || i.ownership.type !== 'TXT' || i.ownership.name !== `_mulch-checkout.${d.hostname}`
      || typeof i.ownership.value !== 'string' || !new RegExp(`^mulch-checkout-v1=${d.id}:[A-Za-z0-9_-]{43}$`).test(i.ownership.value)
      || !record(i.routing) || i.routing.type !== 'CNAME' || i.routing.name !== d.hostname || typeof i.routing.value !== 'string'
      || !/^[a-z0-9][a-z0-9-]*\.onrender\.com$/.test(i.routing.value) || i.removeAAAA !== true || i.proxyMode !== 'DNS only') throw invalid();
    if (d.checkoutUrl !== null && d.checkoutUrl !== `https://${d.hostname}/checkout`) throw invalid();
    domain = { id: d.id, hostname: d.hostname, state: d.state as CheckoutDomain['state'], verified: d.verified, available: d.available,
      issue: d.issue as string | null, lastCheckedAt: d.lastCheckedAt as string | null, verificationExpiresAt: d.verificationExpiresAt as string | null,
      ssl: { healthy: d.ssl.healthy, validFrom: d.ssl.validFrom as string | null, expiresAt: d.ssl.expiresAt as string | null }, checkoutUrl: d.checkoutUrl as string | null,
      instructions: { ownership: { type: 'TXT', name: i.ownership.name as string, value: i.ownership.value },
        routing: { type: 'CNAME', name: d.hostname, value: i.routing.value }, removeAAAA: true, proxyMode: 'DNS only',
        caaAuthorities: ['letsencrypt.org', 'pki.goog'], message: 'Keep the TXT ownership record and point this dedicated subdomain to the exact Render CNAME. Remove AAAA records and use DNS-only mode. Do not change your Shopify storefront domain.' } };
  }
  const result: CheckoutDomainsStatus = { storeId, sourceImplemented: value.sourceImplemented as boolean, nativeVerified: value.nativeVerified as boolean,
    configured: value.configured as boolean, schemaReady: value.schemaReady as boolean, available: value.available as boolean,
    registrationApproved: value.registrationApproved as boolean, domain,
    message: !value.schemaReady ? 'Checkout domain schema is not installed.' : !value.configured ? 'Checkout domain verification providers are not configured.'
      : !domain ? 'No custom domain has been supplied or claimed.' : 'Verification is bounded and must be refreshed after DNS or certificate changes.' };
  if ((result.available || result.nativeVerified || domain?.verified || domain?.available || domain?.ssl.healthy)
    && (!result.configured || !result.schemaReady || !domain || domain.state !== 'verified' || !domain.verificationExpiresAt || !domain.ssl.expiresAt)) throw invalid();
  return result;
}
export async function loadCheckoutDomains(api: Requester, storeId: string): Promise<CheckoutDomainsStatus> {
  return parseCheckoutDomainsStatus(await api(storePath(storeId, 'checkout-domain')), storeId);
}
export async function mutateCheckoutDomains(api: Requester, storeId: string, csrf: string, action: 'claim' | 'verify' | 'disable', hostname?: string): Promise<CheckoutDomainsStatus> {
  if (!csrf || !UUID.test(storeId) || !['claim', 'verify', 'disable'].includes(action)) throw invalid();
  if (action === 'claim' && (!hostname || !HOST.test(hostname))) throw new ApiError(400, 'invalid_checkout_domain', 'Enter a plain dedicated checkout hostname.');
  const body = action === 'claim' ? { hostname, confirmed: true } : action === 'disable' ? { confirmed: true } : {};
  return parseCheckoutDomainsStatus(await api(storePath(storeId, `checkout-domain/${action}`), { method: 'POST', csrf, body }), storeId);
}

/** Parent can pass this as <ShopperCheckoutPage api={...}> on a verified custom
 * host. All existing cart/summary/exact-money/token validators stay unchanged.
 * The parent must obtain explicit buyer consent before create; default is deny.
 * There is no credential storage, direct provider call or payment activation.
 */
export function createCheckoutDomainShopperApi({ fetcher = fetch, origin = window.location.origin,
  isBuyerConsentAccepted = () => false }: { fetcher?: typeof fetch; origin?: string; isBuyerConsentAccepted?: () => boolean } = {}): ShopperApi {
  let url: URL; try { url = new URL(origin); } catch { throw invalid(); }
  if (url.protocol !== 'https:' || url.origin !== origin || url.port || !HOST.test(url.hostname)) throw invalid();
  const adapter: typeof fetch = async (input, init) => {
    if (typeof input !== 'string') throw invalid();
    const store = /^\/api\/shopper\/stores\/([^/]+)(\/checkouts)?$/.exec(input);
    const checkout = /^\/api\/shopper\/checkouts\/([^/]+)(\/pay)?$/.exec(input);
    if (store) {
      if (!UUID.test(store[1])) throw invalid();
      if (!store[2]) {
        const response = await fetcher('/api/checkout-domain/store', init);
        if (response.ok) {
          const value: unknown = await response.clone().json();
          if (!record(value) || value.storeId !== store[1] || value.hostname !== url.hostname || value.buyerPolicyVersion !== CHECKOUT_DOMAIN_BUYER_POLICY) throw invalid();
        }
        return response;
      }
      if (isBuyerConsentAccepted() !== true) throw new ShopperError('Explicit buyer checkout consent is required before preparing this checkout.');
      if (typeof init?.body !== 'string') throw invalid();
      return fetcher('/api/checkout-domain/checkouts', { ...init, body: JSON.stringify({ checkout: JSON.parse(init.body),
        consent: { accepted: true, policyVersion: CHECKOUT_DOMAIN_BUYER_POLICY } }) });
    }
    if (checkout && UUID.test(checkout[1])) return fetcher(`/api/checkout-domain/checkouts/${checkout[1]}${checkout[2] || ''}`, init);
    throw invalid();
  };
  return createShopperApi(adapter, origin);
}
