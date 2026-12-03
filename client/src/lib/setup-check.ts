import type { Requester } from './api';
import type { Check } from '../types';
import { storePath } from './api';

export interface SetupCheckScope { storeId: string; api: Requester; generation: number }
export function isCurrentSetupCheckRequest(captured: SetupCheckScope, current: SetupCheckScope) {
  return captured.storeId === current.storeId && captured.api === current.api && captured.generation === current.generation;
}
export async function loadSetupChecks(api: Requester, storeId: string) {
  return api<{ checks: Check[] }>(storePath(storeId, 'setup-check'));
}

// Navigation-only destinations. Never accept a redirect URL from status data.
export function setupCheckDestination(id: string): { label: string; path: string } | null {
  if (id === 'shopify') return { label: 'Open Store & Shopify', path: '/dashboard/settings/shopify' };
  if (['country', 'consent', 'whop-onboarding', 'whop-account', 'whop-verification', 'payments'].includes(id)) {
    return { label: 'Open Payments settings', path: '/dashboard/settings/payments' };
  }
  if (id === 'plan') return { label: 'Open Plan & billing', path: '/dashboard/settings/billing' };
  if (['review', 'ledger', 'runtime'].includes(id)) return { label: 'Read setup guidance', path: '/dashboard/help' };
  return null;
}
