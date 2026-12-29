export const customerPortalPolicy = 'mulch-customer-portal-2026-12-10';
export type PortalTransport = typeof fetch;
export type PortalSession = { token: string; csrfToken: string; expiresAt: string; policyVersion: string };
export type PortalSignInSession = { authenticated: false } | { authenticated: true; csrfToken: string; expiresAt: string };
export type PortalSubscription = { id: string; title: string; status: string; currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean; paused: boolean; capabilities: { cancelAtPeriodEnd: boolean; pause: boolean; resume: boolean; delivery: boolean }; pauseReason: string | null };
export type PortalAddress = { name: string; line1: string; line2?: string; city: string; region?: string; postalCode: string; country: string };
export type PortalDelivery = { id: string; subscriptionId: string; state: string; version: number; deliveryAt: string; editable: boolean; address: PortalAddress | null;
  addressEditable?: boolean; addressReason?: string; addressSummary?: { country: string; state?: string; postalCode?: string } };
export type PortalDeliveryAddress = { country: string; state: string; postal_code: string; city: string; line1: string; line2?: string };
export type PortalDeliveryProposal = { proposalId: string; deliveryId: string; expectedVersion: number; quoteHash: string;
  prices: { currency: 'usd'; goodsMinor: string; shippingMinor: string; priceMinor: string; grossMinor: string; taxMinor: string; taxMode: 'inclusive' | 'exclusive'; addedBuyerFeeMinor: '0' };
  expiresAt: string; deliveryAt: string; addressSummary: { country: string; masked: string }; chargePerformed: false; nativeVerified: false };
export type PortalPaymentMethodSetup = { setupId: string; state: 'reserved' | 'submitting' | 'unknown' | 'processing' | 'requires_action' | 'succeeded' | 'canceled' | 'conflict';
  version: number; nativeVerified: boolean; clientSecret?: string };
export type PortalPaymentMethodStatus = { state: 'buyer_sign_in_required' | 'buyer_oauth_consent_required' | 'buyer_oauth_authorized_setup_unavailable' | 'buyer_oauth_setup_ready';
  consentAvailable: boolean; setupCreationAvailable: boolean; replacementImplemented: boolean; nativeVerified: boolean;
  version?: number; setup?: PortalPaymentMethodSetup; paymentAccountId?: string; returnUrl?: string };
export type PortalAction = { id: string; type: 'cancel' | 'pause' | 'resume' | 'delivery'; state: 'submitting' | 'unknown' | 'succeeded' | 'rejected';
  result?: { subscription?: PortalSubscription; delivery?: PortalDelivery }; message?: string };
export type PendingPortalAction = { subscriptionId: string; type: PortalAction['type']; requestId: string; deliveryId?: string;
  expectedVersion?: number; address?: PortalAddress; deliveryAt?: string; proposalId?: string; acceptedTotalMinor?: string; acceptedQuoteHash?: string; confirmed: true };
