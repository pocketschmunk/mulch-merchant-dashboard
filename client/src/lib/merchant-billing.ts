import type { MerchantBillingSnapshot, Store } from '../types';
import type { Requester } from './api';
import { storePath } from './api';

export type MerchantBillingEnvironment = 'production' | 'sandbox';

// Public, login-protected Whop entry points. No credentials, buyer IDs or
// privileged manage_url scope is needed. Never guess a sandbox portal path.
export function merchantBillingDestination(environment: MerchantBillingEnvironment) {
  if (environment !== 'production' && environment !== 'sandbox') throw new Error('Unknown merchant billing environment.');
  return environment === 'sandbox'
    ? { environment, url: 'https://sandbox.whop.com/' }
    : { environment, url: 'https://whop.com/@me/settings/memberships' };
}

export function shouldRecheckMerchantAccess(authenticated: boolean | undefined, gate: 'login' | 'purchase' | 'dashboard', visible = true): boolean {
  return authenticated === true && visible && (gate === 'dashboard' || gate === 'purchase');
}

export function currentMerchantBilling(value: unknown, store: Store, now = Date.now()): value is MerchantBillingSnapshot {
  if (!value || typeof value !== 'object' || store.planStatus !== 'active') return false;
  const item = value as Record<string, unknown>;
  return item.storeId === store.id && item.plan === store.plan && item.planStatus === 'active'
    && ['paidAccessUntil', 'verificationExpiresAt'].every(key => typeof item[key] === 'string'
      && /^\d{4}-\d{2}-\d{2}T/.test(item[key] as string) && Date.parse(item[key] as string) > now);
}

export async function loadMerchantBilling(api: Requester, store: Store, isCurrent = () => true, clock = Date.now): Promise<MerchantBillingSnapshot | null> {
  if (store.planStatus !== 'active' || !isCurrent()) return null;
  const result = await api<unknown>(storePath(store.id, 'billing'));
  if (!isCurrent()) return null;
  if (!currentMerchantBilling(result, store, clock())) throw new Error('Current billing details could not be verified for the selected paid store. Refresh payment verification.');
  // Retain only the rendered owned-store proof; no raw provider fields/invoices.
  return { storeId: result.storeId, plan: result.plan, planStatus: result.planStatus,
    paidAccessUntil: result.paidAccessUntil, verificationExpiresAt: result.verificationExpiresAt };
}
