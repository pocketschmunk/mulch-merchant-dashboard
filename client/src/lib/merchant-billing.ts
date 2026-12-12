import type { MerchantBillingSnapshot, Store } from '../types';
import type { Requester } from './api';
import { storePath } from './api';

// Production-only, public login-protected buyer membership management entry.
// No credentials, buyer identifiers or privileged manage_url scope is needed.
export function merchantBillingDestination(environment: 'production') {
  if (environment !== 'production') throw new Error('Unknown merchant billing environment.');
  return { environment, url: 'https://whop.com/@me/settings/memberships' };
}

export function shouldRecheckMerchantAccess(authenticated: boolean | undefined, gate: 'login' | 'purchase' | 'dashboard', visible = true): boolean {
  return authenticated === true && visible && (gate === 'dashboard' || gate === 'purchase');
}

export function currentMerchantBilling(value: unknown, store: Store, now = Date.now()): value is MerchantBillingSnapshot {
  if (!value || typeof value !== 'object' || store.planStatus !== 'active') return false;
  const item = value as Record<string, unknown>;
  if (item.storeId !== store.id || item.plan !== store.plan || item.planStatus !== 'active') return false;
  if (store.accessSource === 'owner-admin' || store.accessSource === 'complimentary') {
    return store.plan === 'premium' && item.accessSource === store.accessSource
      && item.paidAccessUntil === null && item.verificationExpiresAt === null;
  }
  if (item.accessSource === 'owner-admin' || item.accessSource === 'complimentary') return false;
  return ['paidAccessUntil', 'verificationExpiresAt'].every(key => typeof item[key] === 'string'
    && /^\d{4}-\d{2}-\d{2}T/.test(item[key] as string) && Date.parse(item[key] as string) > now);
}

export async function loadMerchantBilling(api: Requester, store: Store, isCurrent = () => true, clock = Date.now): Promise<MerchantBillingSnapshot | null> {
  if (store.planStatus !== 'active' || !isCurrent()) return null;
  const result = await api<unknown>(storePath(store.id, 'billing'));
  if (!isCurrent()) return null;
  if (!currentMerchantBilling(result, store, clock())) throw new Error('Current billing details could not be verified for the selected store. Refresh payment verification.');
  // Retain only rendered owned-store proof; no raw provider fields/invoices.
  const item = result as MerchantBillingSnapshot;
  return { storeId: item.storeId, plan: item.plan, planStatus: item.planStatus,
    ...(item.accessSource ? { accessSource: item.accessSource } : {}),
    paidAccessUntil: item.paidAccessUntil, verificationExpiresAt: item.verificationExpiresAt };
}
