import { parseShopperCart } from './shopper-checkout';
import type { Requester } from './api';

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const PUBLIC = new RegExp(`^/engage/(link|survey)/(${UUID})$`, 'i');
export type EngagementRoute = { family: 'links' | 'surveys'; id: string };
export type EngagementSurvey = { id: string; question: string; answers: string[]; required: boolean; responseRecorded?: boolean };
export type EngagementPublic = { id: string; kind: 'buy-link' | 'survey'; title: string; consentVersion: string; question?: string; answers?: string[]; required?: boolean; productId?: string; quantity?: number };
export type EngagementVisit = { capability: string; launchId: string; checkoutUrl: string; survey: EngagementSurvey | null; experiment: { assignmentId: string; variant: 'A' | 'B' } | null };
export type EngagementPublication = { id: string; resourceId: string; kind: string; version: number; published: boolean; publishedAt: string; url: string | null };
export type EngagementStatus = { sourceImplemented: boolean; nativeVerified: boolean; schemaReady: boolean; configured: boolean; publications: EngagementPublication[]; surveyAnswers: { surveyId: string; answerIndex: number; responses: number }[]; experiments: { experimentId: string; variant: string; assignments: number; launches: number; verifiedOrders: number; capturedGrossMinor: string; convertedAssignments: number; averageOrderMinor: string | null; conversion: number | null }[]; message: string };
export type EngagementResource = { id: string; kind: string; title: string; version: number };
export function parseEngagementRoute(path: string): EngagementRoute | null {
  const match = PUBLIC.exec(path);
  return match ? { family: match[1] === 'link' ? 'links' : 'surveys', id: match[2] } : null;
}
export function engagementMerchantApi(api: Requester, storeId: string, csrf: string) {
  if (!new RegExp(`^${UUID}$`,'i').test(storeId)) throw new Error('Invalid engagement store.');
  const root = `/api/stores/${storeId}/customer-engagement`;
  return {
    status: () => api<EngagementStatus>(root),
    publish: (resource: EngagementResource, fields: { variantId?: string; designId?: string; experimentId?: string; surveyId?: string }) => api<{ id: string; url: string | null }>(`${root}/${resource.id}/publish`, { method: 'POST',csrf,body: { version: resource.version,confirmed: true,...fields } }),
    unpublish: (resourceId: string) => api<{ unpublished: true }>(`${root}/${resourceId}/unpublish`, { method: 'POST',csrf,body: { confirmed: true } }),
  };
}
export function engagementCheckoutUrl(value: unknown, expectedOrigin: string): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    if (url.origin !== expectedOrigin || !['http:','https:'].includes(url.protocol) || url.username || url.password || url.search
      || !new RegExp(`^/checkout/store/${UUID}$`,'i').test(url.pathname)) return null;
    const cart = parseShopperCart(url.hash);
    if (cart.items.length !== 1 || cart.items[0].quantity > 20) return null;
    return url.href;
  } catch { return null; }
}
export class EngagementError extends Error { constructor(message: string) { super(message); this.name = 'EngagementError'; } }
export function createEngagementPublicApi(transport: typeof fetch = fetch) {
  async function call<T>(route: EngagementRoute, action = '', body?: unknown, capability?: string, signal?: AbortSignal): Promise<T> {
    if (!new RegExp(`^${UUID}$`,'i').test(route.id) || !['links','surveys'].includes(route.family)
      || !['','visit','consent','answers'].includes(action)) throw new EngagementError('Invalid customer engagement route.');
    let response: Response;
    try { response = await transport(`/api/engagement/${route.family}/${route.id}${action ? `/${action}` : ''}`, {
      method: body === undefined ? 'GET' : 'POST',credentials: 'same-origin',cache: 'no-store',signal,
      headers: { Accept: 'application/json',...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(capability ? { 'X-Mulch-Engagement-Capability': capability } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }); } catch { throw new EngagementError('Customer engagement is unavailable. No response or payment was confirmed.'); }
    let value: unknown;
    try { value = await response.json(); } catch { throw new EngagementError('The customer engagement response could not be verified.'); }
    if (!response.ok) throw new EngagementError(typeof (value as { message?: unknown })?.message === 'string' ? (value as { message: string }).message : 'The customer resource is unavailable.');
    return value as T;
  }
  return {
    read: (route: EngagementRoute, signal?: AbortSignal) => call<EngagementPublic>(route,'',undefined,undefined,signal),
    visit: (route: EngagementRoute, capability?: string) => call<EngagementVisit>(route,'visit',{consent:true},capability),
    consent: (route: EngagementRoute, capability?: string) => call<{capability:string}>(route,'consent',{consent:true},capability),
    answer: (id: string, answerIndex: number, capability?: string) => call<{recorded:true;duplicate:boolean}>({family:'surveys',id},'answers',{answerIndex},capability),
  };
}
