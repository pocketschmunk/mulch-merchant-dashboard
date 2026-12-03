import type { Check } from '../types';
import type { Requester } from './api';
import { describeError, storePath } from './api';

const ids = new Set(['plan', 'shopify', 'country', 'consent', 'payments', 'review', 'ledger', 'runtime', 'ai-mcp', 'sandbox-capture', 'sandbox-fees', 'sandbox-order']);
const statuses = new Set(['missing', 'configured', 'verified', 'blocked']);
const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown, maximum: number): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= maximum && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value);

export function readSetupChecks(value: unknown, storeId: string): Check[] {
  const invalid = () => new Error('Setup evidence could not be verified for the selected store. Refresh checks or sign in again.');
  if (!storeId || !record(value) || value.storeId !== storeId || !Array.isArray(value.checks) || value.checks.length < 1 || value.checks.length > ids.size) throw invalid();
  const seen = new Set<string>();
  const checks = value.checks.map((item: unknown): Check => {
    if (!record(item) || typeof item.id !== 'string' || !ids.has(item.id) || seen.has(item.id) || typeof item.status !== 'string' || !statuses.has(item.status) || !text(item.label, 200) || !text(item.detail, 2000)) throw invalid();
    seen.add(item.id);
    return { id: item.id, label: item.label, status: item.status as Check['status'], detail: item.detail };
  });
  if (!checks.some(check => check.id === 'plan' && check.status === 'verified')) throw invalid();
  return checks;
}

export interface SetupCheckState { checks: Check[] | null; busy: boolean; error: string }
export const initialSetupCheckState: SetupCheckState = { checks: null, busy: false, error: '' };

export function createSetupCheckController({ storeId, api, isCurrent, onState }: {
  storeId: string; api: Requester; isCurrent: () => boolean; onState: (state: SetupCheckState) => void;
}) {
  let active = false;
  let generation = 0;
  const current = (request: number) => active && isCurrent() && generation === request;
  async function refresh() {
    if (!active || !isCurrent()) return;
    const request = ++generation;
    onState({ checks: null, busy: true, error: '' });
    try {
      const response = await api<unknown>(storePath(storeId, 'setup-check'));
      if (!current(request)) return;
      const checks = readSetupChecks(response, storeId);
      onState({ checks, busy: false, error: '' });
    } catch (error) {
      if (current(request)) onState({ checks: null, busy: false, error: describeError(error) });
    }
  }
  return {
    activate() { active = true; return refresh(); },
    refresh,
    dispose() { active = false; generation += 1; },
  };
}

export const setupCheckActions: Record<string, { label: string; path: string }> = {
  plan: { label: 'Manage plan & billing', path: '/dashboard/settings/billing' },
  shopify: { label: 'Open Store & Shopify', path: '/dashboard/settings/shopify' },
  country: { label: 'Review this store', path: '/dashboard/settings/stores' },
  consent: { label: 'Review fee-policy consent', path: '/dashboard/settings/payments' },
  payments: { label: 'Review payment verification', path: '/dashboard/settings/payments' },
  ledger: { label: 'Review payment evidence', path: '/dashboard/analytics/orders' },
  'sandbox-capture': { label: 'View sandbox sales', path: '/dashboard/analytics/orders' },
  'sandbox-fees': { label: 'View collected sandbox fees', path: '/dashboard/analytics/orders' },
  'sandbox-order': { label: 'View Shopify TEST order evidence', path: '/dashboard/analytics/orders' },
};
