export const customerPortalPolicy = 'mulch-customer-portal-2026-12-10';
export type PortalTransport = typeof fetch;
export type PortalSession = { token: string; csrfToken: string; expiresAt: string; policyVersion: string };
export type PortalSignInSession = { authenticated: false } | { authenticated: true; csrfToken: string; expiresAt: string };
export type PortalSubscription = { id: string; title: string; status: string; currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean; paused: boolean; capabilities: { cancelAtPeriodEnd: boolean; pause: boolean; resume: boolean; delivery: boolean }; pauseReason: string | null };
export type PortalAddress = { name: string; line1: string; line2?: string; city: string; region?: string; postalCode: string; country: string };
export type PortalDelivery = { id: string; subscriptionId: string; state: string; version: number; deliveryAt: string; editable: boolean; address: PortalAddress | null;
  addressEditable?: boolean; addressReason?: string };
export type PortalPaymentMethodStatus = { state: 'buyer_sign_in_required' | 'buyer_oauth_consent_required' | 'buyer_oauth_authorized_setup_unavailable';
  consentAvailable: boolean; setupCreationAvailable: false; replacementImplemented: false; nativeVerified: false };
export type PortalAction = { id: string; type: 'cancel' | 'pause' | 'resume' | 'delivery'; state: 'submitting' | 'unknown' | 'succeeded' | 'rejected';
  result?: { subscription?: PortalSubscription; delivery?: PortalDelivery }; message?: string };
export type PendingPortalAction = { subscriptionId: string; type: PortalAction['type']; requestId: string; deliveryId?: string;
  expectedVersion?: number; address?: PortalAddress; deliveryAt?: string; confirmed: true };
export class CustomerPortalError extends Error { constructor(readonly code: string, readonly status: number) {
  super(({ portal_unauthorized: 'Customer access expired or was revoked. Request a new access link.', csrf_invalid: 'Customer access could not be verified. Reopen a new access link.',
    portal_action_unsupported: 'This action is not supported or verified for your subscription.', portal_delivery_immutable: 'Billed and past deliveries cannot be changed.',
    portal_delivery_pricing_required: 'Address changes need fresh tax/shipping pricing and consent to changed totals. No address or amount was changed.',
    portal_delivery_version_conflict: 'This delivery changed. Reload it before updating.', portal_idempotency_conflict: 'The request ID is bound to a different action.',
    portal_action_unresolved: 'An earlier action is unresolved. Check its status before submitting another action.', portal_rate_limited: 'Too many requests. Wait briefly and try again.' } as Record<string, string>)[code]
    ?? 'The customer portal operation could not be confirmed. No provider success is implied.');
} }
function storePath(storeId: string) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(storeId)) throw new CustomerPortalError('invalid_input', 400);
  return `/api/customer-portal/stores/${storeId}`;
}
function resourceId(id: string) { storePath(id); return id; }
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
export function readPortalPaymentMethodStatus(value: unknown): PortalPaymentMethodStatus {
  const data = value as Partial<PortalPaymentMethodStatus> | null;
  if (!data || !['buyer_sign_in_required', 'buyer_oauth_consent_required', 'buyer_oauth_authorized_setup_unavailable'].includes(data.state || '')
    || typeof data.consentAvailable !== 'boolean' || data.setupCreationAvailable !== false
    || data.replacementImplemented !== false || data.nativeVerified !== false) throw new CustomerPortalError('portal_unavailable', 503);
  return { state: data.state!, consentAvailable: data.consentAvailable, setupCreationAvailable: false, replacementImplemented: false, nativeVerified: false };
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
    paymentMethodStatus: async (session: PortalSession, subscriptionId: string) => readPortalPaymentMethodStatus(
      await request<unknown>(`subscriptions/${resourceId(subscriptionId)}/payment-method`, session)),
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
    action: (session: PortalSession, actionId: string) => request<PortalAction>(`actions/${resourceId(actionId)}`, session),
    logout: (session: PortalSession) => request<{ revoked: true }>('logout', session, 'POST', {}),
  };
}
export function readCustomerPortalAccessFragment(location: Pick<Location, 'hash'>): string {
  const params = new URLSearchParams(location.hash.replace(/^#/, ''));
  const values = params.getAll('access');
  return values.length === 1 && [...params.keys()].every(key => key === 'access') && /^[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/i.test(values[0]) ? values[0] : '';
}
