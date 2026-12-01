import { useCallback, useEffect, useRef, useState } from 'react';
import type { Requester } from '../lib/api';
import { describeError, storePath } from '../lib/api';
import type { Store } from '../types';
import { Badge, Notice, Panel } from '../components/UI';

export interface SandboxCheckoutAttempt {
  id: string;
  state: string;
  purchaseUrl?: string;
  paymentId?: string;
  recovery?: { available: boolean; used: boolean; outcome?: string };
  diagnosticRecovery?: { available: boolean; used: boolean; outcome?: string };
  order?: { id: string; name: string; test: boolean; total: string; currencyCode: string };
  message?: string;
}
export interface SandboxCheckoutStatus {
  enabled: boolean;
  configured: boolean;
  shopifyWriteReady: boolean;
  attempts: SandboxCheckoutAttempt[];
  message?: string;
}
type Operation = 'refreshing' | 'creating' | 'processing' | 'recovering' | 'diagnosing' | null;
type Props = { store: Store; csrf: string; api: Requester };

// Check the original authority too: URL.port normalizes an explicit :443 away.
export function safeSandboxCheckoutUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2048 || /[\u0000-\u0020\u007f\s\\#]/.test(value)
    || !/^https:\/\/sandbox\.whop\.com(?:[/?]|$)/.test(value)) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'sandbox.whop.com'
      && !url.username && !url.password && !url.port && !url.hash && url.href.length <= 2048
      ? url.href : null;
  } catch { return null; }
}

