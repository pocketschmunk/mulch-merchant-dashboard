import { request, storePath } from './api';
import type { Requester } from './api';

export const CUSTOMER_TRACKING_POLICY = 'mulch-tracking-2026-12-10';
export type CustomerTrackingConsent = {
  policyVersion: typeof CUSTOMER_TRACKING_POLICY;
  analytics: boolean;
  googleAnalytics: boolean;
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
};
export type CustomerTrackingStatus = {
  implemented: boolean; nativeVerified: boolean; policyVersion: string;
  firstParty: { available: boolean; schemaReady: boolean; reason?: string };
  destinations: { provider: 'meta' | 'google'; destinationId: string; configured: boolean; nativeVerified: boolean }[];
  delivery: { provider: 'meta' | 'google'; state: string; count: number }[];
  receiptMeaning: string; scriptPath: string; retention: string;
};
export type CustomerTrackingStatistics = {
  period: '7d' | '30d' | '90d'; source: string;
  importedShopifyOrdersIncluded: false; browserPaymentsAuthoritative: false;
  analytics: { sessions: number; carts: number; checkouts: number; payment_attempts: number; paid: number;
    revenue_minor: string; fee_minor: string;
    series: { date: string; sessions: number; paid: number; revenue_minor: string }[] };
};
export const customerTrackingStatus = (storeId: string, requester: Requester = request) =>
  requester<CustomerTrackingStatus>(storePath(storeId, 'customer-tracking'));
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
