import { loadWhop } from '@whop/elements';
import type { WhopLoad } from '@whop/elements';
import type { PaymentsHandle } from '@whop/elements/payments';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const VARIANT = /^gid:\/\/shopify\/ProductVariant\/[1-9][0-9]{0,19}$/;
const TOKEN = /^[A-Za-z0-9_-]{16,512}$/;
export type ShopperRoute = { kind: 'store' | 'shopper'; id: string };
export type CartItem = { variantId: string; quantity: number };
export type ShopperCart = { requestId: string; items: CartItem[] };
export type ShopperAddress = { country: string; state: string; postal_code: string; city: string; line1: string; line2?: string };
export type ShopperBilling = { email: string; name: string; address: ShopperAddress };
export type ShopperStatus = 'prepared' | 'pending' | 'unknown' | 'review' | 'failed' | 'succeeded';
export type ShopperStore = { storeName: string; sourceImplemented: boolean; paymentsEnabled: boolean; schemaReady: boolean; expressWalletsEnabled?: boolean; message?: string };
export type ShopperCheckout = {
  id: string; storeName: string; currency: 'usd'; paymentAccountId: string;
  grossMinor: number; taxMinor: number; subtotalMinor: number; shippingMinor: number; discountMinor: number;
  items: (CartItem & { title: string; unitPriceMinor: number; lineTotalMinor: number })[];
  expiresAt: string; status?: ShopperStatus; expressWalletsEnabled?: boolean;
};
export type ShopperRead = { checkout: ShopperCheckout; status: ShopperStatus; clientSecret?: string; message?: string; paymentRejected?: boolean };
export type ShopperCreated = { checkout: ShopperCheckout; token: string; checkoutUrl: string };
export class ShopperError extends Error {
  code?: string;
  status?: number;
  submitted: boolean;
  constructor(message: string, options?: { code?: string; status?: number; submitted?: boolean }) {
    super(message);
    this.name = 'ShopperError';
    this.code = options?.code;
    this.status = options?.status;
    this.submitted = options?.submitted ?? true;
  }
}
function safeCardErrorMessage(error: unknown): string {
  const raw = error && typeof error === 'object' && 'message' in error && typeof (error as { message?: unknown }).message === 'string'
    ? (error as { message: string }).message.trim() : '';
  if (raw && raw.length <= 240 && !/sk_|ctok_|biz_|Bearer|stack|http/i.test(raw)) return raw;
  return 'Your card details could not be verified. Check your card number, expiration date, and security code and try again.';
}
function safeServerErrorMessage(code: string | undefined, message: string | undefined): string {
  if (code === 'store_busy') return 'Another payment is still being reconciled for this store. Please try again in a moment or contact the merchant.';
  if (code === 'shopper_token_invalid' || code === 'invalid_input') return 'Your card details could not be verified. Check your card number, expiration date, and security code.';
  if (code === 'payment_failed' || code === 'card_declined') return 'Your card was declined. No payment was completed.';
  if (typeof message === 'string') {
    const clean = message.trim();
    if (clean && clean.length <= 240 && !/sk_|ctok_|biz_|Bearer|SELECT |INSERT |UPDATE /i.test(clean)) return clean;
  }
  return 'Checkout is unavailable or requires merchant review. Please contact the merchant; do not start another payment.';
}
const invalid = () => new ShopperError('This checkout cannot be verified. Please contact the merchant.');
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown, max = 200): value is string => typeof value === 'string' && value.length > 0 && value.length <= max;
const minor = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const status = (value: unknown): value is ShopperStatus => ['prepared', 'pending', 'unknown', 'review', 'failed', 'succeeded'].includes(String(value));
export function parseShopperRoute(path: string): ShopperRoute | null {
  const match = /^\/checkout\/(store|shopper)\/([^/]+)$/.exec(path);
  return match && UUID.test(match[2]) ? { kind: match[1] as ShopperRoute['kind'], id: match[2].toLowerCase() } : null;
}
function cartItems(value: unknown): CartItem[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 10) throw invalid();
  const seen = new Set<string>();
  return value.map(item => {
    if (!record(item) || Object.keys(item).some(key => !['variantId', 'quantity'].includes(key)) ||
      !text(item.variantId, 100) || !VARIANT.test(item.variantId) || seen.has(item.variantId) ||
      !Number.isInteger(item.quantity) || Number(item.quantity) < 1 || Number(item.quantity) > 20) throw invalid();
    seen.add(item.variantId);
    return { variantId: item.variantId, quantity: Number(item.quantity) };
  });
}
export function parseShopperCart(fragment: string): ShopperCart {
  const match = /^#cart=([A-Za-z0-9_-]{1,4096})$/.exec(fragment);
  if (!match || match[1].length % 4 === 1) throw invalid();
  let value: unknown;
  try { value = JSON.parse(atob(match[1].replaceAll('-', '+').replaceAll('_', '/'))); } catch { throw invalid(); }
  if (!record(value) || Object.keys(value).some(key => !['requestId', 'items'].includes(key)) ||
    !text(value.requestId, 36) || !UUID.test(value.requestId)) throw invalid();
  return { requestId: value.requestId.toLowerCase(), items: cartItems(value.items) };
}
export function parseShopperToken(fragment: string): string {
  const match = /^#token=([A-Za-z0-9_-]{16,512})$/.exec(fragment);
  if (!match || !TOKEN.test(match[1])) throw invalid();
  return match[1];
}
export function shopperStoreEnabled(store: ShopperStore | null): boolean {
  return !!store && store.sourceImplemented === true && store.paymentsEnabled === true && store.schemaReady === true;
}
export function cleanShopperAddress(address: ShopperAddress): ShopperAddress {
  const country = address.country.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(country)) throw new ShopperError('Enter a two-letter country code.');
  for (const key of ['state', 'postal_code', 'city', 'line1'] as const) {
    if (!text(address[key]?.trim(), key === 'line1' ? 200 : 100)) throw new ShopperError('Complete the address before continuing.');
  }
  if (address.line2 && address.line2.trim().length > 200) throw invalid();
  return { country, state: address.state.trim(), postal_code: address.postal_code.trim(), city: address.city.trim(), line1: address.line1.trim(), ...(address.line2?.trim() ? { line2: address.line2.trim() } : {}) };
}
export function cleanShopperBilling(billing: ShopperBilling): ShopperBilling {
  if (!text(billing.email?.trim(), 254) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(billing.email.trim()) || !text(billing.name?.trim(), 120)) throw new ShopperError('Enter your email and full cardholder name.');
  return { email: billing.email.trim(), name: billing.name.trim(), address: cleanShopperAddress(billing.address) };
}
function checkoutSummary(value: unknown, expectedId?: string): ShopperCheckout {
  if (!record(value) || !text(value.id, 36) || !UUID.test(value.id) || (expectedId && value.id.toLowerCase() !== expectedId.toLowerCase()) ||
    !text(value.storeName, 200) || value.currency !== 'usd' || !text(value.paymentAccountId, 100) || !/^biz_[A-Za-z0-9]+$/.test(value.paymentAccountId) ||
    !['grossMinor', 'taxMinor', 'subtotalMinor', 'shippingMinor', 'discountMinor'].every(key => minor(value[key])) || Number(value.grossMinor) < 1 ||
    !text(value.expiresAt, 100) || !Number.isFinite(Date.parse(value.expiresAt)) || !Array.isArray(value.items) || value.items.length < 1 || value.items.length > 10 ||
    (value.status !== undefined && !status(value.status)) ||
    (value.expressWalletsEnabled !== undefined && typeof value.expressWalletsEnabled !== 'boolean')) throw invalid();
  const seen = new Set<string>();
  const items = value.items.map(item => {
    if (!record(item) || !text(item.variantId, 100) || !VARIANT.test(item.variantId) || seen.has(item.variantId) ||
      !Number.isInteger(item.quantity) || Number(item.quantity) < 1 || Number(item.quantity) > 20 || !text(item.title, 300) || !minor(item.unitPriceMinor) || !minor(item.lineTotalMinor)) throw invalid();
    seen.add(item.variantId);
    return { variantId: item.variantId, title: item.title, quantity: Number(item.quantity), unitPriceMinor: item.unitPriceMinor, lineTotalMinor: item.lineTotalMinor };
  });
  // Only the scoped server response supplies account, prices, tax and total. No source cart amounts are accepted.
  return { id: value.id.toLowerCase(), storeName: value.storeName, currency: 'usd', paymentAccountId: value.paymentAccountId,
    grossMinor: value.grossMinor as number, taxMinor: value.taxMinor as number, subtotalMinor: value.subtotalMinor as number,
    shippingMinor: value.shippingMinor as number, discountMinor: value.discountMinor as number, expiresAt: value.expiresAt, items,
    ...(value.status ? { status: value.status as ShopperStatus } : {}),
    ...(value.expressWalletsEnabled === true ? { expressWalletsEnabled: true } : {}) };
}
export function validateShopperCheckoutUrl(url: string, id: string, token: string, origin: string): string {
  let parsed: URL;
  try { parsed = new URL(url, origin); } catch { throw invalid(); }
  if (parsed.origin !== origin || parsed.username || parsed.password || parsed.search || parsed.pathname !== `/checkout/shopper/${id}` || parseShopperToken(parsed.hash) !== token) throw invalid();
  return parsed.href;
}
export function createShopperApi(fetcher: typeof fetch = fetch, origin = window.location.origin) {
  async function request(path: string, method: 'GET' | 'POST', signal: AbortSignal, token?: string, body?: unknown): Promise<unknown> {
    if (token !== undefined && !TOKEN.test(token)) throw invalid();
    const response = await fetcher(path, { method, credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer', signal,
      headers: { Accept: 'application/json', ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}), ...(token ? { 'X-Mulch-Checkout-Token': token } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    if (!response.ok) {
      let code: string | undefined, serverMessage: string | undefined;
      if (response.headers.get('content-type')?.includes('application/json')) {
        try {
          const parsed = await response.json();
          if (record(parsed)) {
            if (typeof parsed.error === 'string') code = parsed.error;
            if (typeof parsed.message === 'string') serverMessage = parsed.message;
          }
        } catch { /* Fall back to safe message. */ }
      }
      throw new ShopperError(safeServerErrorMessage(code, serverMessage), { code, status: response.status, submitted: true });
    }
    if (!response.headers.get('content-type')?.includes('application/json')) throw invalid();
    return response.json();
  }
  const idPath = (id: string) => { if (!UUID.test(id)) throw invalid(); return id.toLowerCase(); };
  async function readResponse(value: unknown, id: string): Promise<ShopperRead> {
    if (!record(value) || !status(value.status) || (value.clientSecret !== undefined && !text(value.clientSecret, 1024))) throw invalid();
    return { checkout: checkoutSummary(value.checkout, id), status: value.status,
      ...(value.clientSecret ? { clientSecret: value.clientSecret as string } : {}), ...(text(value.message, 500) ? { message: value.message } : {}) };
  }
  return {
    async store(id: string, signal: AbortSignal): Promise<ShopperStore> {
      const value = await request(`/api/shopper/stores/${idPath(id)}`, 'GET', signal);
      if (!record(value) || !text(value.storeName) || !['sourceImplemented', 'paymentsEnabled', 'schemaReady'].every(key => typeof value[key] === 'boolean')) throw invalid();
      if (value.expressWalletsEnabled !== undefined && typeof value.expressWalletsEnabled !== 'boolean') throw invalid();
      return { storeName: value.storeName, sourceImplemented: value.sourceImplemented as boolean, paymentsEnabled: value.paymentsEnabled as boolean, schemaReady: value.schemaReady as boolean, ...(value.expressWalletsEnabled === true ? { expressWalletsEnabled: true } : {}), ...(text(value.message, 500) ? { message: value.message } : {}) };
    },
    async create(id: string, cart: ShopperCart, billing: ShopperBilling, shippingAddress: ShopperAddress, discountCode: string | undefined, signal: AbortSignal): Promise<ShopperCreated> {
      if (!UUID.test(cart.requestId)) throw invalid();
      if (discountCode && !text(discountCode.trim(), 100)) throw invalid();
      const body = { requestId: cart.requestId, items: cartItems(cart.items), billing: cleanShopperBilling(billing), shippingAddress: cleanShopperAddress(shippingAddress), ...(discountCode?.trim() ? { discountCode: discountCode.trim() } : {}) };
      const value = await request(`/api/shopper/stores/${idPath(id)}/checkouts`, 'POST', signal, undefined, body);
      if (!record(value) || !text(value.token, 512) || !TOKEN.test(value.token) || !text(value.checkoutUrl, 2000)) throw invalid();
      const checkout = checkoutSummary(value.checkout);
      return { checkout, token: value.token, checkoutUrl: validateShopperCheckoutUrl(value.checkoutUrl, checkout.id, value.token, origin) };
    },
    async read(id: string, token: string, signal: AbortSignal): Promise<ShopperRead> {
      return readResponse(await request(`/api/shopper/checkouts/${idPath(id)}`, 'GET', signal, token), id);
    },
    async pay(id: string, token: string, confirmationToken: string, signal: AbortSignal): Promise<ShopperRead> {
      if (!/^ctok_[A-Za-z0-9_-]{1,300}$/.test(confirmationToken)) throw invalid();
      return readResponse(await request(`/api/shopper/checkouts/${idPath(id)}/pay`, 'POST', signal, token, { confirmationToken }), id);
    }
  };
}
export type ShopperApi = ReturnType<typeof createShopperApi>;
export type ShopperCard = Pick<PaymentsHandle, 'createConfirmationToken' | 'destroy'>;
export type WhopLoader = () => WhopLoad | Promise<Awaited<WhopLoad>>;
export async function mountShopperCard(checkout: ShopperCheckout, returnUrl: string, nodes: { card: HTMLElement; branding: HTMLElement },
  callbacks: { onComplete: (complete: boolean) => void; onReady: () => void; onError: () => void }, signal: AbortSignal, loader: WhopLoader = loadWhop): Promise<ShopperCard> {
  if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
  const constructor = await loader();
  if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
  const whop = constructor({ environment: 'production' });
  const walletsEnabled = checkout.expressWalletsEnabled === true;
  const payments = whop.payments.create({ accountId: checkout.paymentAccountId, mode: 'payment', currency: 'usd', amount: checkout.grossMinor, returnUrl,
    paymentMethodConfiguration: { enabled: walletsEnabled ? ['card', 'apple_pay', 'google_pay'] : ['card'], disabled: ['shop_pay'], include_platform_defaults: false } });
  const destroy = () => payments.destroy();
  signal.addEventListener('abort', destroy, { once: true });
  let cardReady = false, brandingReady = false;
  const ready = () => { if (!signal.aborted && cardReady && brandingReady) callbacks.onReady(); };
  try {
    const branding = payments.create('branding', { onReady: () => { brandingReady = true; ready(); }, onError: () => { if (!signal.aborted) callbacks.onError(); } });
    const card = walletsEnabled
      ? payments.create('payment', { onChange: event => { if (!signal.aborted) callbacks.onComplete(event.complete === true); },
        onReady: () => { cardReady = true; ready(); }, onError: () => { if (!signal.aborted) callbacks.onError(); } })
      : payments.create('card', { layout: 'stacked', onChange: event => { if (!signal.aborted) callbacks.onComplete(event.complete === true); },
        onReady: () => { cardReady = true; ready(); }, onError: () => { if (!signal.aborted) callbacks.onError(); } });
    branding.mount(nodes.branding); card.mount(nodes.card);
    return { createConfirmationToken: input => payments.createConfirmationToken(input), destroy: () => { signal.removeEventListener('abort', destroy); payments.destroy(); } };
  } catch (error) { signal.removeEventListener('abort', destroy); payments.destroy(); throw error; }
}
export async function continueShopperPayment(clientSecret: string, signal: AbortSignal, loader: WhopLoader = loadWhop): Promise<void> {
  if (signal.aborted) return;
  const constructor = await loader();
  if (signal.aborted) return;
  const whop = constructor({ environment: 'production' });
  // The SDK result, redirect and query string are NOT paid evidence. The scoped ledger must be read afterward.
  await whop.payments.handleNextAction({ clientSecret });
}
export async function submitShopperPayment(card: ShopperCard, billing: ShopperBilling, api: ShopperApi, id: string, token: string, signal: AbortSignal, expressWalletsEnabled = false): Promise<ShopperRead> {
  let confirmationToken: string;
  const allowedTypes = expressWalletsEnabled ? ['card', 'apple_pay', 'google_pay'] : ['card'];
  try {
    const result = await card.createConfirmationToken({ billingDetails: cleanShopperBilling(billing) });
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
    if (!allowedTypes.includes(result.type) || typeof result.confirmationToken !== 'string' || !/^ctok_[A-Za-z0-9_-]{1,300}$/.test(result.confirmationToken)) {
      throw new ShopperError('Your card details could not be verified. Check your card number, expiration date, and security code and try again.', { code: 'card_validation_failed', submitted: false });
    }
    confirmationToken = result.confirmationToken;
  } catch (error) {
    if (signal.aborted) throw error;
    if (error instanceof ShopperError && !error.submitted) throw error;
    throw new ShopperError(safeCardErrorMessage(error), { code: 'card_validation_failed', submitted: false });
  }
  try {
    const result = await api.pay(id, token, confirmationToken, signal);
    if (result.status === 'failed' && !result.message) {
      return { ...result, message: 'Your card was declined or could not be charged. No order was created.' };
    }
    return result;
  } catch (error) {
    if (signal.aborted) throw error;
    // Ambiguous token creation or confirmation is read-only recovery. Never mint or submit another token automatically.
    const recovered = await api.read(id, token, signal);
    if (recovered.status === 'prepared') {
      const message = error instanceof ShopperError ? error.message : 'Payment could not be processed. Check your card details or contact the merchant.';
      return { ...recovered, message, paymentRejected: true };
    }
    if (recovered.status === 'failed' && !recovered.message) {
      const message = error instanceof ShopperError ? error.message : 'Your card was declined or could not be charged. No order was created.';
      return { ...recovered, message };
    }
    return recovered;
  }
}
export function preloadShopperSdk(loader: WhopLoader = loadWhop): void {
  void Promise.resolve().then(() => loader()).catch(() => { /* Best-effort preload only. */ });
}
export function shopperStatusCopy(value: ShopperStatus): string {
  switch (value) {
    case 'succeeded': return 'Payment and Mulch fee verified. Shopify order synchronization is separate/pending.';
    case 'pending': return 'Your payment is pending verification. Complete any card verification, then wait for the payment ledger.';
    case 'unknown': return 'Payment outcome is not yet known. Do not pay again. Keep this checkout URL to check the same payment.';
    case 'review': return 'This checkout requires merchant review. Do not start another payment.';
    case 'failed': return 'Payment was not verified as successful. Contact the merchant before starting another checkout.';
    case 'prepared': return 'Your total is prepared. Card payment has not been verified.';
  }
}
