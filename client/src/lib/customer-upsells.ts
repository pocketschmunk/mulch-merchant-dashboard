import { cleanShopperBilling } from './shopper-checkout';
import type { ShopperBilling, ShopperCheckout, ShopperRead } from './shopper-checkout';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
export const CUSTOMER_UPSELLS_CONSENT_VERSION = 'mulch-extra-purchase-v1';
export type CustomerOfferRoute = { kind: 'checkouts' | 'cancellation-intents' | 'acceptances'; id: string };
export type CustomerOffer = { offerId: string; title: string; description: string; savedCardMayBeRequested?: boolean; terms: { unitPriceMinor?: string; quantity?: number; discountPercent: number } };
export type CustomerAcceptanceState = 'preparing' | 'prepared' | 'submitting' | 'pending' | 'unknown' | 'review' | 'failed' | 'succeeded';
export type CustomerAcceptance = {
  acceptance: { id: string; kind: 'post_purchase' | 'retention'; state: CustomerAcceptanceState; offerId: string; expiresAt: string; consentVersion: typeof CUSTOMER_UPSELLS_CONSENT_VERSION };
  token: string; requiresExplicitAcceptance: true; trueOneClick: boolean; externallyVerified: false;
  paymentMode?: 'confirmation_token' | 'saved_card' | 'none'; savedMethodAuthorizationVerified?: boolean; requiresGenuineBuyerSignIn?: boolean; localControlled?: boolean;
  checkout?: ShopperRead; billing?: ShopperBilling; checkoutUrl?: string; terms?: string; discountPercent?: number;
  requiresBuyerConfirmationToken?: boolean; message?: string; order?: { state: string };
  retentionTermsHash?: string;
  retentionPricing?: { goodsMinor: string; shippingMinor: string; taxMinor: string; grossMinor: string; discountMinor: string; taxMode: 'inclusive' | 'exclusive' };
};
export class CustomerOfferError extends Error { constructor(message: string) { super(message); this.name = 'CustomerOfferError'; } }
const invalid = () => new CustomerOfferError('This offer could not be verified. Do not submit another payment or discount.');
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const plain = (v: unknown, max = 500): v is string => typeof v === 'string' && v.length <= max && !/[\u0000-\u001f\u007f<>]/.test(v);
const cents = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const expiry = (v: unknown): v is string => typeof v === 'string' && Number.isFinite(Date.parse(v));
const states = ['preparing', 'prepared', 'submitting', 'pending', 'unknown', 'review', 'failed', 'succeeded'];
export function parseCustomerOfferRoute(path: string): CustomerOfferRoute | null {
  const match = /^\/customer-offers\/(checkouts|cancellation-intents|acceptances)\/([^/]+)$/.exec(path);
  return match && UUID.test(match[2]) ? { kind: match[1] as CustomerOfferRoute['kind'], id: match[2].toLowerCase() } : null;
}
export function parseCustomerOfferToken(fragment: string): string {
  const match = /^#token=([A-Za-z0-9_-]{43})$/.exec(fragment);
  if (!match) throw invalid(); return match[1];
}
function checkout(value: unknown): ShopperRead {
  if (!record(value) || !['prepared', 'pending', 'unknown', 'review', 'failed', 'succeeded'].includes(String(value.status)) || !record(value.checkout)) throw invalid();
  const c = value.checkout;
  if (typeof c.id !== 'string' || !UUID.test(c.id) || !plain(c.storeName, 200) || c.currency !== 'usd'
    || typeof c.paymentAccountId !== 'string' || !/^biz_[A-Za-z0-9]+$/.test(c.paymentAccountId)
    || !['grossMinor', 'subtotalMinor', 'shippingMinor', 'taxMinor', 'discountMinor'].every(k => cents(c[k])) || Number(c.grossMinor) <= 0
    || !expiry(c.expiresAt) || !Array.isArray(c.items) || c.items.length !== 1) throw invalid();
  const item = c.items[0];
  if (!record(item) || typeof item.variantId !== 'string' || !/^gid:\/\/shopify\/ProductVariant\/[1-9][0-9]{0,19}$/.test(item.variantId)
    || !Number.isInteger(item.quantity) || Number(item.quantity) < 1 || Number(item.quantity) > 20 || !plain(item.title, 300)
    || !cents(item.unitPriceMinor) || !cents(item.lineTotalMinor) || (value.clientSecret !== undefined && !plain(value.clientSecret, 4096))) throw invalid();
  return { checkout: c as unknown as ShopperCheckout, status: value.status as ShopperRead['status'],
    ...(typeof value.clientSecret === 'string' ? { clientSecret: value.clientSecret } : {}) };
}
export function validateCustomerAcceptance(value: unknown, origin: string, expectedId?: string, expectedToken?: string): CustomerAcceptance {
  if (!record(value) || !record(value.acceptance)) throw invalid();
  const a = value.acceptance;
  const saved = a.kind === 'post_purchase' && value.paymentMode === 'saved_card';
  if (typeof a.id !== 'string' || !UUID.test(a.id) || expectedId && a.id !== expectedId || typeof a.offerId !== 'string' || !UUID.test(a.offerId)
    || !['post_purchase', 'retention'].includes(String(a.kind)) || !states.includes(String(a.state)) || !expiry(a.expiresAt)
    || a.consentVersion !== CUSTOMER_UPSELLS_CONSENT_VERSION || typeof value.token !== 'string' || !TOKEN.test(value.token)
    || expectedToken && value.token !== expectedToken || value.requiresExplicitAcceptance !== true || value.trueOneClick !== saved || value.externallyVerified !== false
    || saved && (value.savedMethodAuthorizationVerified !== true || value.requiresGenuineBuyerSignIn !== true || value.requiresBuyerConfirmationToken !== false)
    || value.paymentMode !== undefined && !['confirmation_token', 'saved_card', 'none'].includes(String(value.paymentMode))) throw invalid();
  const result = { acceptance: a, token: value.token, requiresExplicitAcceptance: true, trueOneClick: saved, externallyVerified: false,
    paymentMode: saved ? 'saved_card' : a.kind === 'post_purchase' ? 'confirmation_token' : 'none',
    savedMethodAuthorizationVerified: saved, requiresGenuineBuyerSignIn: value.requiresGenuineBuyerSignIn === true, localControlled: value.localControlled === true } as CustomerAcceptance;
  if (a.kind === 'post_purchase' && a.state !== 'preparing') {
    result.checkout = checkout(value.checkout);
    if ((!saved && (!record(value.billing) || !record(value.billing.address) || value.requiresBuyerConfirmationToken !== true))
      || saved && value.billing !== undefined || typeof value.checkoutUrl !== 'string') throw invalid();
    try {
      if (!saved) result.billing = cleanShopperBilling(value.billing as unknown as ShopperBilling);
      const url = new URL(value.checkoutUrl);
      if (url.origin !== origin || url.username || url.password || url.search || url.pathname !== `/customer-offers/acceptances/${a.id}`
        || parseCustomerOfferToken(url.hash) !== value.token) throw invalid();
      result.checkoutUrl = url.href;
    } catch { throw invalid(); }
    result.requiresBuyerConfirmationToken = !saved;
  } else if (a.kind === 'retention' && a.state !== 'preparing') {
    if (!plain(value.terms, 2000) || !value.terms || !Number.isInteger(value.discountPercent) || Number(value.discountPercent) < 1 || Number(value.discountPercent) > 90) throw invalid();
    result.terms = value.terms; result.discountPercent = Number(value.discountPercent);
    if (value.localControlled === true) {
      const pricing = value.retentionPricing;
      if (typeof value.retentionTermsHash !== 'string' || !/^[a-f0-9]{64}$/.test(value.retentionTermsHash) || !record(pricing)
        || !['goodsMinor', 'shippingMinor', 'taxMinor', 'grossMinor', 'discountMinor'].every(k => typeof pricing[k] === 'string'
          && /^(0|[1-9][0-9]{0,15})$/.test(String(pricing[k])) && BigInt(String(pricing[k])) <= BigInt(Number.MAX_SAFE_INTEGER))
        || !['inclusive', 'exclusive'].includes(String(pricing.taxMode)) || BigInt(String(pricing.grossMinor)) <= 0n
        || BigInt(String(pricing.grossMinor)) !== BigInt(String(pricing.goodsMinor)) + BigInt(String(pricing.shippingMinor))
          + (pricing.taxMode === 'exclusive' ? BigInt(String(pricing.taxMinor)) : 0n)) throw invalid();
      result.retentionTermsHash = value.retentionTermsHash;
      result.retentionPricing = pricing as CustomerAcceptance['retentionPricing'];
    }
  }
  if (plain(value.message, 1000)) result.message = value.message;
  if (record(value.order) && plain(value.order.state, 50)) result.order = { state: value.order.state };
  return result;
}
export function customerAcceptanceCanSubmit(value: CustomerAcceptance, now = Date.now()): boolean {
  return value.acceptance.state === 'prepared' && Date.parse(value.acceptance.expiresAt) > now
    && (value.acceptance.kind === 'retention' || !!value.checkout && value.checkout.status === 'prepared' && Date.parse(value.checkout.checkout.expiresAt) > now);
}
export function createCustomerOffersApi(fetcher: typeof fetch = fetch, origin = window.location.origin) {
  const id = (v: string) => { if (!UUID.test(v)) throw invalid(); return v.toLowerCase(); };
  let customerCsrf = '';
  async function request(path: string, token: string, tokenHeader: string, body?: unknown, signedIn = false): Promise<unknown> {
    if (!TOKEN.test(token)) throw invalid();
    if (body !== undefined && signedIn && !TOKEN.test(customerCsrf)) throw invalid();
    const response = await fetcher(path, { method: body === undefined ? 'GET' : 'POST', credentials: signedIn ? 'same-origin' : 'omit', cache: 'no-store', redirect: 'error',
      referrerPolicy: 'no-referrer', headers: { Accept: 'application/json', [tokenHeader]: token, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(body !== undefined && signedIn ? { 'X-Mulch-Customer-CSRF': customerCsrf } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    if (!response.ok) throw new CustomerOfferError('This offer is unavailable or requires merchant review. Do not submit another payment or discount.');
    if (!response.headers.get('content-type')?.includes('application/json')) throw invalid(); return response.json();
  }
  const header = (route: CustomerOfferRoute) => route.kind === 'checkouts' ? 'X-Mulch-Checkout-Token' : 'X-Mulch-Customer-Token';
  async function session(route: CustomerOfferRoute, token: string) {
    customerCsrf = '';
    const data = await request(`/api/customer-upsells/${route.kind}/${id(route.id)}/customer-session`, token,
      route.kind === 'acceptances' ? 'X-Mulch-Upsell-Token' : header(route), undefined, true);
    if (!record(data) || data.authenticated !== true || typeof data.csrfToken !== 'string' || !TOKEN.test(data.csrfToken)
      || !expiry(data.expiresAt) || Date.parse(data.expiresAt) <= Date.now()) throw invalid();
    customerCsrf = data.csrfToken;
  }
  return {
    async list(route: CustomerOfferRoute, token: string): Promise<CustomerOffer[]> {
      if (route.kind === 'acceptances') throw invalid();
      const data = await request(`/api/customer-upsells/${route.kind}/${id(route.id)}/offers`, token, header(route), undefined, route.kind === 'cancellation-intents');
      if (!record(data) || !Array.isArray(data.items) || data.items.length > 100 || data.externallyVerified !== false) throw invalid();
      return data.items.map(item => {
        if (!record(item) || typeof item.offerId !== 'string' || !UUID.test(item.offerId) || !plain(item.title, 100) || !plain(item.description, 2000)
          || !record(item.terms) || item.requiresExplicitAcceptance !== true || item.trueOneClick !== false) throw invalid();
        const terms = item.terms;
        if (!Number.isInteger(terms.discountPercent) || Number(terms.discountPercent) < 0 || Number(terms.discountPercent) > 90) throw invalid();
        if (route.kind === 'checkouts' && (typeof terms.unitPriceMinor !== 'string' || !/^[1-9][0-9]{0,15}$/.test(terms.unitPriceMinor)
          || !Number.isInteger(terms.quantity) || Number(terms.quantity) < 1 || Number(terms.quantity) > 20)) throw invalid();
        return { offerId: item.offerId, title: item.title, description: item.description, savedCardMayBeRequested: item.savedCardMayBeRequested === true,
          terms: { discountPercent: Number(terms.discountPercent), ...(typeof terms.unitPriceMinor === 'string' ? { unitPriceMinor: terms.unitPriceMinor } : {}),
            ...(typeof terms.quantity === 'number' ? { quantity: terms.quantity } : {}) } };
      });
    },
    async prepare(route: CustomerOfferRoute, offerId: string, token: string, paymentMode: 'confirmation_token' | 'saved_card' = 'confirmation_token'): Promise<CustomerAcceptance> {
      if (route.kind === 'acceptances') throw invalid();
      const signedIn = paymentMode === 'saved_card' || route.kind === 'cancellation-intents';
      if (signedIn) await session(route, token);
      return validateCustomerAcceptance(await request(`/api/customer-upsells/${route.kind}/${id(route.id)}/offers/${id(offerId)}/prepare`, token, header(route),
        paymentMode === 'saved_card' ? { paymentMode } : {}, signedIn), origin);
    },
    async read(acceptanceId: string, token: string): Promise<CustomerAcceptance> {
      return validateCustomerAcceptance(await request(`/api/customer-upsells/acceptances/${id(acceptanceId)}`, token, 'X-Mulch-Upsell-Token', undefined, true), origin, acceptanceId, token);
    },
    async accept(value: CustomerAcceptance, confirmationToken?: string): Promise<CustomerAcceptance> {
      const saved = value.paymentMode === 'saved_card', signedIn = saved || value.requiresGenuineBuyerSignIn === true;
      if (signedIn) await session({ kind: 'acceptances', id: value.acceptance.id }, value.token);
      const body = value.acceptance.kind === 'post_purchase' ? {
        accepted: true, consentVersion: CUSTOMER_UPSELLS_CONSENT_VERSION, expectedGrossMinor: String(value.checkout?.checkout.grossMinor), ...(!saved ? { confirmationToken } : {})
      } : { accepted: true, consentVersion: CUSTOMER_UPSELLS_CONSENT_VERSION,
        ...(value.localControlled ? { expectedGrossMinor: value.retentionPricing?.grossMinor, retentionTermsHash: value.retentionTermsHash } : {}) };
      if (value.acceptance.kind === 'post_purchase' && !saved && !/^ctok_[A-Za-z0-9]{1,512}$/.test(confirmationToken || '') || saved && confirmationToken !== undefined) throw invalid();
      return validateCustomerAcceptance(await request(`/api/customer-upsells/acceptances/${id(value.acceptance.id)}/accept`, value.token, 'X-Mulch-Upsell-Token', body, signedIn), origin, value.acceptance.id, value.token);
    }
  };
}
export type CustomerOffersApi = ReturnType<typeof createCustomerOffersApi>;

/** Parent calls only after its session/CSRF/paid-owned-store guard; retention publication also needs Premium. */
export async function publishCustomerUpsell(storeId: string, offerId: string, csrfToken: string,
  input: { version: number; variantId?: string; quantity?: number }, fetcher: typeof fetch = fetch): Promise<unknown> {
  if (!UUID.test(storeId) || !UUID.test(offerId) || !csrfToken || !Number.isInteger(input.version) || input.version < 1) throw invalid();
  const response = await fetcher(`/api/stores/${storeId}/customer-upsells/offers/${offerId}/publish`, { method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken }, body: JSON.stringify(input) });
  if (!response.ok) throw new CustomerOfferError('Offer publication could not be verified. No customer payment or discount was applied.'); return response.json();
}