export class CustomerPortalError extends Error { constructor(readonly code: string, readonly status: number) {
  super(({ portal_unauthorized: 'Customer access expired or was revoked. Request a new access link.', csrf_invalid: 'Customer access could not be verified. Reopen a new access link.',
    portal_action_unsupported: 'This action is not supported or verified for your subscription.', portal_delivery_immutable: 'Billed and past deliveries cannot be changed.',
    portal_delivery_pricing_required: 'Address changes need fresh tax/shipping pricing and consent to changed totals. No address or amount was changed.',
    portal_delivery_version_conflict: 'This delivery changed. Reload it before updating.', portal_idempotency_conflict: 'The request ID is bound to a different action.',
    portal_action_unresolved: 'An earlier action is unresolved. Check its status before submitting another action.', portal_rate_limited: 'Too many requests. Wait briefly and try again.',
    portal_method_version_conflict: 'The saved card changed. Reload before starting a replacement.',
    portal_method_unresolved: 'An earlier card setup is unresolved. Check the same setup instead of starting another.',
    portal_method_unavailable: 'Card setup could not be verified. No replacement or charge is implied.',
    invalid_input: 'Enter a valid future delivery date and complete shipping address (line 1, city, state/region, postal code, and two-letter country code).',
    portal_delivery_address_invalid: 'Enter a valid state or province name or code for this country (for example, DE or CA for US).',
    portal_delivery_shipping_unsupported: 'No reviewed shipping zone supports this destination country.',
    portal_delivery_tax_unverified: 'Tax could not verify this shipping address. Check the street, city, state, postal code, and country.',
    portal_delivery_quote_expired: 'This address quote expired. Request a fresh quote.',
    customer_subscription_busy: 'This subscription is currently processing. Wait briefly and try again.' } as Record<string, string>)[code]
    ?? 'The customer portal operation could not be confirmed. No provider success is implied.');
} }
function storePath(storeId: string) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(storeId)) throw new CustomerPortalError('invalid_input', 400);
  return `/api/customer-portal/stores/${storeId}`;
}
function resourceId(id: string) { storePath(id); return id; }
export function readPortalDeliveryProposal(value: unknown, deliveryId: string, expectedVersion: number): PortalDeliveryProposal {
  const data = value as PortalDeliveryProposal | null;
  const invalid = () => { throw new CustomerPortalError('portal_unavailable', 503); };
  if (!data || data.deliveryId !== deliveryId || data.expectedVersion !== expectedVersion || !Number.isSafeInteger(expectedVersion)
    || !/^[a-f0-9]{64}$/.test(data.quoteHash || '') || data.chargePerformed !== false || data.nativeVerified !== false
    || data.prices?.currency !== 'usd' || data.prices.addedBuyerFeeMinor !== '0' || !['inclusive','exclusive'].includes(data.prices.taxMode)
    || !/^[A-Z]{2}$/.test(data.addressSummary?.country || '') || !Number.isFinite(Date.parse(data.expiresAt)) || Date.parse(data.expiresAt) <= Date.now()
    || !Number.isFinite(Date.parse(data.deliveryAt)) || Date.parse(data.deliveryAt) <= Date.now()) return invalid();
  resourceId(data.proposalId);
  if (['goodsMinor','shippingMinor','priceMinor','grossMinor','taxMinor'].some(key => !/^(0|[1-9][0-9]{0,15})$/.test(data.prices[key as 'goodsMinor']))) return invalid();
  const p=data.prices;
  if (BigInt(p.goodsMinor) <= 0n || BigInt(p.goodsMinor)+BigInt(p.shippingMinor) !== BigInt(p.priceMinor)
    || BigInt(p.priceMinor)+(p.taxMode==='exclusive'?BigInt(p.taxMinor):0n) !== BigInt(p.grossMinor)) return invalid();
  return { proposalId:data.proposalId,deliveryId,expectedVersion,quoteHash:data.quoteHash,prices:{...p},expiresAt:data.expiresAt,
    deliveryAt:data.deliveryAt,addressSummary:{country:data.addressSummary.country,masked:'Proposed shipping address'},chargePerformed:false,nativeVerified:false };
}
export function readPortalSignInSession(value: unknown): PortalSignInSession {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new CustomerPortalError('portal_unavailable', 503);
  const data = value as Record<string, unknown>;
  if (data.authenticated === false) return { authenticated: false };
  if (data.authenticated !== true || typeof data.csrfToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(data.csrfToken)
    || typeof data.expiresAt !== 'string' || !Number.isFinite(Date.parse(data.expiresAt)) || Date.parse(data.expiresAt) <= Date.now()) {
    throw new CustomerPortalError('portal_unavailable', 503);
  }
  return { authenticated: true, csrfToken: data.csrfToken, expiresAt: new Date(data.expiresAt).toISOString() };
}
export function safePortalAuthorizeUrl(value: unknown, origin: string): string {
  return safePortalOAuthUrl(value, origin, 'openid');
}
export function safePortalPaymentMethodAuthorizeUrl(value: unknown, origin: string): string {
  return safePortalOAuthUrl(value, origin, 'openid member:payment_methods:use');
}
function safePortalOAuthUrl(value: unknown, origin: string, scope: string): string {
  const invalid = () => { throw new CustomerPortalError('portal_unavailable', 503); };
  if (typeof value !== 'string' || value.length > 4096 || /[\p{Cc}\p{Cf}]/u.test(value)) return invalid();
  let url: URL, callback: URL;
  try { url = new URL(value); callback = new URL(url.searchParams.get('redirect_uri') || ''); } catch { return invalid(); }
  const allowed = ['client_id', 'redirect_uri', 'response_type', 'scope', 'state', 'code_challenge', 'code_challenge_method', 'nonce'];
  if (url.origin !== 'https://api.whop.com' || url.pathname !== '/oauth/authorize' || url.username || url.password || url.hash
    || [...url.searchParams.keys()].some(key => !allowed.includes(key) || url.searchParams.getAll(key).length !== 1)
    || url.searchParams.get('response_type') !== 'code' || url.searchParams.get('scope') !== scope
    || url.searchParams.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(url.searchParams.get('state') || '')
    || !/^[A-Za-z0-9_-]{43}$/.test(url.searchParams.get('code_challenge') || '')
    || !/^[A-Za-z0-9_-]{43}$/.test(url.searchParams.get('nonce') || '')
    || !/^app_[A-Za-z0-9]+$/.test(url.searchParams.get('client_id') || '')
    || callback.origin !== origin || callback.pathname !== '/api/customer-auth/callback' || callback.username || callback.password || callback.search || callback.hash) return invalid();
  return url.href;
}
export function readPortalPaymentMethodSetup(value: unknown): PortalPaymentMethodSetup {
  const data = value as Partial<PortalPaymentMethodSetup> | null;
  const invalid = () => { throw new CustomerPortalError('portal_unavailable', 503); };
  if (!data || typeof data.setupId !== 'string' || !['reserved','submitting','unknown','processing','requires_action','succeeded','canceled','conflict'].includes(data.state || '')
    || !Number.isSafeInteger(data.version) || data.version! < 0 || typeof data.nativeVerified !== 'boolean'
    || data.nativeVerified !== (data.state === 'succeeded')) return invalid();
  resourceId(data.setupId);
  if (data.clientSecret !== undefined && (data.state !== 'requires_action' || typeof data.clientSecret !== 'string'
    || !/^sint_[A-Za-z0-9]+_secret_[\x21-\x7e]{1,4000}$/.test(data.clientSecret))) return invalid();
  return { setupId: data.setupId, state: data.state!, version: data.version!, nativeVerified: data.nativeVerified,
    ...(data.clientSecret ? { clientSecret: data.clientSecret } : {}) };
}
export function readPortalPaymentMethodStatus(value: unknown, expectedReturnUrl?: string): PortalPaymentMethodStatus {
  const data = value as Partial<PortalPaymentMethodStatus> | null;
  const invalid = () => { throw new CustomerPortalError('portal_unavailable', 503); };
  if (!data || !['buyer_sign_in_required', 'buyer_oauth_consent_required', 'buyer_oauth_authorized_setup_unavailable','buyer_oauth_setup_ready'].includes(data.state || '')
    || typeof data.consentAvailable !== 'boolean' || typeof data.setupCreationAvailable !== 'boolean'
    || typeof data.replacementImplemented !== 'boolean' || typeof data.nativeVerified !== 'boolean') return invalid();
  if (data.replacementImplemented && (data.version === undefined || data.state === 'buyer_oauth_authorized_setup_unavailable')) return invalid();
  if (data.version !== undefined && (!Number.isSafeInteger(data.version) || data.version < 0)) return invalid();
  if (data.nativeVerified && (!data.replacementImplemented || !data.version)) return invalid();
  if (data.setupCreationAvailable && (data.state !== 'buyer_oauth_setup_ready' || !data.replacementImplemented || !data.consentAvailable
    || data.version === undefined || !/^biz_[A-Za-z0-9]+$/.test(data.paymentAccountId || '') || data.paymentAccountId === 'biz_9mMz04b8KEJcd7'
    || !expectedReturnUrl || data.returnUrl !== expectedReturnUrl || !data.returnUrl.startsWith('https://'))) return invalid();
  return { state: data.state!, consentAvailable: data.consentAvailable, setupCreationAvailable: data.setupCreationAvailable,
    replacementImplemented: data.replacementImplemented, nativeVerified: data.nativeVerified,
    ...(data.version !== undefined ? { version: data.version } : {}), ...(data.setup ? { setup: readPortalPaymentMethodSetup(data.setup) } : {}),
    ...(data.setupCreationAvailable ? { paymentAccountId: data.paymentAccountId, returnUrl: data.returnUrl } : {}) };
}
export function createCustomerPortalClient(storeId: string, transport: PortalTransport = fetch) {
  const base = storePath(storeId);
  async function request<T>(path: string, session?: PortalSession, method = 'GET', body?: unknown, extraHeaders?: Record<string, string>): Promise<T> {
    const response = await transport(`${base}/${path}`, { method, credentials: 'same-origin', cache: 'no-store', referrerPolicy: 'no-referrer',
      headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(session ? { 'X-Mulch-Portal-Token': session.token, ...(method === 'GET' ? {} : { 'X-Mulch-Portal-Csrf': session.csrfToken }) } : {}), ...extraHeaders },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    let data: unknown;
    try { data = await response.json(); } catch { throw new CustomerPortalError('portal_unavailable', response.status); }
    if (!response.ok) throw new CustomerPortalError(typeof data === 'object' && data && 'error' in data ? String(data.error) : 'portal_unavailable', response.status);
    return data as T;
  }
  return {
    exchange: (access: string) => request<PortalSession>('exchange', undefined, 'POST', { access, accepted: true, policyVersion: customerPortalPolicy }),
    signInSession: async () => readPortalSignInSession(await request<unknown>('sign-in-session')),
    startSignIn: async (accepted: boolean, origin = window.location.origin) => {
      if (accepted !== true) throw new CustomerPortalError('portal_confirmation_required', 400);
      const value = await request<{ authorizeUrl?: unknown }>('sign-in-start', undefined, 'POST', { accepted: true, policyVersion: customerPortalPolicy });
      return safePortalAuthorizeUrl(value?.authorizeUrl, origin);
    },
    signIn: (csrf: string) => request<PortalSession>('sign-in', undefined, 'POST', { accepted: true, policyVersion: customerPortalPolicy }, { 'X-Mulch-Customer-CSRF': csrf }),
    subscriptions: (session: PortalSession) => request<{ subscriptions: PortalSubscription[]; nativeVerified: boolean }>('subscriptions', session),
    deliveries: (session: PortalSession, subscriptionId: string) => request<{ deliveries: PortalDelivery[] }>(`subscriptions/${resourceId(subscriptionId)}/deliveries`, session),
    quoteDelivery: async (session: PortalSession, subscriptionId: string, deliveryId: string,
      input: { requestId: string; expectedVersion: number; address: PortalDeliveryAddress; deliveryAt: string }) => {
      resourceId(input.requestId);
      return readPortalDeliveryProposal(await request<unknown>(`subscriptions/${resourceId(subscriptionId)}/deliveries/${resourceId(deliveryId)}/quote`,session,'POST',input),deliveryId,input.expectedVersion);
    },
    scheduleDelivery: (session: PortalSession,subscriptionId:string,input:{requestId:string;confirmed:true;deliveryAt:string}) => {
      resourceId(input.requestId);return request<{delivery:PortalDelivery;chargePerformed:false;nativeVerified:false}>(`subscriptions/${resourceId(subscriptionId)}/deliveries`,session,'POST',input);
    },
    paymentMethodStatus: async (session: PortalSession, subscriptionId: string, origin = typeof window === 'undefined' ? '' : window.location.origin) => readPortalPaymentMethodStatus(
      await request<unknown>(`subscriptions/${resourceId(subscriptionId)}/payment-method`, session), `${origin}/customer-portal/${storeId}`),
    createPaymentMethodSetup: async (session: PortalSession, subscriptionId: string, csrf: string,
      input: { requestId: string; confirmationToken: string; expectedVersion: number; accepted: boolean }) => {
      resourceId(input.requestId);
      if (input.accepted !== true || !/^[A-Za-z0-9_-]{43}$/.test(csrf) || !/^ctok_[A-Za-z0-9]{1,512}$/.test(input.confirmationToken)
        || !Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0) throw new CustomerPortalError('portal_consent_required', 400);
      return readPortalPaymentMethodSetup(await request<unknown>(`subscriptions/${resourceId(subscriptionId)}/payment-method/setup`, session, 'POST',
        { ...input, allowOffSession: true, policyVersion: customerPortalPolicy }, { 'X-Mulch-Customer-CSRF': csrf }));
    },
    completePaymentMethodSetup: async (session: PortalSession, subscriptionId: string, csrf: string, setupId: string) => {
      if (!/^[A-Za-z0-9_-]{43}$/.test(csrf)) throw new CustomerPortalError('csrf_invalid', 403);
      return readPortalPaymentMethodSetup(await request<unknown>(`subscriptions/${resourceId(subscriptionId)}/payment-method/setups/${resourceId(setupId)}/complete`,
        session, 'POST', {}, { 'X-Mulch-Customer-CSRF': csrf }));
    },
    beginPaymentMethodConsent: async (session: PortalSession, subscriptionId: string, csrf: string, accepted: boolean, origin = window.location.origin) => {
      if (accepted !== true || !/^[A-Za-z0-9_-]{43}$/.test(csrf)) throw new CustomerPortalError('portal_consent_required', 400);
      const value = await request<{ authorizeUrl?: unknown; setupCreationAvailable?: unknown; replacementImplemented?: unknown }>(
        `subscriptions/${resourceId(subscriptionId)}/payment-method/consent`, session, 'POST',
        { accepted: true, allowOffSession: true, policyVersion: customerPortalPolicy }, { 'X-Mulch-Customer-CSRF': csrf });
      if (value.setupCreationAvailable !== false || value.replacementImplemented !== false) throw new CustomerPortalError('portal_unavailable', 503);
      return safePortalPaymentMethodAuthorizeUrl(value.authorizeUrl, origin);
    },
    perform: (session: PortalSession, action: PendingPortalAction) => {
      const { subscriptionId, deliveryId, type, ...body } = action;
      resourceId(action.requestId);
      return request<PortalAction>(`subscriptions/${resourceId(subscriptionId)}/${type === 'delivery' ? `deliveries/${resourceId(deliveryId || '')}` : type}`,
        session, type === 'delivery' ? 'PATCH' : 'POST', body);
    },
    createRetentionIntent: async (subscriptionId: string, csrf: string, requestId: string, origin = typeof window === 'undefined' ? '' : window.location.origin) => {
      resourceId(subscriptionId); resourceId(requestId);
      if (!/^[A-Za-z0-9_-]{43}$/.test(csrf)) throw new CustomerPortalError('csrf_invalid', 403);
      const response = await transport(`/api/customer-upsells/subscriptions/${subscriptionId}/cancellation-intents`, {
        method: 'POST', credentials: 'same-origin', cache: 'no-store', referrerPolicy: 'no-referrer',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-Mulch-Customer-CSRF': csrf },
        body: JSON.stringify({ requestId, requested: true })
      });
      let data: unknown;
      try { data = await response.json(); } catch { throw new CustomerPortalError('portal_unavailable', response.status); }
      if (!response.ok) throw new CustomerPortalError(typeof data === 'object' && data && 'error' in data ? String((data as { error?: unknown }).error) : 'portal_unavailable', response.status);
      const value = data as { id?: unknown; token?: unknown; expiresAt?: unknown; cancellationPerformed?: unknown } | null;
      if (!value || typeof value.id !== 'string' || typeof value.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value.token)
        || value.cancellationPerformed !== false || typeof value.expiresAt !== 'string' || !Number.isFinite(Date.parse(value.expiresAt)) || Date.parse(value.expiresAt) <= Date.now()) {
        throw new CustomerPortalError('portal_unavailable', 503);
      }
      resourceId(value.id);
      return `${origin}/customer-offers/cancellation-intents/${value.id}#token=${value.token}`;
    },
    action: (session: PortalSession, actionId: string) => request<PortalAction>(`actions/${resourceId(actionId)}`, session),
    logout: (session: PortalSession) => request<{ revoked: true }>('logout', session, 'POST', {}),
  };
}
export function readCustomerPortalAccessFragment(location: Pick<Location, 'hash'>): string {
  const params = new URLSearchParams(location.hash.replace(/^#/, ''));
  const values = params.getAll('access');
  return values.length === 1 && [...params.keys()].every(key => key === 'access') && /^[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/i.test(values[0]) ? values[0] : '';
}
