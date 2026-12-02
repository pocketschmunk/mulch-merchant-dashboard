import { SANDBOX_SHOPIFY_ORIGIN } from './sandbox-environment';
import { safeSandboxCheckoutUrl } from '../pages/SandboxCheckout';

export { safeSandboxCheckoutUrl };
export const CART_LINE_LIMIT = 10;
export const CART_QUANTITY_LIMIT = 20;
export const CART_DISCOUNT_LIMIT = 5;
export const CART_VIEW_INTERVAL_MS = 5_000;
export const CART_POLL_LIMIT_MS = 120_000;
export const SANDBOX_CART_TEST_DESTINATION = Object.freeze({
  address1: '123 Sandbox Test Street', city: 'Beverly Hills', provinceCode: 'CA', countryCode: 'US', zip: '90210',
});

export interface SandboxCartVariant {
  variantId: string; productId: string; title: string; variantTitle: string;
  price: string; currencyCode: 'USD'; requiresShipping: boolean; taxable: boolean;
}
export interface SandboxCartCatalog { variants: SandboxCartVariant[]; truncated: boolean }
export interface SandboxCartStatus {
  enabled: boolean; configured: boolean; quoteReady: boolean; requiredScope: 'write_draft_orders';
  attempts: { id: string; state: string; message?: string }[]; message?: string;
}
export interface SandboxCartLine { variantId: string; quantity: number }
export interface SandboxCartDestination {
  address1: string; city: string; provinceCode: string; countryCode: string; zip: string;
}
export interface SandboxCartQuoteInput {
  lines: SandboxCartLine[]; discountCodes: string[]; destination: SandboxCartDestination | null;
  shippingRateHandle: string | null;
}
export interface SandboxCartQuotedLine extends SandboxCartLine {
  title?: string; variantTitle?: string; price?: string; total?: string; lineTotal?: string;
  originalUnitPrice?: string; discountedTotal?: string;
}
export interface SandboxCartShippingOption { handle: string; title: string; price: string }
export interface SandboxCartQuote {
  id: string; expiresAt: string; ready: boolean; version: 1; currencyCode: 'USD';
  subtotal: string | null; shipping: string | null; tax: string | null;
  total: string | null; totalDiscounts: string | null; lines: SandboxCartQuotedLine[];
  shippingOptions?: SandboxCartShippingOption[];
  shippingLine?: { title: string; handle?: string; price?: string; originalPrice?: string; discountedPrice?: string } | null;
  taxesIncluded?: boolean; discountCodes?: string[]; destination?: SandboxCartDestination | null;
}
export interface SandboxCartView {
  id: string; state: string; quote: SandboxCartQuote | null; cart?: SandboxCartQuoteInput; purchaseUrl?: string;
  order?: { id: string; test: boolean; total: string; currencyCode: string }; message?: string;
  paymentId?: string; paymentPreparationStarted?: boolean;
  canRevalidateQuote?: boolean;
}
export interface SandboxCartCreated extends SandboxCartView { customerUrl: string; quote: SandboxCartQuote }

export function isSandboxCartId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}
export function isSandboxCartToken(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
}
export function sandboxCartIdFromPath(path: string): string | null {
  const match = /^\/checkout\/sandbox\/([A-Za-z0-9_-]{1,128})\/?$/.exec(path);
  return match?.[1] ?? null;
}

