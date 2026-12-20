import { request, storePath } from './api';
import type { Requester } from './api';

export const CUSTOMER_TRACKING_POLICY = 'mulch-tracking-2026-12-10';
export type CustomerTrackingConsent = {
  policyVersion: typeof CUSTOMER_TRACKING_POLICY;
  analytics: boolean;
  googleAnalytics: boolean;
  googleAds?: boolean;
  browserTags?: boolean;
  metaAds: boolean;
  adUserData: boolean;
  adPersonalization: boolean;
};
export type CustomerTrackingResult = { recorded: boolean; duplicate?: boolean; queued?: number; reason?: string };
export type CustomerTrackingBrowser = {
  policyVersion: string;
  setConsent(value: CustomerTrackingConsent): Promise<{ sessionId?: string; revoked?: boolean }>;
  revoke(): Promise<{ revoked: boolean }>;
  trackCart(cartId: string): Promise<CustomerTrackingResult>;
  trackCheckout(checkoutId: string, genuineCheckoutToken: string): Promise<CustomerTrackingResult>;
  trackPaymentAttempt(checkoutId: string, genuineCheckoutToken: string): Promise<CustomerTrackingResult>;
  trackVerifiedPayment(checkoutId: string, genuineCheckoutToken: string): Promise<CustomerTrackingResult>;
};
export type TrackingProvider = 'meta' | 'google' | 'google_ads';
export type TrackingDestination = { id: string; provider: TrackingProvider; destinationId: string; mode: 'server' | 'browser' | 'both';
  credentialPresent: boolean; enabled: boolean; validationState: 'local_valid' | 'verified_read' | 'payload_valid' | 'rejected' | 'unknown';
  checkedAt: string | null; nativeVerified: false; verificationMeaning: string };
export type TrackingDestinationInput = { requestId: string; provider: TrackingProvider; destinationId: string; mode: TrackingDestination['mode'];
  secret?: string; graphVersion?: string; region?: 'global' | 'eu' };