// Fixtures can render this surface without enabling the runtime component or making requests.
export function SandboxCheckoutPanel({ status, operation = null, error = '', retryCreate = false,
  canMutate = true, onCreate, onRefresh, onProcess, onRecover, onDiagnose }: {
  status: SandboxCheckoutStatus | null;
  operation?: Operation;
  error?: string;
  retryCreate?: boolean;
  canMutate?: boolean;
  onCreate?: () => void;
  onRefresh?: () => void;
  onProcess?: (attemptId: string) => void;
  onRecover?: (attemptId: string) => void;
  onDiagnose?: (attemptId: string) => void;
}) {
  const busy = operation !== null;
  const checkoutReady = !!status?.enabled && !!status.configured;
  return <Panel title="Customer checkout · fake payment only" action={
    <button type="button" className="button small" disabled={busy || !onRefresh} onClick={onRefresh}>Refresh status</button>
  }>
    <p>USD 10.00 · one custom item · fake payment only. No real charge. Not a subscription.</p>
    <p className="muted">This is a customer checkout test, not a Mulch membership checkout or native Shopify checkout. No live checkout fallback is available.</p>
    {error && <Notice error>{error}</Notice>}
    {retryCreate && <Notice>The previous create outcome is not confirmed. Clicking Create sandbox checkout retries the same request ID; it does not start a replacement test.</Notice>}
    {status ? <>
      <div className="readiness-list">
        <div className="data-row"><span>Server sandbox feature</span><Badge tone={status.enabled ? 'blue' : 'warn'}>{status.enabled ? 'Enabled' : 'Disabled'}</Badge></div>
        <div className="data-row"><span>Sandbox payment configuration</span><Badge tone={status.configured ? 'blue' : 'warn'}>{status.configured ? 'Configured' : 'Unconfigured'}</Badge></div>
        <div className="data-row"><span>Shopify test-order write permission</span><Badge tone={status.shopifyWriteReady ? 'blue' : 'warn'}>{status.shopifyWriteReady ? 'Server reports ready' : 'Not ready'}</Badge></div>
      </div>
      {!status.enabled && <Notice>The server has disabled sandbox checkout. No checkout creation or reconciliation is available.</Notice>}
      {!status.configured && <Notice>Sandbox payment credentials are not configured on the server. No checkout can be created; configuration is not payment verification.</Notice>}
      {!status.shopifyWriteReady && <Notice>Shopify test-order writes are not ready. Required authorization or write permission must be confirmed by the server before reconciliation; a fake checkout alone does not prove an order exists.</Notice>}
      {status.message && <Notice>{status.message}</Notice>}
    </> : <Notice>{operation === 'refreshing' ? 'Loading sandbox server status…' : 'Sandbox status is not available. Refresh status before creating a checkout.'}</Notice>}
    {!canMutate && <Notice>Your session has no CSRF token. Sign in again before creating or reconciling a test.</Notice>}
    <div className="row wrap">
      <button type="button" className="button" disabled={busy || !checkoutReady || !canMutate || !onCreate} onClick={onCreate}>Create sandbox checkout</button>
      {busy && <span role="status">{operation === 'creating' ? 'Creating sandbox checkout…' : operation === 'processing' ? 'Asking the server to verify payment / reconcile…' : operation === 'recovering' ? 'Running approved recovery once…' : operation === 'diagnosing' ? 'Running approved diagnostic once…' : 'Refreshing status…'}</span>}
    </div>
    <p className="fine-print">After a successful create, the next explicit Create click starts a new test. There is no polling or automatic replacement. For ambiguous, unknown or failed outcomes, refresh status and verify / reconcile the existing attempt before deciding to start another test.</p>
    <p className="muted">Opening a fake checkout or returning from it is not proof of payment. Verify payment / reconcile asks the backend to reverify the provider payment and reconcile a Shopify test order; the client never asserts that payment was made.</p>
    {status?.attempts.length ? <div className="table-scroll"><table>
      <caption>Sandbox attempts · server-reported test evidence only</caption>
      <thead><tr><th>Attempt</th><th>State</th><th>Payment reference</th><th>Order outcome</th><th>Reported total</th><th>Message</th><th>Actions</th></tr></thead>
      <tbody>{status.attempts.map(attempt => {
        const url = safeSandboxCheckoutUrl(attempt.purchaseUrl);
        const orderCreated = attempt.state === 'order_created';
        return <tr key={attempt.id}>
          <td>{attempt.id}</td>
          <td><Badge tone={orderCreated && attempt.order?.test ? 'blue' : 'warn'}>{attempt.state}</Badge></td>
          <td>{attempt.paymentId || 'Not reported'}</td>
          <td>{attempt.order ? <>{attempt.order.name || attempt.order.id}<br />
            <Badge tone={attempt.order.test ? 'blue' : 'warn'}>{attempt.order.test ? 'Test order' : 'Non-test order reported — stop and review'}</Badge>
          </> : 'No order reported'}</td>
          <td>{attempt.order ? `${attempt.order.currencyCode} ${attempt.order.total}` : 'Not reported'}</td>
          <td>{attempt.message || 'No additional server message'}</td>
          <td><div className="row wrap">
            {url ? <a className="button small" href={url} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">Open fake checkout</a>
              : <span className="muted">No safe sandbox checkout link</span>}
            <button type="button" className="button small" disabled={busy || orderCreated || !checkoutReady || !status.shopifyWriteReady || !canMutate || !onProcess}
              onClick={() => onProcess?.(attempt.id)}>Verify payment / reconcile</button>
            {attempt.state === 'order_uncertain' && attempt.paymentId && attempt.recovery?.available && !attempt.recovery.used && <>
              <button type="button" className="button small" disabled={busy || !checkoutReady || !status.shopifyWriteReady || !canMutate || !onRecover}
                onClick={() => onRecover?.(attempt.id)}>Run approved recovery once</button>
              <span className="muted">One approved USD10 test-order recovery using this existing paid attempt; checks Shopify first/reuses the existing match; no new charge. A duplicate test order remains possible if the original later appears.</span>
            </>}
            {attempt.state === 'order_uncertain' && attempt.paymentId && attempt.diagnosticRecovery?.available && !attempt.diagnosticRecovery.used && <>
              <button type="button" className="button small" disabled={busy || !checkoutReady || !status.shopifyWriteReady || !canMutate || !onDiagnose}
                onClick={() => onDiagnose?.(attempt.id)}>Run approved diagnostic once</button>
              <span className="muted">Separately approved diagnostic using the existing USD10 fake payment. Preserves the first recovery; checks/reuses any matching Shopify order before at most one test write. No new charge; duplicate-test-order risk remains.</span>
            </>}
          </div></td>
        </tr>;
      })}</tbody>
    </table></div> : <p className="muted">No sandbox attempts reported.</p>}
    <p className="fine-print">Test evidence only, not real revenue or verified fulfillment. No customer names, emails, phone numbers or addresses are displayed.</p>
  </Panel>;
}