// Trust only this exact sandbox Render origin or the explicitly supplied current origin.
// Raw-authority comparisons reject normalized ports, credentials and disguised hosts.
export function safeSandboxCartCustomerUrl(value: unknown, currentOrigin = SANDBOX_SHOPIFY_ORIGIN, expectedId?: string): string | null {
  if (typeof value !== 'string' || value.length > 2048 || /[\s\\\u0000-\u001f\u007f]/.test(value)) return null;
  try {
    const current = new URL(currentOrigin);
    if (current.origin !== currentOrigin || current.username || current.password || current.search || current.hash
      || current.pathname !== '/' || !['https:', 'http:'].includes(current.protocol)) return null;
    const relative = value.startsWith('/checkout/sandbox/');
    if (!relative) {
      const authority = /^(https?:\/\/[^/?#]+)/.exec(value)?.[1];
      if (authority !== SANDBOX_SHOPIFY_ORIGIN && authority !== currentOrigin) return null;
    }
    const url = new URL(value, currentOrigin);
    const id = sandboxCartIdFromPath(url.pathname);
    if (!id || (expectedId !== undefined && id !== expectedId) || url.search || url.username || url.password
      || ![SANDBOX_SHOPIFY_ORIGIN, currentOrigin].includes(url.origin)
      || !/^#token=[A-Za-z0-9_-]{43}$/.test(url.hash)) return null;
    // Reject dot segments and percent encodings even if URL parsing normalizes them.
    const suffix = `/checkout/sandbox/${id}${url.pathname.endsWith('/') ? '/' : ''}${url.hash}`;
    if (value !== suffix && value !== `${url.origin}${suffix}`) return null;
    return relative ? suffix : url.href;
  } catch { return null; }
}

export function sandboxCartAmount(value: unknown, currencyCode = 'USD'): string {
  return typeof value === 'string' && value.length <= 32 && /^\d+(?:\.\d{1,2})?$/.test(value) && currencyCode === 'USD'
    ? `USD ${value}` : 'Not reported';
}
export function isSandboxCartQuote(value: unknown): value is SandboxCartQuote {
  if (!value || typeof value !== 'object') return false;
  const quote = value as SandboxCartQuote;
  const amounts = [quote.subtotal, quote.shipping, quote.tax, quote.total, quote.totalDiscounts];
  return isSandboxCartId(quote.id) && quote.version === 1 && quote.currencyCode === 'USD'
    && typeof quote.ready === 'boolean' && typeof quote.expiresAt === 'string' && Number.isFinite(Date.parse(quote.expiresAt))
    && Array.isArray(quote.lines) && quote.lines.length > 0 && quote.lines.length <= CART_LINE_LIMIT
    && quote.lines.every(line => line && /^gid:\/\/shopify\/ProductVariant\/\d+$/.test(line.variantId)
      && Number.isInteger(line.quantity) && line.quantity >= 1 && line.quantity <= CART_QUANTITY_LIMIT)
    && amounts.every(amount => (!quote.ready && amount === null) || sandboxCartAmount(amount) !== 'Not reported')
    && (quote.shippingOptions === undefined || (Array.isArray(quote.shippingOptions) && quote.shippingOptions.every(option =>
      option && typeof option.handle === 'string' && !!option.handle && typeof option.title === 'string'
      && sandboxCartAmount(option.price) !== 'Not reported')));
}
export function sandboxCartQuoteUsable(quote: SandboxCartQuote | null, now = Date.now()): boolean {
  return isSandboxCartQuote(quote) && quote.ready && Date.parse(quote.expiresAt) > now;
}
export function sandboxCartReady(status: SandboxCartStatus | null): boolean {
  return !!status && status.enabled === true && status.configured === true && status.quoteReady === true;
}
export function sandboxCartUncertain(state: string | undefined): boolean {
  return state === 'order_uncertain' || state === 'order_create_unknown';
}
export function sandboxCartShouldPoll(state: string | undefined): boolean {
  return ['checkout_ready', 'payment_received', 'order_creating'].includes(state ?? '');
}
export function sandboxCartCanPay(view: SandboxCartView | null, now = Date.now()): boolean {
  return !!view && !view.order && sandboxCartQuoteUsable(view.quote, now)
    && ['draft', 'quoted', 'quote_ready', 'cart_ready', 'created', 'checkout_ready'].includes(view.state);
}
export function sandboxCartPaymentNotStarted(view: SandboxCartView | null): boolean {
  return !!view && view.state === 'draft' && view.paymentPreparationStarted === false
    && view.purchaseUrl === undefined && view.paymentId === undefined && view.order === undefined;
}
export function isSandboxCartInput(value: unknown): value is SandboxCartQuoteInput {
  if (!value || typeof value !== 'object') return false;
  const cart = value as SandboxCartQuoteInput;
  return Array.isArray(cart.lines) && cart.lines.length > 0 && cart.lines.length <= CART_LINE_LIMIT
    && new Set(cart.lines.map(line => line?.variantId)).size === cart.lines.length
    && cart.lines.every(line => line && typeof line.variantId === 'string' && /^gid:\/\/shopify\/ProductVariant\/\d+$/.test(line.variantId)
      && Number.isInteger(line.quantity) && line.quantity >= 1 && line.quantity <= CART_QUANTITY_LIMIT)
    && Array.isArray(cart.discountCodes) && cart.discountCodes.length <= CART_DISCOUNT_LIMIT
    && cart.discountCodes.every(code => typeof code === 'string' && code.length > 0 && code.length <= 100)
    && (cart.destination === null || (!!cart.destination && ['address1', 'city', 'provinceCode', 'countryCode', 'zip']
      .every(key => typeof cart.destination?.[key as keyof SandboxCartDestination] === 'string')))
    && (cart.shippingRateHandle === null || typeof cart.shippingRateHandle === 'string');
}
export function isSandboxCartView(value: unknown, expectedId: string): value is SandboxCartView {
  if (!value || typeof value !== 'object') return false;
  const view = value as SandboxCartView;
  return view.id === expectedId && isSandboxCartId(view.id) && typeof view.state === 'string' && !!view.state
    && ((view.state === 'draft' && view.quote === null && isSandboxCartInput(view.cart)) || isSandboxCartQuote(view.quote))
    && (view.cart === undefined || isSandboxCartInput(view.cart))
    && (view.paymentPreparationStarted === undefined || typeof view.paymentPreparationStarted === 'boolean')
    && (view.paymentId === undefined || (typeof view.paymentId === 'string' && !!view.paymentId))
    && (view.canRevalidateQuote === undefined || typeof view.canRevalidateQuote === 'boolean')
    && (view.canRevalidateQuote !== true || (view.state === 'checkout_ready' && view.paymentPreparationStarted === true
      && isSandboxCartInput(view.cart) && view.paymentId === undefined && view.order === undefined
      && safeSandboxCheckoutUrl(view.purchaseUrl) !== null))
    && (view.order === undefined || (!!view.order && typeof view.order.id === 'string'
      && typeof view.order.test === 'boolean' && typeof view.order.total === 'string' && typeof view.order.currencyCode === 'string'));
}

export function sandboxCartQuoteInput(lines: SandboxCartLine[], catalog: SandboxCartCatalog | null, discounts: string,
  destination: SandboxCartDestination, shippingRateHandle: string | null): SandboxCartQuoteInput {
  if (!lines.length || lines.length > CART_LINE_LIMIT) throw new Error('Choose 1–10 native Shopify variants.');
  const ids = new Set<string>();
  for (const line of lines) {
    if (!/^gid:\/\/shopify\/ProductVariant\/\d+$/.test(line.variantId)
      || (catalog !== null && !catalog.variants.some(variant => variant.variantId === line.variantId && variant.currencyCode === 'USD'))
      || ids.has(line.variantId) || !Number.isInteger(line.quantity) || line.quantity < 1 || line.quantity > CART_QUANTITY_LIMIT) {
      throw new Error('Each native variant must be unique with a quantity from 1 to 20.');
    }
    ids.add(line.variantId);
  }
  const discountCodes = discounts.split(/[,\n]/).map(code => code.trim()).filter(Boolean);
  if (discountCodes.length > CART_DISCOUNT_LIMIT || discountCodes.some(code => code.length > 100)) {
    throw new Error('Enter at most 5 discount codes, each up to 100 characters.');
  }
  const clean = Object.fromEntries(Object.entries(destination).map(([key, value]) => [key, value.trim()])) as unknown as SandboxCartDestination;
  const hasAddress = Object.values(clean).some(Boolean);
  if (hasAddress && (Object.keys(SANDBOX_CART_TEST_DESTINATION) as (keyof SandboxCartDestination)[])
    .some(key => clean[key] !== SANDBOX_CART_TEST_DESTINATION[key])) {
    throw new Error('Use the fictional US test destination button, or leave every destination field empty. No real delivery address is accepted.');
  }
  return { lines: lines.map(({ variantId, quantity }) => ({ variantId, quantity })), discountCodes,
    destination: hasAddress ? clean : null, shippingRateHandle: shippingRateHandle || null };
}

export interface SandboxCartTokenCapture { token: string | null; persistent: boolean; message?: string }
type TokenEnvironment = {
  location: Pick<Location, 'hash' | 'pathname'>;
  history: Pick<History, 'replaceState'>;
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
};
export const sandboxCartTokenKey = (id: string) => `mulch:sandbox-cart:${id}:token`;

// No query token, localStorage, telemetry or provider redirect is used. Fragment is removed
// before any API request. A malformed supplied fragment never silently uses an older token.
export function captureSandboxCartToken(id: string, env: TokenEnvironment): SandboxCartTokenCapture {
  if (!isSandboxCartId(id)) return { token: null, persistent: false, message: 'This checkout link is not valid.' };
  const supplied = env.location.hash !== '';
  const match = /^#token=([A-Za-z0-9_-]{43})$/.exec(env.location.hash);
  try { env.history.replaceState(null, '', env.location.pathname); }
  catch { return { token: null, persistent: false, message: 'This browser could not protect the checkout link. No request was sent.' }; }
  const key = sandboxCartTokenKey(id);
  if (supplied && !match) {
    try { env.storage?.removeItem(key); } catch { /* Storage may be disabled. */ }
    return { token: null, persistent: false, message: 'This checkout capability is invalid. Reopen your original private checkout link.' };
  }
  if (match) {
    try {
      if (!env.storage) throw new Error('Storage unavailable');
      env.storage.setItem(key, match[1]);
      if (env.storage.getItem(key) !== match[1]) throw new Error('Storage not retained');
      return { token: match[1], persistent: true };
    } catch {
      return { token: match[1], persistent: false, message: 'Session storage is unavailable. Keep this page open while paying; returning in another page will require your original private link.' };
    }
  }
  try {
    const token = env.storage?.getItem(key);
    if (isSandboxCartToken(token)) return { token, persistent: true };
  } catch { /* Missing storage is handled by the same safe notice. */ }
  return { token: null, persistent: false, message: 'Your private checkout capability is missing in this tab. Reopen your original private checkout link. No account or membership is needed.' };
}

// Recheck the exact tab-local entry on the explicit payment click. No capability
// is passed to Whop, another tab, a URL query, cookies or localStorage.
export function sandboxCartPaymentTarget(id: string, capture: SandboxCartTokenCapture | null,
  storage?: Pick<Storage, 'getItem'>): '_self' | '_blank' {
  if (!isSandboxCartId(id) || !capture?.persistent || !isSandboxCartToken(capture.token)) return '_blank';
  try { return storage?.getItem(sandboxCartTokenKey(id)) === capture.token ? '_self' : '_blank'; }
  catch { return '_blank'; }
}

export type SandboxCartBuyerAction = 'view' | 'pay' | 'quote' | 'reconcile';
export type SandboxCartBuyerRequester = (id: string, action: SandboxCartBuyerAction, token: string, requestId?: string, cart?: SandboxCartQuoteInput) => Promise<SandboxCartView>;
export class SandboxCartPermissionError extends Error {
  constructor() { super('Test-store permission required: write_draft_orders. The owner must authorize the optional draft-quote scope and reconnect the test store. Quoting and payment remain disabled.'); }
}
const requestBlockers: Readonly<Record<string, string>> = Object.freeze({
  sandbox_cart_fee_consent_required: 'The merchant must accept the current Mulch fee policy under Dashboard → Settings → Payments → Mulch per-sale policy. Card verification alone does not provide fee-policy consent.',
  sandbox_merchant_test_not_ready: 'Fresh active-card evidence for this exact sandbox merchant is required. The merchant must refresh verification; live payments remain disabled.',
  sandbox_cart_quote_expired: 'The native quote expired before payment preparation. Refresh this existing checkout for server status; a confirmed unstarted draft can be quoted again.',
  sandbox_cart_fee_quote_expired: 'The native quote expired before the atomic fee/payment reservation. Refresh this existing checkout for server status; do not create a replacement cart.',
  sandbox_cart_fee_lease_expired: 'The paid membership lease or quote expired before fee reservation committed. Refresh the merchant membership and this existing checkout.',
  sandbox_cart_fee_pending: 'Another checkout holds this store’s fee slot. The merchant must reconcile that exact attempt; do not create another payment.',
  sandbox_cart_fee_binding_conflict: 'The frozen merchant, cart or fee binding could not be verified. Stop retries; the merchant must review this existing attempt.',
  sandbox_cart_fee_quote_invalid: 'The immutable native quote did not pass fee validation. Stop retries; no alternate price or checkout will be used.',
  sandbox_cart_snapshot_invalid: 'The encrypted immutable cart or quote could not be verified. Stop retries and have the merchant review this existing attempt.',
  sandbox_cart_provider_unavailable: 'Whop payment preparation is unconfirmed. Keep this existing checkout and request identity; the merchant must review its status before another retry.',
  sandbox_cart_checkout_recovery_unverified: 'Read-only recovery could not verify one unique matching child checkout. No new checkout or payment was created. Keep this existing cart for review.',
  sandbox_cart_checkout_invalid: 'The existing native checkout did not match the frozen one-time cart offer. No alternate checkout or payment will be used.',
  sandbox_cart_quote_revalidation_blocked: 'The exact same frozen cart could not be revalidated, or its recorded payment window cannot be replaced. Payment remains blocked. No new checkout or fee was created; the merchant must review this existing attempt.',
  sandbox_cart_quote_revalidation_cap: 'This private buyer session has less than the required ten minutes remaining. Its payment window was not extended. Keep this existing checkout for merchant review; do not start another purchase.',
  sandbox_cart_busy: 'This exact checkout is already being processed. Wait, then refresh its status; do not create another cart.',
  subscription_required: 'The merchant’s current paid membership could not be verified. The merchant must refresh membership verification; do not buy another subscription here.',
  sandbox_merchant_cart_unconfigured: 'The separate merchant-child sandbox checkout configuration is incomplete. No root-account or live-payment fallback is allowed.',
  sandbox_cart_fees_unconfigured: 'The isolated fee ledger is unavailable. Stop retries while the merchant reviews server configuration.',
  service_unavailable: 'The server encountered an unavailable operation. Stop retries; no payment or order success is confirmed.',
});
export async function requestSandboxCartBuyer(id: string, action: SandboxCartBuyerAction, token: string, requestId?: string, cart?: SandboxCartQuoteInput): Promise<SandboxCartView> {
  if (!isSandboxCartId(id) || !isSandboxCartToken(token) || !['view', 'pay', 'quote', 'reconcile'].includes(action)
    || (action === 'pay' && !isSandboxCartId(requestId)) || (action === 'quote' && !isSandboxCartInput(cart))) {
    throw new Error('This private checkout request is not valid.');
  }
  let response: Response;
  try {
    response = await fetch(`/api/sandbox-cart/${encodeURIComponent(id)}/${action}`, {
      method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, ...(action === 'pay' ? { requestId } : {}), ...(action === 'quote' ? { cart } : {}) }),
    });
  } catch { throw new Error('Checkout status is unavailable. No payment or order outcome has been confirmed. Refresh this existing checkout; do not start a replacement.'); }
  let data: unknown;
  try { data = await response.json(); } catch { throw new Error('The server did not return a checkout status. No payment or order outcome is confirmed.'); }
  if (!response.ok && data && typeof data === 'object' && (data as { error?: unknown }).error === 'sandbox_cart_scope_required') {
    throw new SandboxCartPermissionError();
  }
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) throw new Error('This private checkout link is unavailable or no longer authorized. Reopen your original private link; no sign-in is required.');
    const code = data && typeof data === 'object' ? (data as { error?: unknown }).error : undefined;
    // Never display arbitrary message/details, provider text, stack traces or unknown error codes.
    if (typeof code === 'string' && Object.hasOwn(requestBlockers, code)) throw new Error(`${requestBlockers[code]} [HTTP ${response.status}; ${code}]`);
    throw new Error(`The server could not confirm this checkout request. Stop retries and keep this existing checkout. [HTTP ${response.status}]`);
  }
  if (!isSandboxCartView(data, id)) throw new Error('The server did not return a valid status for your checkout. No payment or order outcome is confirmed.');
  return data;
}