export type CustomerTrackingStatus = {
  destinationSchemaReady?: boolean; credentialStorageReady?: boolean; configuration?: TrackingDestination[];
  implemented: boolean; nativeVerified: boolean; policyVersion: string;
  firstParty: { available: boolean; schemaReady: boolean; reason?: string };
  destinations: { provider: 'meta' | 'google'; destinationId: string; configured: boolean; nativeVerified: boolean;
    issue?: string | null; protocol?: string; receiptMeaning?: string }[];
  delivery: { provider: 'meta' | 'google'; state: string; count: number; issue?: string | null;
    maximum_attempts?: number; last_updated_at?: string | null }[];
  deliveryPolicy?: { unknownOutcomeReplay: false; metaMaximumAttempts: 5; googleMaximumAttempts: 1;
    googleDestination: string; googleRevenue: string };
  receiptMeaning: string; scriptPath: string; retention: string;
};
export type CustomerTrackingStatistics = {
  period: '7d' | '30d' | '90d'; source: string;
  importedShopifyOrdersIncluded: false; browserPaymentsAuthoritative: false;
  analytics: { sessions: number; carts: number; checkouts: number; payment_attempts: number; paid: number;
    revenue_minor: string; fee_minor: string;
    series: { date: string; sessions: number; paid: number; revenue_minor: string }[] };
};
const deliveryStates = ['pending','sending','received','rejected','unknown','cancelled','exhausted'];
const deliveryIssues = ['consent_revoked','publication_unavailable','destination_unavailable','expired','provider_rejected','provider_unknown','provider_retry','retry_exhausted'];
const destinationIssues = ['delivery_disabled','approval_missing','destination_invalid','credentials_unavailable'];
export function customerTrackingDeliveryLabel(item: Pick<CustomerTrackingStatus['delivery'][number], 'provider' | 'state'>): string {
  if (!deliveryStates.includes(item.state)) return 'Unavailable';
  if (item.state === 'received') return item.provider === 'meta' ? 'Meta accepted the event; attribution unverified' : 'Google received HTTP request; validation and reporting unverified';
  return ({ pending: 'Queued', sending: 'Sending', rejected: 'Rejected; not replayed', unknown: 'Outcome unknown; never replayed',
    cancelled: 'Cancelled; not sent again', exhausted: 'Retry limit reached; not replayed' } as Record<string, string>)[item.state] ?? 'Unavailable';
}
export function customerTrackingIssueLabel(issue?: string | null): string {
  if (!destinationIssues.includes(issue ?? '') && !deliveryIssues.includes(issue ?? '')) return '';
  return ({ delivery_disabled: 'External delivery is disabled', approval_missing: 'Operator approval is missing', destination_invalid: 'Destination ID is invalid',
    credentials_unavailable: 'Approved exact-store server credentials are unavailable', consent_revoked: 'Consent expired or revoked',
    publication_unavailable: 'Original publication is unavailable', destination_unavailable: 'Original destination is unavailable',
    expired: 'Provider event age limit exceeded', provider_rejected: 'Provider rejected the request', provider_unknown: 'Delivery could not be confirmed',
    provider_retry: 'Explicit retryable Meta response', retry_exhausted: 'Maximum retry count reached' } as Record<string, string>)[issue ?? ''] ?? '';
}
/** Do not render arbitrary provider error text, objects or unearned native-verification flags. */
export function parseCustomerTrackingStatus(input: unknown, storeId: string): CustomerTrackingStatus {
  const value = input as CustomerTrackingStatus;
  const provider = (name: unknown) => name === 'meta' || name === 'google';
  if (!value || value.implemented !== true || value.nativeVerified !== false || value.policyVersion !== CUSTOMER_TRACKING_POLICY
    || typeof value.firstParty?.available !== 'boolean' || typeof value.firstParty?.schemaReady !== 'boolean'
    || value.scriptPath !== `/api/tracking/stores/${storeId}/script.js` || !Array.isArray(value.destinations) || value.destinations.length > 2
    || !Array.isArray(value.delivery) || value.delivery.length > 128) throw new Error('Current tracking status is unavailable.');
  const destinations = value.destinations.map(item => {
    if (!item || !provider(item.provider) || typeof item.configured !== 'boolean' || item.nativeVerified !== false
      || typeof item.destinationId !== 'string' || !/^[A-Za-z0-9_-]{0,100}$/.test(item.destinationId)) throw new Error('Current tracking destination is unavailable.');
    if (item.configured && !(item.provider === 'meta' ? /^[1-9][0-9]{1,30}$/.test(item.destinationId)
      : /^G-[A-Z0-9]{4,30}$/.test(item.destinationId))) throw new Error('Current tracking destination is unavailable.');
    return { provider: item.provider, destinationId: item.destinationId, configured: item.configured, nativeVerified: false,
      issue: destinationIssues.includes(item.issue ?? '') ? item.issue : item.configured ? null : 'credentials_unavailable' };
  });
  if (new Set(destinations.map(item => item.provider)).size !== destinations.length) throw new Error('Current tracking destination is unavailable.');
  const delivery = value.delivery.map(item => {
    if (!item || !provider(item.provider) || !deliveryStates.includes(item.state) || !Number.isInteger(item.count) || item.count < 0
      || (item.maximum_attempts !== undefined && (!Number.isInteger(item.maximum_attempts) || item.maximum_attempts < 0 || item.maximum_attempts > 5))) throw new Error('Current delivery receipts are unavailable.');
    return { provider: item.provider, state: item.state, count: item.count,
      issue: deliveryIssues.includes(item.issue ?? '') ? item.issue : null, maximum_attempts: item.maximum_attempts,
      last_updated_at: typeof item.last_updated_at === 'string' && Number.isFinite(Date.parse(item.last_updated_at)) ? new Date(item.last_updated_at).toISOString() : null };
  });
  return { implemented: true, nativeVerified: false, policyVersion: CUSTOMER_TRACKING_POLICY,
    firstParty: { available: value.firstParty.available, schemaReady: value.firstParty.schemaReady,
      ...(!value.firstParty.available ? { reason: 'Tracking is disabled, its exact-store authority is absent, or the required migration is not installed.' } : {}) },
    destinations, delivery, scriptPath: value.scriptPath, destinationSchemaReady: value.destinationSchemaReady === true,
    credentialStorageReady: value.credentialStorageReady === true, configuration: parseTrackingDestinations(value.configuration ?? []),
    receiptMeaning: 'received is transport/provider acceptance, not attributed analytics reporting',
    retention: 'Consent expires after 24 hours; Mulch collects no contact details or addresses; consented provider browser tags may use cookies.',
    deliveryPolicy: { unknownOutcomeReplay: false, metaMaximumAttempts: 5, googleMaximumAttempts: 1,
      googleDestination: 'GA4 only; not a Google Ads conversion action',
      googleRevenue: 'Net goods value only with verified item prices; tax-inclusive or order-discounted receipts without net allocation are count-only' } };
}
export const customerTrackingStatus = async (storeId: string, requester: Requester = request) =>
  parseCustomerTrackingStatus(await requester<unknown>(storePath(storeId, 'customer-tracking')), storeId);
