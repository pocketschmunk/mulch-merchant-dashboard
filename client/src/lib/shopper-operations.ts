import { storePath } from './api';
import type { Requester } from './api';

export const OPERATION_KINDS = ['fee_review', 'fee_pending', 'order_review', 'missing_order', 'completion_review', 'stalled_job'] as const;
export type OperationKind = typeof OPERATION_KINDS[number];
export const COUNT_KEYS = ['feeReview', 'feePending', 'orderReview', 'missingOrders', 'completionReview', 'stalledJobs'] as const;
export type OperationsStatus = {
  storeId: string; available: boolean; checkedAt: string;
  counts: Record<typeof COUNT_KEYS[number], number>;
  incidents: { id: string; checkoutId: string | null; attemptId: string | null; kind: OperationKind; issue: string; observedAt: string | null }[];
  truncated: boolean; message: string;
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const timestamp = (value: unknown) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value));
export async function loadShopperOperations(api: Requester, storeId: string): Promise<OperationsStatus> {
  const value = await api<OperationsStatus>(storePath(storeId, 'shopper-operations'));
  if (!value || value.storeId !== storeId || typeof value.available !== 'boolean' || !timestamp(value.checkedAt) || typeof value.truncated !== 'boolean'
    || !value.counts || COUNT_KEYS.some(key => !Number.isSafeInteger(value.counts[key]) || value.counts[key] < 0)
    || !Array.isArray(value.incidents) || value.incidents.length > 50
    || value.incidents.some(item => !item || !UUID.test(item.id) || !OPERATION_KINDS.includes(item.kind)
      || item.checkoutId !== null && !UUID.test(item.checkoutId) || item.attemptId !== null && !UUID.test(item.attemptId)
      || item.observedAt !== null && !timestamp(item.observedAt) || typeof item.issue !== 'string' || !/^[a-z_]{1,80}$/.test(item.issue))) {
    throw new Error('Payment operations status could not be verified. Refresh before acting; no recovery was started.');
  }
  // Render fixed local explanations, never provider-controlled status messages.
  return { ...value, message: value.available ? 'Saved ledger, Shopify order and completion queue evidence.' : 'Payment operations is unavailable. No all-clear status is confirmed.' };
}
