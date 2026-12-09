import * as React from 'react';
import type { Requester } from '../lib/api';
import { describeError } from '../lib/api';
import { loadShopperOperations, COUNT_KEYS } from '../lib/shopper-operations';
import type { OperationsStatus, OperationKind } from '../lib/shopper-operations';
import { Badge, Loading, Notice, Panel } from '../components/UI';

const LABELS: Record<OperationKind, string> = { fee_review: 'Fee needs review', fee_pending: 'Collected fee not yet verified', order_review: 'Shopify order needs review', missing_order: 'Captured payment without a recorded Shopify order', completion_review: 'Completion needs operator review', stalled_job: 'Completion is overdue' };
export function ShopperOperationsPanel({ status, busy = false, error = '', refresh }: { status: OperationsStatus | null; busy?: boolean; error?: string; refresh?: () => void }) {
  const attention = status?.available && COUNT_KEYS.some(key => status.counts[key] > 0);
  return <Panel title="Payment operations" action={<button className="button small" disabled={busy || !refresh} onClick={refresh}>Refresh operations</button>}>
    <p className="muted">Read-only ledger and order checks. Refresh never submits a payment, creates an order or restarts a held completion.</p>
    {error && <Notice error>{error} The previous snapshot, if shown, may be stale.</Notice>}
    {!status ? !error && <Loading text="Checking saved payment operations…" /> : !status.available ? <Notice error>Payment operations is unavailable. No all-clear status is confirmed.</Notice> : <>
      <div className="data-row"><strong>{attention ? 'Payments need attention' : 'No current payment incidents detected'}</strong><Badge tone={attention ? 'warn' : 'good'}>{attention ? 'Review required' : 'Checked'}</Badge></div>
      <p className="fine-print">Fee reviews: {status.counts.feeReview}. Unverified collected fees: {status.counts.feePending}. Order reviews: {status.counts.orderReview}. Missing orders: {status.counts.missingOrders}. Completion reviews: {status.counts.completionReview}. Overdue jobs: {status.counts.stalledJobs}. A payment can appear in more than one category.</p>
      {status.incidents.map((item, index) => <div className="data-row" key={`${item.kind}:${item.id}:${index}`}><div><strong>{LABELS[item.kind]}</strong><p className="fine-print">{item.checkoutId ? `Checkout ${item.checkoutId}` : item.attemptId ? `Attempt ${item.attemptId}` : `Record ${item.id}`}</p>{item.observedAt && <p className="fine-print">Observed {item.observedAt}</p>}</div><Badge tone="warn">Review</Badge></div>)}
      {status.truncated && <Notice>This list is limited to 50 incidents. Counts include the full matching set; review remaining incidents through the operator workflow.</Notice>}
      <p className="fine-print">Checked {status.checkedAt}. This panel refreshes while visible. The server separately writes changed incident counts to Render logs; email and SMS delivery are not configured.</p>
    </>}
    <details><summary>Safe recovery steps</summary><ol>
      <li>Keep the original checkout, payment and Shopify order references. Ask the buyer not to pay again while the outcome is uncertain.</li>
      <li>For a missing or uncertain Shopify order, inspect the original order reference in Shopify. A missing search result does not authorize another order write.</li>
      <li>For fee issues, compare the original provider payment’s collected application fee with the ledger. Do not create a top-up charge, transfer or replacement checkout.</li>
      <li>Escalate held or exhausted jobs to Mulch. This panel cannot clear holds or replay them. Refunds require the owner’s separate approval and remain contact-only.</li>
    </ol><p className="fine-print">If incidents increase, pause affected storefront checkout. Do not redirect buyers to Shop Pay or native Shopify checkout.</p></details>
  </Panel>;
}
export function ShopperOperations({ storeId, api }: { storeId: string; api: Requester }) {
  const [result, setResult] = React.useState<{ storeId: string; api: Requester; status: OperationsStatus | null; error: string; busy: boolean } | null>(null);
  const refreshRef = React.useRef<(() => void) | null>(null);
  React.useEffect(() => {
    let active = true, pending = false, timer: ReturnType<typeof setTimeout> | undefined;
    setResult({ storeId, api, status: null, error: '', busy: false });
    const schedule = () => { if (active && document.visibilityState !== 'hidden') timer = setTimeout(() => { void refresh(); }, 60000); };
    async function refresh() {
      if (!active || pending || document.visibilityState === 'hidden') return;
      if (timer) clearTimeout(timer); pending = true;
      setResult(old => ({ storeId, api, status: old?.storeId === storeId && old.api === api ? old.status : null, error: '', busy: true }));
      try {
        const status = await loadShopperOperations(api, storeId);
        if (active) setResult({ storeId, api, status, error: '', busy: false });
      } catch (error) {
        if (active) setResult(old => ({ storeId, api, status: old?.storeId === storeId && old.api === api ? old.status : null, error: describeError(error), busy: false }));
      } finally { pending = false; schedule(); }
    }
    const visible = () => { if (timer) clearTimeout(timer); if (document.visibilityState !== 'hidden') void refresh(); };
    refreshRef.current = () => { void refresh(); }; document.addEventListener('visibilitychange', visible); void refresh();
    return () => { active = false; if (timer) clearTimeout(timer); document.removeEventListener('visibilitychange', visible); refreshRef.current = null; };
  }, [storeId, api]);
  const current = result?.storeId === storeId && result.api === api ? result : null;
  return <ShopperOperationsPanel status={current?.status ?? null} busy={current?.busy ?? true} error={current?.error ?? ''} refresh={() => refreshRef.current?.()} />;
}
