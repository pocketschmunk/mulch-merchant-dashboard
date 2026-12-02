import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import type { Requester } from '../lib/api';
import { describeError, storePath } from '../lib/api';
import type { Store } from '../types';
import { Badge, Brand, Field, Loading, Notice, Panel } from '../components/UI';
import {
  CART_LINE_LIMIT, CART_POLL_LIMIT_MS, CART_QUANTITY_LIMIT, CART_VIEW_INTERVAL_MS, SANDBOX_CART_TEST_DESTINATION, SandboxCartPermissionError,
  captureSandboxCartToken, isSandboxCartId, isSandboxCartQuote, isSandboxCartView, requestSandboxCartBuyer,
  safeSandboxCartCustomerUrl, safeSandboxCheckoutUrl, sandboxCartAmount, sandboxCartCanPay,
  sandboxCartIdFromPath, sandboxCartQuoteInput, sandboxCartQuoteUsable, sandboxCartReady,
  sandboxCartPaymentNotStarted, sandboxCartPaymentTarget, sandboxCartShouldPoll, sandboxCartUncertain,
} from '../lib/sandbox-cart';
import type {
  SandboxCartCatalog, SandboxCartCreated, SandboxCartDestination, SandboxCartLine, SandboxCartQuote,
  SandboxCartQuoteInput, SandboxCartShippingOption, SandboxCartStatus, SandboxCartTokenCapture, SandboxCartView,
} from '../lib/sandbox-cart';

export function SandboxCartQuoteSummary({ quote }: { quote: SandboxCartQuote }) {
  return <div className="stack">
    <div className="table-scroll"><table>
      <caption>Native Shopify quote · USD · test cart only</caption>
      <thead><tr><th>Native variant</th><th>Quantity</th><th>Quoted line amount</th></tr></thead>
      <tbody>{quote.lines.map((line, index) => <tr key={`${line.variantId}:${index}`}>
        <td>{line.title || line.variantId}{line.variantTitle && <><br /><span className="muted">{line.variantTitle}</span></>}</td>
        <td>{line.quantity}</td><td>{sandboxCartAmount(line.discountedTotal ?? line.lineTotal ?? line.total)}</td>
      </tr>)}</tbody>
    </table></div>
    <div className="readiness-list">
      <div className="data-row"><span>Native subtotal (after line discounts)</span><span>{sandboxCartAmount(quote.subtotal)}</span></div>
      <div className="data-row"><span>Native discounts</span><span>{sandboxCartAmount(quote.totalDiscounts)}</span></div>
      <div className="data-row"><span>Shipping{quote.shippingLine?.title ? ` · ${quote.shippingLine.title}` : ''}</span><span>{sandboxCartAmount(quote.shipping)}</span></div>
      <div className="data-row"><span>Tax{quote.taxesIncluded ? ' (included)' : ''}</span><span>{sandboxCartAmount(quote.tax)}</span></div>
      <div className="data-row"><strong>{quote.ready ? 'Quoted total' : 'Native preliminary total (not payable)'}</strong><strong>{sandboxCartAmount(quote.total)}</strong></div>
    </div>
    <p className="fine-print">Server quote v{quote.version} · expires {quote.expiresAt}. Catalog prices are estimates only; Shopify calculates discounts, shipping, tax and total. Missing amounts are not assumed to be zero.</p>
  </div>;
}

