import type { Access, Session, Store } from '../types';
import { validStoreAccess } from './access';
import { paidGate } from './routes';

export const SHOPIFY_SETUP_PATH = '/dashboard/settings/shopify';
export type CheckoutPlan = 'standard' | 'premium';
const STORE_HINT_KEY = 'mulch-onboarding-store-hint-v1';
const MAX_HINT_PART = 128;
const opaqueHintId = (value: unknown): value is string => typeof value === 'string' && value.length <= MAX_HINT_PART && /^[A-Za-z0-9_-]+$/.test(value);

export function safeCheckoutPlan(value: unknown): CheckoutPlan | null {
  return value === 'standard' || value === 'premium' ? value : null;
}
export function checkoutPlanQuery(plan: CheckoutPlan | null): string {
  return plan ? `?plan=${plan}` : '';
}
export function rememberStoreHint(userId: string | undefined, storeId: string): void {
  if (!opaqueHintId(userId) || !opaqueHintId(storeId)) return;
  try { sessionStorage.setItem(STORE_HINT_KEY, JSON.stringify({ v: 1, userId, storeId })); } catch { /* optional continuation only */ }
}
export function clearStoreHint(): void { try { sessionStorage.removeItem(STORE_HINT_KEY); } catch { /* optional continuation only */ } }
export function readStoreHint(userId: string | undefined, stores: Store[], access: Access | null): string {
  if (!opaqueHintId(userId)) return '';
  try {
    const raw = sessionStorage.getItem(STORE_HINT_KEY);
    if (!raw || raw.length > 512) return '';
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'storeId,userId,v') return '';
    const hint = value as { v?: unknown; userId?: unknown; storeId?: unknown };
    if (hint.v !== 1 || hint.userId !== userId || !opaqueHintId(hint.storeId)) return '';
    return stores.some(store => store.id === hint.storeId && validStoreAccess(store, access)) ? hint.storeId : '';
  } catch { return ''; }
}

// Only current server-returned access and store metadata choose the first screen.
export function authenticatedLandingPath(session: Session | null, access: Access | null, stores: Store[], preferredStoreId = ''): string {
  const gate = paidGate(session, access);
  if (gate === 'login') return '/login';
  if (gate === 'purchase') return '/purchase';
  const owned = stores.filter(store => validStoreAccess(store, access));
  const store = preferredStoreId ? owned.find(item => item.id === preferredStoreId) : owned[0];
  return store?.readiness.shopify === 'verified' ? '/dashboard' : SHOPIFY_SETUP_PATH;
}

export function isDashboardEntryPath(path: string, includeDashboardRoot = false): boolean {
  return ['/', '/purchase', '/login', '/signup'].includes(path)
    || includeDashboardRoot && (path === '/dashboard' || path === '/dashboard/');
}