export const customerTrackingStatistics = (storeId: string, period: CustomerTrackingStatistics['period'] = '30d', requester: Requester = request) =>
  requester<CustomerTrackingStatistics>(`${storePath(storeId, 'customer-tracking/statistics')}?period=${period}`);

/** Parent storefront/consent manager loads this anonymous script on the verified
 * published origin, then passes ACTUAL explicit purpose choices to setConsent.
 * Loading alone does not create identifiers, cookies, storage, events or provider tags.
 * Checkout/payment calls require the genuine buyer capability, never merchant credentials.
 */
export function customerTrackingScriptDescriptor(storeId: string, appOrigin: string) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(storeId)) throw new Error('A canonical store ID is required.');
  const origin = new URL(appOrigin);
  if (origin.protocol !== 'https:' || origin.origin !== appOrigin || origin.username || origin.password || origin.port) throw new Error('An exact HTTPS application origin is required.');
  return { src: `${appOrigin}/api/tracking/stores/${storeId}/script.js`, crossOrigin: 'anonymous' as const, referrerPolicy: 'origin' as const };
}
export function customerTrackingBrowser(target: Window = window): CustomerTrackingBrowser | null {
  const candidate = (target as Window & { MulchTracking?: CustomerTrackingBrowser }).MulchTracking;
  return candidate?.policyVersion === CUSTOMER_TRACKING_POLICY && typeof candidate.setConsent === 'function' && typeof candidate.revoke === 'function' ? candidate : null;
}

export function parseTrackingDestinations(input: unknown): TrackingDestination[] {
  if (!Array.isArray(input) || input.length > 3) throw new Error('Current advertising configuration is unavailable.');
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const states = ['local_valid','verified_read','payload_valid','rejected','unknown'];
  const rows = input.map((row: TrackingDestination) => {
    if (!row || !uuid.test(row.id) || !['meta','google','google_ads'].includes(row.provider) || row.nativeVerified !== false
      || !['server','browser','both'].includes(row.mode) || !states.includes(row.validationState)
      || (row.provider !== 'meta' && row.mode === 'both') || (row.provider === 'google_ads' && row.mode !== 'browser')
      || (row.mode !== 'browser' && row.credentialPresent !== true)
      || typeof row.enabled !== 'boolean' || typeof row.credentialPresent !== 'boolean'
      || !(row.provider === 'meta' ? /^[1-9][0-9]{1,30}$/.test(row.destinationId) : row.provider === 'google' ? /^G-[A-Z0-9]{4,30}$/.test(row.destinationId)
        : /^AW-[1-9][0-9]{1,19}\/[A-Za-z0-9_-]{1,80}$/.test(row.destinationId))) throw new Error('Current advertising configuration is unavailable.');
    const meanings = ['pixel-read-access-not-event-acceptance','payload-only-api-secret-not-validated','local-format-only-not-provider-proof',
      'public-tag-shape-only-no-provider-proof','credentials-unavailable','provider-validation-rejected','verification-outcome-unknown'];
    return { id:row.id,provider:row.provider,destinationId:row.destinationId,mode:row.mode,credentialPresent:row.credentialPresent,enabled:row.enabled,
      validationState:row.validationState,nativeVerified:false as const,checkedAt:typeof row.checkedAt === 'string' && Number.isFinite(Date.parse(row.checkedAt)) ? new Date(row.checkedAt).toISOString() : null,
      verificationMeaning:meanings.includes(row.verificationMeaning) ? row.verificationMeaning : 'local-format-only-not-provider-proof' };
  });
  if (new Set(rows.map(row => row.provider)).size !== rows.length) throw new Error('Current advertising configuration is unavailable.');
  return rows;
}
export async function saveTrackingDestination(storeId: string, input: TrackingDestinationInput, csrf: string, requester: Requester = request) {
  const result = await requester<{ destination: unknown }>(storePath(storeId,'customer-tracking/destinations'),{ method:'POST',body:input,csrf });
  return parseTrackingDestinations([result.destination])[0];
}
export async function verifyTrackingDestination(storeId: string, id: string, csrf: string, requester: Requester = request) {
  const result = await requester<{ destination: unknown }>(storePath(storeId,`customer-tracking/destinations/${id}/verify`),{ method:'POST',body:{},csrf });
  return parseTrackingDestinations([result.destination])[0];
}
export async function disconnectTrackingDestination(storeId: string, id: string, csrf: string, requester: Requester = request) {
  const result = await requester<{ disconnected: boolean; nativeVerified: false }>(storePath(storeId,`customer-tracking/destinations/${id}/disconnect`),{ method:'POST',body:{},csrf });
  if (result?.disconnected !== true || result.nativeVerified !== false) throw new Error('Disconnect was not confirmed.');
  return result;
}