export function SandboxCartBuilderPanel({ status, quote = null, created = null, customerOrigin, operation = null,
  error = '', retryCreate = false, canMutate = true, onRefresh, onQuote, onCreate, children }: {
  status: SandboxCartStatus | null; quote?: SandboxCartQuote | null; created?: SandboxCartCreated | null;
  customerOrigin?: string; operation?: string | null; error?: string; retryCreate?: boolean; canMutate?: boolean;
  onRefresh?: () => void; onQuote?: () => void; onCreate?: () => void; children?: ReactNode;
}) {
  const busy = operation !== null;
  const uncertain = !!status?.attempts.some(attempt => sandboxCartUncertain(attempt.state)) || sandboxCartUncertain(created?.state);
  const ready = sandboxCartReady(status) && !uncertain;
  const customerUrl = created && safeSandboxCartCustomerUrl(created.customerUrl, customerOrigin, created.id);
  return <Panel title="Native cart sandbox · fake payment only" action={
    <button type="button" className="button small" disabled={busy || !onRefresh} onClick={onRefresh}>Refresh cart status</button>
  }>
    <p>Use actual Shopify variants and quantities for a native USD quote. Fake Whop payment only; no real charge, subscription, live checkout or fulfillment.</p>
    <p className="muted">This paid merchant tool creates a private customer page. Buyers need only their own opaque checkout link, not a Mulch account or membership.</p>
    <p className="fine-print">Initial sandbox: up to 10 variants, quantity 20 each and USD500 total. Native tax breakdowns and item discounts currently support one taxable or discounted product line; complex discounts fail closed. Delivery uses only the fictional test address below.</p>
    {error && <Notice error>{error}</Notice>}
    {status ? <>
      <div className="readiness-list">
        <div className="data-row"><span>Sandbox server</span><Badge tone={status.enabled ? 'blue' : 'warn'}>{status.enabled ? 'Enabled' : 'Disabled'}</Badge></div>
        <div className="data-row"><span>Fake payment configuration</span><Badge tone={status.configured ? 'blue' : 'warn'}>{status.configured ? 'Configured' : 'Not configured'}</Badge></div>
        <div className="data-row"><span>Native quote permission</span><Badge tone={status.quoteReady ? 'blue' : 'warn'}>{status.quoteReady ? 'Server reports ready' : 'Not ready'}</Badge></div>
      </div>
      {!status.enabled && <Notice>The server has disabled native cart sandbox testing.</Notice>}
      {!status.configured && <Notice>Fake payment configuration is missing. No checkout or payment can be prepared.</Notice>}
      {!status.quoteReady && <Notice>Test-store permission required: <strong>write_draft_orders</strong>. The owner must authorize the optional native draft-quote scope for the test store. Quoting and payment are disabled until the server confirms readiness.</Notice>}
      {status.enabled && status.configured && !status.quoteReady && <Notice><a className="button small" href="https://admin.shopify.com/store/mulch-integration-test/oauth/install?client_id=5698be458c8eb8f8e30fe2b4cb493fdb&optional_scopes=write_draft_orders" target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">Approve test-store quote permission</a><p>After approving, return to this sandbox tab and press Reconnect Shopify above. Do not sign in to the production screen opened by the app’s existing return URL.</p></Notice>}
      {status.message && <Notice>{status.message}</Notice>}
    </> : <Notice>Loading server readiness. No native quote or checkout is assumed available.</Notice>}
    {!canMutate && <Notice>Your merchant session has no CSRF token. Sign in again before quoting or creating a checkout.</Notice>}
    {uncertain && <Notice error>Order outcome uncertain. Read-only status review only: do not prepare another payment, replace this checkout or create another test order.</Notice>}
    {retryCreate && <Notice>The create outcome is not confirmed. Inputs stay locked; retry sends the same quote and request ID, never a replacement checkout.</Notice>}
    {children}
    <div className="row wrap">
      <button type="button" className="button" disabled={busy || !ready || !canMutate || retryCreate || !onQuote} onClick={onQuote}>Get native quote</button>
      <button type="button" className="button primary" disabled={busy || !ready || !canMutate || !!created || !onCreate
        || (!retryCreate && !sandboxCartQuoteUsable(quote))} onClick={onCreate}>{retryCreate ? 'Retry same checkout request' : 'Create customer test link'}</button>
      {busy && <span role="status">{operation}…</span>}
    </div>
    {quote && <>
      <SandboxCartQuoteSummary quote={quote} />
      {!quote.ready && <Notice>This quote is not ready. Complete the test destination and explicitly choose a native shipping option when required, then request a fresh quote.</Notice>}
      {quote.ready && !sandboxCartQuoteUsable(quote) && <Notice>This quote expired. Request a fresh native quote before creating a link.</Notice>}
    </>}
    {created && <Notice>Server checkout state: {created.state}. {customerUrl && !uncertain
      ? <a className="button small" href={customerUrl} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">Open customer test checkout</a>
      : 'No safe customer payment link is available. Review this existing checkout only.'}</Notice>}
    {!!status?.attempts.length && <div className="table-scroll"><table>
      <caption>Existing sandbox carts · server-reported evidence only</caption>
      <thead><tr><th>Checkout</th><th>State</th><th>Message</th></tr></thead>
      <tbody>{status.attempts.map(attempt => <tr key={attempt.id}><td>{attempt.id}</td><td>{attempt.state}</td><td>{attempt.message || 'Not reported'}</td></tr>)}</tbody>
    </table></div>}
    <p className="fine-print">Any cart edit invalidates the quote. Only a ready, unexpired server quote can create a customer link. Opening or returning from fake Whop payment does not prove payment or an order. Signed server payment verification and the server webhook own automatic TEST-order creation.</p>
  </Panel>;
}

type BuilderProps = { store: Store; csrf: string; api: Requester };
const emptyDestination: SandboxCartDestination = { address1: '', city: '', provinceCode: '', countryCode: '', zip: '' };

function SandboxCartBuilderController({ store, csrf, api }: BuilderProps) {
  const [status, setStatus] = useState<SandboxCartStatus | null>(null);
  const [catalog, setCatalog] = useState<SandboxCartCatalog | null>(null);
  const [lines, setLines] = useState<SandboxCartLine[]>([]);
  const [discounts, setDiscounts] = useState('');
  const [destination, setDestination] = useState<SandboxCartDestination>({ ...emptyDestination });
  const [shippingHandle, setShippingHandle] = useState<string | null>(null);
  const [shippingOptions, setShippingOptions] = useState<SandboxCartShippingOption[]>([]);
  const [quote, setQuote] = useState<SandboxCartQuote | null>(null);
  const [created, setCreated] = useState<SandboxCartCreated | null>(null);
  const [error, setError] = useState('');
  const [operation, setOperation] = useState<string | null>('Loading cart');
  const [retryCreate, setRetryCreate] = useState(false);
  const generation = useRef(0), pending = useRef(false);
  const createRequest = useRef<{ quoteId: string; requestId: string } | null>(null);
  const base = storePath(store.id, 'sandbox-cart');

  const refresh = useCallback(async () => {
    if (pending.current) return;
    pending.current = true;
    const version = ++generation.current;
    setOperation('Loading cart'); setError('');
    try {
      const results = await Promise.allSettled([
        api<SandboxCartStatus>(`${base}/status`), api<SandboxCartCatalog>(`${base}/catalog`),
      ]);
      if (version !== generation.current) return;
      if (results[0].status === 'fulfilled') {
        const next = results[0].value;
        if (!next || !Array.isArray(next.attempts)) throw new Error('Native cart status is not available.');
        setStatus(next);
      } else { setStatus(null); setError(describeError(results[0].reason)); }
      if (results[1].status === 'fulfilled' && Array.isArray(results[1].value?.variants)) setCatalog(results[1].value);
      else { setCatalog(null); setError(current => current || 'Native variants could not be loaded. No sample products are included.'); }
    } catch (err) { if (version === generation.current) { setStatus(null); setError(describeError(err)); } }
    finally { if (version === generation.current) { pending.current = false; setOperation(null); } }
  }, [api, base]);

  useEffect(() => {
    void refresh(); // Read-only status/catalog only. Never quote, create or pay on mount.
    return () => { generation.current++; pending.current = false; };
  }, [refresh]);
  useEffect(() => {
    if (!quote || !quote.ready || retryCreate) return;
    const remaining = Date.parse(quote.expiresAt) - Date.now();
    if (remaining <= 0) { setQuote(null); return; }
    const timer = setTimeout(() => setQuote(null), Math.min(remaining, 2_147_483_647));
    return () => clearTimeout(timer);
  }, [quote, retryCreate]);

  const uncertain = !!status?.attempts.some(attempt => sandboxCartUncertain(attempt.state)) || sandboxCartUncertain(created?.state);
  const editingLocked = operation !== null || retryCreate || uncertain;
  function edited(keepShippingOptions = false) {
    if (pending.current || retryCreate || uncertain) return false;
    setQuote(null); setCreated(null); setError('');
    if (!keepShippingOptions) { setShippingOptions([]); setShippingHandle(null); }
    return true;
  }

  async function getQuote(event?: FormEvent) {
    event?.preventDefault();
    if (pending.current || retryCreate || uncertain || !csrf || !catalog || !sandboxCartReady(status)) return;
    let body;
    try { body = sandboxCartQuoteInput(lines, catalog, discounts, destination, shippingHandle); }
    catch (err) { setError(describeError(err)); return; }
    pending.current = true;
    const version = ++generation.current;
    setOperation('Requesting native quote'); setError(''); setQuote(null); setCreated(null);
    try {
      const next = await api<SandboxCartQuote>(`${base}/quote`, { method: 'POST', csrf, body });
      if (version !== generation.current) return;
      if (!isSandboxCartQuote(next)) throw new Error('The server did not return a valid native USD quote. No checkout can be created.');
      setQuote(next); setShippingOptions(next.shippingOptions ?? []);
      if (shippingHandle && !(next.shippingOptions ?? []).some(option => option.handle === shippingHandle)) setShippingHandle(null);
    } catch (err) { if (version === generation.current) setError(describeError(err)); }
    finally { if (version === generation.current) { pending.current = false; setOperation(null); } }
  }

  async function create() {
    if (pending.current || uncertain || !csrf || !sandboxCartReady(status) || created
      || (!createRequest.current && !sandboxCartQuoteUsable(quote))) return;
    pending.current = true;
    const version = ++generation.current;
    setOperation('Creating customer link'); setError('');
    try {
      if (!createRequest.current && quote) createRequest.current = { quoteId: quote.id, requestId: crypto.randomUUID() };
      const next = await api<SandboxCartCreated>(`${base}/create`, { method: 'POST', csrf, body: createRequest.current });
      if (version !== generation.current) return;
      const origin = typeof window === 'undefined' ? undefined : window.location.origin;
      if (!next || !isSandboxCartId(next.id) || !isSandboxCartView(next, next.id)
        || !safeSandboxCartCustomerUrl(next.customerUrl, origin, next.id)) {
        throw new Error('The server did not return a confirmed customer checkout link. Retry only this same request.');
      }
      setCreated(next); setQuote(next.quote); setRetryCreate(false); createRequest.current = null;
      setStatus(current => current ? { ...current, attempts: [{ id: next.id, state: next.state, message: next.message },
        ...current.attempts.filter(attempt => attempt.id !== next.id)] } : current);
    } catch (err) {
      if (version === generation.current) { setError(describeError(err)); setRetryCreate(createRequest.current !== null); }
    } finally { if (version === generation.current) { pending.current = false; setOperation(null); } }
  }

  return <SandboxCartBuilderPanel status={status} quote={quote} created={created} error={error} operation={operation}
    retryCreate={retryCreate} canMutate={!!csrf} customerOrigin={typeof window === 'undefined' ? undefined : window.location.origin}
    onRefresh={() => void refresh()} onQuote={() => void getQuote()} onCreate={() => void create()}>
    {catalog ? <form className="form-stack" onSubmit={getQuote}>
      {catalog.truncated && <Notice>The native variant catalog is truncated. This is not the complete store catalog.</Notice>}
      {!catalog.variants.length && <Notice>No native Shopify variants were returned. There are no sample products or custom-item fallbacks.</Notice>}
      {lines.map((line, index) => {
        const selected = catalog.variants.find(variant => variant.variantId === line.variantId);
        return <div className="form-grid" key={index}>
          <Field label={`Native variant ${index + 1}`} hint={`Estimated catalog price: ${sandboxCartAmount(selected?.price)}. Not a payable quote.`}>
            <select disabled={editingLocked} value={line.variantId} onChange={event => {
              if (edited()) setLines(current => current.map((item, at) => at === index ? { ...item, variantId: event.target.value } : item));
            }}>{catalog.variants.filter(variant => variant.currencyCode === 'USD' && (variant.variantId === line.variantId
              || !lines.some(item => item.variantId === variant.variantId))).map(variant => <option key={variant.variantId} value={variant.variantId}>{variant.title} · {variant.variantTitle || 'Default variant'}</option>)}</select>
          </Field>
          <Field label={`Quantity ${index + 1}`}><input type="number" min={1} max={CART_QUANTITY_LIMIT} step={1} required disabled={editingLocked}
            value={line.quantity || ''} onChange={event => {
              if (edited()) setLines(current => current.map((item, at) => at === index ? { ...item, quantity: Number(event.target.value) } : item));
            }} /></Field>
          <button type="button" className="button small" disabled={editingLocked} onClick={() => { if (edited()) setLines(current => current.filter((_, at) => at !== index)); }}>Remove variant {index + 1}</button>
        </div>;
      })}
      <div className="row wrap"><button type="button" className="button small" disabled={editingLocked || lines.length >= CART_LINE_LIMIT
        || !catalog.variants.some(variant => variant.currencyCode === 'USD' && !lines.some(line => line.variantId === variant.variantId))}
        onClick={() => {
          const next = catalog.variants.find(variant => variant.currencyCode === 'USD' && !lines.some(line => line.variantId === variant.variantId));
          if (next && edited()) setLines(current => [...current, { variantId: next.variantId, quantity: 1 }]);
        }}>Add native variant</button><span className="muted small-text">Up to 10 lines · 1–20 units per variant</span></div>
      <Field label="Discount codes" hint="Up to 5 codes, separated by commas. Only Shopify’s quoted discounts count.">
        <input maxLength={504} disabled={editingLocked} value={discounts} onChange={event => { if (edited()) setDiscounts(event.target.value); }} />
      </Field>
      <h3>Test delivery only</h3>
      <p className="muted small-text">Leave all fields empty for a non-shipping test cart, or enter a complete fictional US delivery destination. Never enter a customer’s real address.</p>
      <div className="row wrap"><button type="button" className="button small" disabled={editingLocked} onClick={() => {
        if (edited()) setDestination({ ...SANDBOX_CART_TEST_DESTINATION });
      }}>Use fictional US test destination</button><button type="button" className="button small" disabled={editingLocked}
        onClick={() => { if (edited()) setDestination({ ...emptyDestination }); }}>Clear test destination</button></div>
      <div className="form-grid">{([
        ['address1', 'Test address', 200], ['city', 'Test city', 100], ['provinceCode', 'US state code', 2],
        ['countryCode', 'Country code (US only)', 2], ['zip', 'Test ZIP', 10],
      ] as const).map(([key, label, maxLength]) => <Field key={key} label={label}><input disabled={editingLocked} maxLength={maxLength}
        autoComplete="off" value={destination[key]} onChange={event => {
          if (edited()) setDestination(current => ({ ...current, [key]: key.endsWith('Code') ? event.target.value.toUpperCase() : event.target.value }));
        }} /></Field>)}</div>
      <Field label="Native shipping option" hint="Request a quote for options, choose one explicitly, then request a fresh quote. No free shipping is assumed.">
        <select disabled={editingLocked || !shippingOptions.length} value={shippingHandle ?? ''} onChange={event => {
          if (edited(true)) setShippingHandle(event.target.value || null);
        }}><option value="">No native rate selected</option>{shippingOptions.map(option => <option key={option.handle} value={option.handle}>{option.title} · {sandboxCartAmount(option.price)}</option>)}</select>
      </Field>
      <button type="submit" className="sr-only" disabled={editingLocked || !csrf || !sandboxCartReady(status)}>Request quote</button>
    </form> : operation ? <Loading text="Loading native variants…" /> : <Notice>Native variants are unavailable. Refresh cart status to retry the read-only catalog.</Notice>}
  </SandboxCartBuilderPanel>;
}

export function SandboxCartBuilder(props: BuilderProps) {
  // Parent mounts only inside the existing verified-paid Shopify settings panel.
  return <SandboxCartBuilderController key={props.store.id} {...props} />;
}

export function SandboxCartCustomerPanel({ view, hasToken, error = '', notice = '', busy = false, pollStopped = false,
  quoteDirty = false, canRetryPay = false, paymentTarget = '_blank', onPaymentOpen, onRefresh, onPay, onRecover, onRevalidate, children }: {
  view: SandboxCartView | null; hasToken: boolean; error?: string; notice?: string; busy?: boolean;
  pollStopped?: boolean; quoteDirty?: boolean; canRetryPay?: boolean; onRefresh?: () => void; onPay?: () => void; children?: ReactNode;
  onRecover?: () => void; onRevalidate?: () => void;
  paymentTarget?: '_self' | '_blank'; onPaymentOpen?: () => '_self' | '_blank';
}) {
  const uncertain = sandboxCartUncertain(view?.state);
  const confirmed = view?.state === 'order_created' && view.order?.test === true;
  const canPay = hasToken && !quoteDirty && (sandboxCartCanPay(view) || (canRetryPay && view?.state === 'creating' && !view.order));
  const paymentUrl = canPay && view?.state === 'checkout_ready' ? safeSandboxCheckoutUrl(view.purchaseUrl) : null;
  return <div className="gate-page">
    <header className="gate-header"><Brand /><Badge tone="warn">Sandbox · fake payment only</Badge></header>
    <main id="main-content" className="gate-content stack">
      <div className="page-heading"><div><span className="eyebrow">CUSTOMER TEST CHECKOUT</span><h1>Your cart, quoted by Shopify.</h1>
        <p>Actual native variants. USD test quote. No real charge or fulfillment.</p></div></div>
      {error && <Notice error>{error}</Notice>}{notice && <Notice>{notice}</Notice>}
      {!hasToken && <Notice><strong>Return to your original checkout tab.</strong><p>Your private checkout capability is missing or invalid in this tab. If you just returned from Whop, switch to the Mulch tab where you prepared payment and refresh its checkout status. This message does not mean payment failed. Do not pay again or start another cart.</p><p>If that tab was closed, reopen your original private link or ask the merchant to review this existing checkout. No Mulch account or membership is needed. This tab sends no request or payment without its capability.</p></Notice>}
      {view ? <>
        <Panel title="Your native test cart">{view.quote && !quoteDirty ? <SandboxCartQuoteSummary quote={view.quote} />
          : <Notice>No priced or payable native quote is available{quoteDirty ? ' after your edits' : ''}. Complete the draft below and explicitly request a native quote.</Notice>}{children}</Panel>
        {sandboxCartPaymentNotStarted(view) && <Notice>Server confirms payment preparation has not started. This same draft can be quoted again; no replacement cart is needed.</Notice>}
        <Panel title={confirmed ? 'TEST purchase confirmed' : 'Fake payment · Whop sandbox only'} action={<Badge tone={confirmed ? 'blue' : 'warn'}>{view.state}</Badge>}>
          <p>No card details are collected here. This is not a subscription, Mulch membership purchase, Shop Pay or native Shopify checkout. There is no live-payment fallback.</p>
          {view.message && <Notice>{view.message}</Notice>}
          {uncertain && <Notice error>Order outcome uncertain. Read-only status review only. Do not replace this checkout, pay again or create another order. The merchant must review the existing server evidence.</Notice>}
          {!confirmed && (!view.quote?.ready || quoteDirty) && <Notice>The native quote is not ready. Test-store write_draft_orders permission, a destination or a native shipping selection may still be required. Payment is disabled.</Notice>}
          {!view.order && view.quote?.ready && !quoteDirty && !sandboxCartQuoteUsable(view.quote) && <Notice>The quote expired. Payment stays disabled.
            {view.canRevalidateQuote === true ? ' Use Revalidate same cart quote to check the exact unchanged cart with Shopify. The existing Whop checkout and fee are preserved.'
              : view.state === 'creating' && view.paymentPreparationStarted === true ? ' Recover the existing Whop link first. Recovery alone does not renew the quote or prove payment.'
                : ' Refresh this existing checkout for server status.'}</Notice>}
          {paymentUrl ? <><a className="button primary" href={paymentUrl} target={paymentTarget} rel="noopener noreferrer" referrerPolicy="no-referrer"
            onClick={event => { if (onPaymentOpen) event.currentTarget.target = onPaymentOpen(); }}>Open fake Whop payment</a>
            <p className="fine-print">{paymentTarget === '_self' ? 'Whop opens in this tab so its return page can recover your private checkout status. Keep this tab open. Payment is confirmed only by the server.' : 'Whop opens in a separate tab because this tab cannot safely retain its private checkout. Keep this original Mulch tab open, then return here and refresh status after paying. Do not pay again from Whop’s return tab.'}</p></>
            : !view.order && <button type="button" className="button primary" disabled={busy || !canPay || !onPay} onClick={onPay}>{canRetryPay ? 'Retry same fake payment request' : 'Get fake payment link'}</button>}
          {view.purchaseUrl && !paymentUrl && canPay && <Notice>No safe fake Whop payment link was returned. No alternate checkout will be opened.</Notice>}
          {view.state === 'creating' && view.paymentPreparationStarted === true && !view.paymentId && !view.order && onRecover &&
            <button type="button" className="button" disabled={busy || !hasToken} onClick={onRecover}>Recover existing Whop link</button>}
          {view.state === 'checkout_ready' && view.canRevalidateQuote === true && view.cart && !view.paymentId && !view.order && onRevalidate &&
            <button type="button" className="button" disabled={busy || !hasToken} onClick={onRevalidate}>Revalidate same cart quote</button>}
          {sandboxCartShouldPoll(view.state) && <Notice>Waiting for server payment verification and automatic TEST-order processing. Only read-only status refreshes run here, at most every 5 seconds for up to 2 minutes. Returning from Whop does not prove payment.</Notice>}
          {pollStopped && !view.order && <Notice>Automatic status refresh has stopped. The server webhook may still finish processing. Use Refresh checkout status to read this same checkout; do not start a replacement.</Notice>}
          {view.order ? <Notice error={!view.order.test || view.state !== 'order_created'}>
            {view.order.test && view.state === 'order_created' ? 'TEST order confirmed by server' : 'Order reported — review required; not confirmed as a completed TEST order'}: {view.order.id} · {sandboxCartAmount(view.order.total, view.order.currencyCode)}. Test evidence only, not real revenue or verified fulfillment.
          </Notice> : <p className="muted">No Shopify order has been reported. No payment or order success is inferred by this page.</p>}
        </Panel>
      </> : hasToken && !error ? <Loading text="Reading your private checkout status…" /> : null}
      <div className="row wrap"><button type="button" className="button" disabled={busy || !hasToken || !onRefresh} onClick={onRefresh}>Refresh checkout status</button>
        {busy && <span role="status">Checking server evidence…</span>}</div>
      <p className="fine-print">Your private link authorizes only this checkout. Its token is removed from the address bar and stored only in this tab’s session storage; it is never placed in a URL query, Whop return URL or local storage. The paid merchant dashboard remains separate and protected.</p>
    </main>
  </div>;
}

export function SandboxCartCustomerQuoteEditor({ view, busy = false, onDirty, onQuote }: {
  view: SandboxCartView; busy?: boolean; onDirty?: () => void; onQuote?: (cart: SandboxCartQuoteInput) => Promise<void>;
}) {
  const initial = view.cart ?? { lines: view.quote?.lines.map(({ variantId, quantity }) => ({ variantId, quantity })) ?? [],
    discountCodes: view.quote?.discountCodes ?? [], destination: view.quote?.destination ?? null, shippingRateHandle: view.quote?.shippingLine?.handle ?? null };
  const [lines, setLines] = useState<SandboxCartLine[]>(initial.lines);
  const [discounts, setDiscounts] = useState(initial.discountCodes.join(', '));
  const [destination, setDestination] = useState<SandboxCartDestination>(initial.destination ?? { ...emptyDestination });
  const [shippingHandle, setShippingHandle] = useState<string | null>(initial.shippingRateHandle);
  const [options, setOptions] = useState<SandboxCartShippingOption[]>(view.quote?.shippingOptions ?? []);
  const [validationError, setValidationError] = useState('');
  useEffect(() => { if (view.quote) setOptions(view.quote.shippingOptions ?? []); }, [view]);
  if (view.state !== 'draft') return null;
  function edited(keepOptions = false) {
    if (busy) return false;
    onDirty?.(); setValidationError('');
    if (!keepOptions) { setOptions([]); setShippingHandle(null); }
    return true;
  }
  async function quote(event: FormEvent) {
    event.preventDefault();
    if (busy || !onQuote) return;
    try {
      const cart = sandboxCartQuoteInput(lines, null, discounts, destination, shippingHandle);
      setValidationError('');
      await onQuote(cart);
    } catch (err) { setValidationError(describeError(err)); }
  }
  return <form className="form-stack" onSubmit={event => void quote(event)}>
    <h3>Draft cart · test delivery only</h3>
    <p className="muted small-text">Only this original cart’s native variants are available. Click Use fictional US test destination for shipping; the exact fixture below is read-only. Never enter your real address. Every edit invalidates the payable quote. Editing stops when checkout processing begins.</p>
    {validationError && <Notice error>{validationError}</Notice>}
    {lines.map((line, index) => <Field key={line.variantId} label={view.quote?.lines.find(item => item.variantId === line.variantId)?.title || line.variantId}>
      <input type="number" min={1} max={CART_QUANTITY_LIMIT} step={1} required disabled={busy} value={line.quantity || ''}
        onChange={event => { if (edited()) setLines(current => current.map((item, at) => at === index ? { ...item, quantity: Number(event.target.value) } : item)); }} />
    </Field>)}
    <Field label="Test discount codes" hint="Up to 5 comma-separated codes. Shopify determines eligibility and the native discount amount.">
      <input maxLength={504} disabled={busy} value={discounts} onChange={event => { if (edited()) setDiscounts(event.target.value); }} />
    </Field>
    <div className="row wrap"><button type="button" className="button small" disabled={busy} onClick={() => {
      if (edited()) setDestination({ ...SANDBOX_CART_TEST_DESTINATION });
    }}>Use fictional US test destination</button><button type="button" className="button small" disabled={busy}
      onClick={() => { if (edited()) setDestination({ ...emptyDestination }); }}>Clear test destination</button></div>
    <div className="form-grid">{([
      ['address1', 'Test address', 200], ['city', 'Test city', 100], ['provinceCode', 'US state code', 2],
      ['countryCode', 'Country code (US only)', 2], ['zip', 'Test ZIP', 10],
    ] as const).map(([key, label, maxLength]) => <Field key={key} label={label}><input readOnly disabled={busy} autoComplete="off" maxLength={maxLength}
      value={destination[key]} /></Field>)}</div>
    <Field label="Native shipping option" hint="Get native options, explicitly select a rate, then request a fresh quote. No zero-cost shipping is assumed.">
      <select disabled={busy || !options.length} value={shippingHandle ?? ''} onChange={event => { if (edited(true)) setShippingHandle(event.target.value || null); }}>
        <option value="">No native rate selected</option>{options.map(option => <option key={option.handle} value={option.handle}>{option.title} · {sandboxCartAmount(option.price)}</option>)}
      </select>
    </Field>
    <button type="submit" className="button" disabled={busy || !lines.length || !onQuote}>Get native quote for this cart</button>
  </form>;
}

function SandboxCartCustomerController({ id }: { id: string }) {
  const [capture, setCapture] = useState<SandboxCartTokenCapture | null>(null);
  const [view, setView] = useState<SandboxCartView | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [pollStopped, setPollStopped] = useState(false);
  const [quoteDirty, setQuoteDirty] = useState(false);
  const [payUnconfirmed, setPayUnconfirmed] = useState(false);
  const [quotePermissionMissing, setQuotePermissionMissing] = useState(false);
  const [, setClock] = useState(0);
  const captured = useRef<SandboxCartTokenCapture | null>(null);
  const generation = useRef(0), pending = useRef(false), lastViewAt = useRef<number | null>(null);
  const pollStartedAt = useRef<number | null>(null), payRequestId = useRef<string | null>(null);

  const refresh = useCallback(async (automatic = false) => {
    const token = captured.current?.token;
    if (!token || pending.current) return;
    const now = Date.now();
    if (lastViewAt.current !== null && now - lastViewAt.current < CART_VIEW_INTERVAL_MS) {
      if (!automatic) setError('Please wait 5 seconds between read-only status refreshes.');
      return;
    }
    pending.current = true; lastViewAt.current = now;
    const version = generation.current;
    setBusy(true); setError('');
    try {
      const next = await requestSandboxCartBuyer(id, 'view', token);
      if (version === generation.current) {
        setView(next);
        if (!automatic) {
          setQuotePermissionMissing(false);
          // Only explicit, validated server proof may unlock an unstarted draft.
          // Retain payRequestId: status reads never rotate a payment request identity.
          if (sandboxCartPaymentNotStarted(next)) setPayUnconfirmed(false);
        }
      }
    } catch (err) { if (version === generation.current) setError(describeError(err)); }
    finally { if (version === generation.current) { pending.current = false; setBusy(false); } }
  }, [id]);

  useEffect(() => {
    generation.current++;
    if (!captured.current) {
      let storage: Storage | undefined;
      try { storage = window.sessionStorage; } catch { /* Browser privacy mode may deny storage. */ }
      captured.current = captureSandboxCartToken(id, { location: window.location, history: window.history, storage });
    }
    setCapture(captured.current);
    lastViewAt.current = null;
    void refresh(); // View is semantically read-only; no pay/reconcile/process on mount.
    return () => { generation.current++; pending.current = false; };
  }, [id, refresh]);

  useEffect(() => {
    if (!view || !sandboxCartShouldPoll(view.state) || !capture?.token || pollStopped || error) return;
    if (pollStartedAt.current === null) pollStartedAt.current = Date.now();
    const remaining = CART_POLL_LIMIT_MS - (Date.now() - pollStartedAt.current);
    if (remaining < CART_VIEW_INTERVAL_MS) { setPollStopped(true); return; }
    const timer = setTimeout(() => {
      if (pollStartedAt.current !== null && Date.now() - pollStartedAt.current >= CART_POLL_LIMIT_MS) setPollStopped(true);
      else void refresh(true);
    }, CART_VIEW_INTERVAL_MS);
    return () => clearTimeout(timer);
  }, [view, capture, refresh, pollStopped, error]);

  useEffect(() => {
    if (!view?.quote) return;
    const remaining = Date.parse(view.quote.expiresAt) - Date.now();
    if (remaining <= 0) return;
    const timer = setTimeout(() => setClock(value => value + 1), Math.min(remaining, 2_147_483_647));
    return () => clearTimeout(timer);
  }, [view]);

  async function quote(cart: SandboxCartQuoteInput) {
    const token = captured.current?.token;
    if (!token || pending.current || view?.state !== 'draft' || payUnconfirmed || quotePermissionMissing) return;
    pending.current = true;
    const version = generation.current;
    setBusy(true); setError(''); setQuoteDirty(true);
    try {
      const next = await requestSandboxCartBuyer(id, 'quote', token, undefined, cart);
      if (version !== generation.current) return;
      setView(next); setQuoteDirty(false);
    } catch (err) { if (version === generation.current) { setError(describeError(err)); if (err instanceof SandboxCartPermissionError) setQuotePermissionMissing(true); } }
    finally { if (version === generation.current) { pending.current = false; setBusy(false); } }
  }

  async function pay() {
    const token = captured.current?.token;
    const retryCreating = !!payRequestId.current && view?.state === 'creating' && !view.order;
    if (!token || pending.current || quoteDirty || (!sandboxCartCanPay(view) && !retryCreating)) return;
    pending.current = true;
    const version = generation.current;
    setBusy(true); setError('');
    try {
      if (!payRequestId.current) payRequestId.current = crypto.randomUUID();
      const next = await requestSandboxCartBuyer(id, 'pay', token, payRequestId.current);
      if (version !== generation.current) return;
      if (!['checkout_ready', 'payment_received', 'order_creating', 'order_created', 'order_uncertain', 'order_create_unknown'].includes(next.state)) {
        throw new Error('Payment preparation is not confirmed. Refresh this same checkout; retry keeps the same request ID.');
      }
      setView(next); payRequestId.current = null; setPayUnconfirmed(false);
    } catch (err) { if (version === generation.current) { setError(describeError(err)); setPayUnconfirmed(payRequestId.current !== null); } }
    finally { if (version === generation.current) { pending.current = false; setBusy(false); } }
  }

  async function recoverExisting(revalidate = false) {
    const token = captured.current?.token;
    const permitted = revalidate ? view?.canRevalidateQuote === true && !!view.cart
      : view?.state === 'creating' && view.paymentPreparationStarted === true && !view.paymentId && !view.order;
    if (!token || pending.current || !permitted) return;
    pending.current = true; const version = generation.current;
    setBusy(true); setError('');
    try {
      const next = await requestSandboxCartBuyer(id, revalidate ? 'quote' : 'reconcile', token, undefined,
        revalidate ? view?.cart : undefined);
      if (version === generation.current) {
        setView(next);
        if (next.state === 'checkout_ready') { setPayUnconfirmed(false); setQuoteDirty(false); }
      }
    } catch (err) { if (version === generation.current) setError(describeError(err)); }
    finally { if (version === generation.current) { pending.current = false; setBusy(false); } }
  }

  return <SandboxCartCustomerPanel view={view} hasToken={!!capture?.token} notice={capture?.token ? capture.message : undefined} error={error}
    busy={busy} quoteDirty={quoteDirty} canRetryPay={payUnconfirmed} pollStopped={pollStopped} onRefresh={() => void refresh()} onPay={() => void pay()}
    onRecover={() => void recoverExisting()} onRevalidate={() => void recoverExisting(true)}
    paymentTarget={capture?.persistent ? '_self' : '_blank'} onPaymentOpen={() => {
      let storage: Storage | undefined;
      try { storage = window.sessionStorage; } catch { /* Preserve the original tab when storage is denied. */ }
      const target = sandboxCartPaymentTarget(id, captured.current, storage);
      if (target === '_blank' && captured.current) setCapture({ ...captured.current, persistent: false,
        message: 'Keep this original Mulch tab open. Whop will open separately; return here after paying to refresh this existing checkout.' });
      return target;
    }}>
    {payUnconfirmed && <Notice>Payment preparation outcome is unknown. Draft edits are locked; refresh this checkout or explicitly retry the same payment request ID. No replacement is created.</Notice>}
    {quotePermissionMissing && <Notice>Native quoting is blocked until the test-store owner confirms write_draft_orders authorization. After reconnecting the test store, explicitly refresh this existing checkout before trying a native quote.</Notice>}
    {view?.state === 'draft' && capture?.token && <SandboxCartCustomerQuoteEditor view={view} busy={busy || payUnconfirmed || quotePermissionMissing}
      onDirty={() => setQuoteDirty(true)} onQuote={quote} />}
  </SandboxCartCustomerPanel>;
}

export function SandboxCartCustomer({ id }: { id?: string } = {}) {
  const checkoutId = id ?? (typeof window === 'undefined' ? null : sandboxCartIdFromPath(window.location.pathname));
  if (!checkoutId || !isSandboxCartId(checkoutId)) return <SandboxCartCustomerPanel view={null} hasToken={false} notice="This sandbox checkout path is not valid." />;
  return <SandboxCartCustomerController key={checkoutId} id={checkoutId} />;
}