function SandboxCheckoutController({ store, csrf, api }: Props) {
  const [status, setStatus] = useState<SandboxCheckoutStatus | null>(null);
  const [operation, setOperation] = useState<Operation>(null);
  const [error, setError] = useState('');
  const [retryCreate, setRetryCreate] = useState(false);
  const generation = useRef(0);
  const pending = useRef(false);
  const requestId = useRef<string | null>(null);
  const base = storePath(store.id, 'sandbox-checkout');

  const refresh = useCallback(async () => {
    if (pending.current) return;
    pending.current = true;
    const version = ++generation.current;
    setOperation('refreshing'); setError('');
    try {
      const next = await api<SandboxCheckoutStatus>(`${base}/status`);
      if (version === generation.current) setStatus(next);
    } catch (err) {
      if (version === generation.current) setError(describeError(err));
    } finally {
      if (version === generation.current) { pending.current = false; setOperation(null); }
    }
  }, [api, base]);

  useEffect(() => {
    // Read-only initial status. No create/process mutation runs on mount.
    void refresh();
    return () => { generation.current++; pending.current = false; };
  }, [refresh]);

  async function mutate(attemptId?: string, recover = false, diagnostic = false) {
    if (pending.current || !csrf || !status?.enabled || !status.configured) return;
    const selected = attemptId === undefined ? undefined : status.attempts.find(attempt => attempt.id === attemptId);
    const approval = diagnostic ? selected?.diagnosticRecovery : selected?.recovery;
    if (attemptId !== undefined && (!status.shopifyWriteReady || !selected
      || (recover || diagnostic ? (selected.state !== 'order_uncertain' || !selected.paymentId || !approval?.available || approval.used)
        : selected.state === 'order_created'))) return;
    pending.current = true;
    const version = ++generation.current;
    setOperation(attemptId === undefined ? 'creating' : diagnostic ? 'diagnosing' : recover ? 'recovering' : 'processing'); setError('');
    try {
      if (attemptId === undefined && requestId.current === null) requestId.current = crypto.randomUUID();
      const endpoint = attemptId === undefined ? `${base}/create` : diagnostic ? `${base}/${encodeURIComponent(attemptId)}/diagnose-once` : recover
        ? `${base}/${encodeURIComponent(attemptId)}/recover-once` : `${base}/${encodeURIComponent(attemptId)}/process`;
      const attempt = await api<SandboxCheckoutAttempt>(endpoint, {
        method: 'POST', csrf, body: attemptId === undefined ? { requestId: requestId.current } : {},
      });
      if (version !== generation.current) return;
      if (!attempt || typeof attempt.id !== 'string' || !attempt.id || typeof attempt.state !== 'string' || !attempt.state) {
        throw new Error('The server did not return a confirmed sandbox attempt. Refresh status before continuing.');
      }
      if (attemptId === undefined) { requestId.current = null; setRetryCreate(false); }
      setStatus(current => current ? { ...current, attempts: [attempt, ...current.attempts.filter(item => item.id !== attempt.id)] } : current);
    } catch (err) {
      if (version === generation.current) {
        setError(describeError(err));
        if (attemptId === undefined && requestId.current !== null) setRetryCreate(true);
      }
    } finally {
      if (version === generation.current) { pending.current = false; setOperation(null); }
    }
  }

  return <SandboxCheckoutPanel status={status} operation={operation} error={error} retryCreate={retryCreate} canMutate={!!csrf}
    onRefresh={() => void refresh()} onCreate={() => void mutate()} onProcess={id => void mutate(id)} onRecover={id => void mutate(id, true)}
    onDiagnose={id => void mutate(id, false, true)} />;
}

export function SandboxCheckout(props: Props) {
  if (import.meta.env?.VITE_MULCH_SANDBOX !== 'yes') return null;
  // A store switch unmounts its controller, invalidating in-flight responses and local request IDs.
  return <SandboxCheckoutController key={props.store.id} {...props} />;
}
