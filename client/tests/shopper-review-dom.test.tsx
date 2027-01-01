import * as React from 'react';
import { act } from 'react';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import type { Requester } from '../src/lib/api';
import { storePath } from '../src/lib/api';
const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://review-fixture.example/dashboard', pretendToBeVisual: true });
const win = dom.window;
for (const key of ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLFormElement', 'Event', 'MouseEvent', 'MutationObserver']) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: key === 'window' ? win : key === 'document' ? win.document : (win as any)[key] });
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: win.navigator });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => assert.fail('No native network request is allowed in review UI tests');
const { createRoot } = await import('react-dom/client');
const { ShopperReview } = await import('../src/pages/ShopperReview');
const review = { id: 'review-a', storeId: 'store-a', accountId: 'biz_Fixture', productId: 'prod_Fixture', taxCodeId: 'ptc_Fixture', taxMode: 'exclusive', allowedVariants: ['gid://shopify/ProductVariant/1'], shippingResourceId: 'shipping-a', shippingVersion: 3, expiresAt: '2027-01-01T00:00:00Z' };
const base = { sourceImplemented: true, schemaReady: true, canApprove: false, review: null as typeof review | null, reviewCurrent: false, paymentsEnabled: false, storefrontUrl: 'https://review-fixture.example/checkout/store/store-a', message: 'Review does not activate payments.' };
type ActivationFixture = { schemaReady: boolean; enabled: boolean; current: boolean; mode: 'verification' | 'live' | null; scopes: string[]; maxGrossMinor: string | null; reservedGrossMinor: string; reservedPayments: number; maxPayments: number | null; expiresAt: string | null; reason: string | null };
const activation: ActivationFixture = { schemaReady: true, enabled: true, current: true, mode: 'verification', scopes: ['one_time'], maxGrossMinor: '10000', reservedGrossMinor: '2401', reservedPayments: 2, maxPayments: 5, expiresAt: '2027-01-01T00:00:00Z', reason: null };
async function settle() { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); }
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { resolve, promise }; }
async function mount(status: typeof base & { activation?: ActivationFixture } = base, pending?: ReturnType<typeof deferred<unknown>>) {
  let value = structuredClone(status);
  const calls: { path: string; options?: Parameters<Requester>[1] }[] = [];
  const api: Requester = async <T,>(path: string, options?: Parameters<Requester>[1]) => {
    calls.push({ path, options: options && structuredClone(options) });
    if (options) {
      assert.equal(options.method, 'POST'); assert.equal(options.csrf, 'fixture-csrf');
      assert.equal((options.body as { storeId: string }).storeId, 'store-a');
      if (pending) return await pending.promise as T;
      value = { ...value, review: path.endsWith('/revoke') ? null : structuredClone(review), reviewCurrent: !path.endsWith('/revoke') };
      return {} as T;
    }
    assert.ok(path === storePath('store-a', 'shopper-checkout') || path === storePath('store-b', 'shopper-checkout'), path);
    return { ...value, ...(path.includes('/store-b/') ? { review: null, reviewCurrent: false, canApprove: false } : {}) } as T;
  };
  const root = createRoot(win.document.getElementById('root')!);
  async function render(storeId = 'store-a') { await act(async () => root.render(<ShopperReview storeId={storeId} shopDomain="fixture.myshopify.com" csrf="fixture-csrf" api={api} showConnector={false} />)); await settle(); }
  await render();
  return { calls, render, close: async () => { await act(async () => root.unmount()); } };
}
function button(text: string) { const value = [...win.document.querySelectorAll('button')].find(item => item.textContent === text); assert.ok(value, text); return value; }
async function click(node: Element) { await act(async () => node.dispatchEvent(new win.MouseEvent('click', { bubbles: true }))); await settle(); }
test('connection shows distinct saved-review and disabled-payment blockers with no payment or publication call', async () => {
  const f = await mount();
  try {
    const text = win.document.body.textContent!;
    assert.match(text, /Store reviewNot approved/); assert.match(text, /Customer paymentsDisabled/);
    assert.match(text, /successful payment test is not required/); assert.match(text, /theme editor intentionally disables checkout/);
    assert.match(text, /not a connection or activation link/);
    const link = win.document.querySelector<HTMLAnchorElement>('a[target="_blank"]')!;
    assert.equal(link.pathname, '/checkout/store/store-a');
    assert.ok(win.document.querySelector('a[href^="mailto:support@mulchcheckout.com"]'));
    assert.equal(f.calls.length, 1); assert.equal(f.calls[0].options, undefined);
  } finally { await f.close(); }
});
test('successful approval rereads selected-store status before showing approval; payments stay disabled', async () => {
  const f = await mount({ ...base, canApprove: true });
  try {
    await click(win.document.querySelector('input[type="checkbox"]')!);
    await click(button('Approve exact review'));
    assert.deepEqual(f.calls.map(call => call.path), [storePath('store-a', 'shopper-checkout'), '/api/admin/shopper-reviews', storePath('store-a', 'shopper-checkout')]);
    assert.match(win.document.body.textContent!, /Approved through 2027-01-01/);
    assert.match(win.document.body.textContent!, /Customer paymentsDisabled/);
    assert.equal((win.document.querySelector('input[type="checkbox"]') as HTMLInputElement).checked, false);
  } finally { await f.close(); }
});
test('revocation rereads status and removes stale approved badge without another payment', async () => {
  const f = await mount({ ...base, canApprove: true, review, reviewCurrent: true });
  try {
    await click(win.document.querySelector('input[type="checkbox"]')!); await click(button('Revoke review'));
    assert.match(win.document.body.textContent!, /Store reviewNot approved/);
    assert.doesNotMatch(win.document.body.textContent!, /Approved through/);
    assert.equal(f.calls.filter(call => call.options).length, 1);
  } finally { await f.close(); }
});
test('saved review with changed shipping is not presented as current approval', async () => {
  const f = await mount({ ...base, review, reviewCurrent: false });
  try { assert.match(win.document.body.textContent!, /Needs review again/); assert.doesNotMatch(win.document.body.textContent!, /Approved through/); }
  finally { await f.close(); }
});
test('a late approval from another store cannot update the selected store or trigger a stale reread', async () => {
  const pending = deferred<unknown>(); const f = await mount({ ...base, canApprove: true }, pending);
  try {
    await click(win.document.querySelector('input[type="checkbox"]')!); await click(button('Approve exact review'));
    await f.render('store-b'); await act(async () => pending.resolve({ review })); await settle();
    assert.doesNotMatch(win.document.body.textContent!, /Approved through|Exact native store review saved/);
    assert.equal(f.calls.filter(call => call.path === storePath('store-a', 'shopper-checkout')).length, 1);
  } finally { await f.close(); }
});
function activationBlock() {
  const block = win.document.querySelector('[aria-label="Staged activation"]');
  assert.ok(block, 'Every merchant should see the staged activation block');
  assert.equal(block.querySelectorAll('button,input,select,textarea,form,iframe').length, 0);
  return block;
}
function assertActivationReadOnly(f: Awaited<ReturnType<typeof mount>>) {
  assert.deepEqual(f.calls, [{ path: storePath('store-a', 'shopper-checkout'), options: undefined }]);
}
test('absent activation policy remains disabled even when global customer payments are configured', async () => {
  const f = await mount({ ...base, paymentsEnabled: true });
  try {
    const text = activationBlock().textContent!;
    assert.match(text, /Activation statusDisabled/);
    assert.doesNotMatch(text, /One-time payments enabled|Approved scope|Remaining spend|Remaining payment attempts/);
    assert.match(win.document.body.textContent!, /Customer paymentsConfigured — each cart is verified separately/);
    assert.match(text, /One-time checkout is verified first\. Subscriptions, saved-card upsells and retention stay disabled until separately approved\./);
    assertActivationReadOnly(f);
  } finally { await f.close(); }
});
test('active one-time scope enables only one-time payments and makes no all-features-live claim', async () => {
  const f = await mount({ ...base, paymentsEnabled: true, activation });
  try {
    const text = activationBlock().textContent!;
    assert.match(text, /Activation statusOne-time payments enabled/);
    assert.match(text, /One-time checkout \(one_time\)Approved scope/);
    assert.match(text, /Subscriptions \(subscription\)Disabled/);
    assert.match(text, /Saved-card upsells \(upsell\)Disabled/);
    assert.match(text, /Retention \(retention\)Disabled/);
    assert.doesNotMatch(text, /all features (?:live|enabled)|Subscriptions enabled|upsells enabled|Retention enabled/i);
    assert.match(win.document.body.textContent!, /Store reviewNot approved/);
    assertActivationReadOnly(f);
  } finally { await f.close(); }
});
test('armed verification scope with runtime payments disabled never claims enabled or native proof', async () => {
  const f = await mount({ ...base, activation });
  try {
    const text = activationBlock().textContent!;
    assert.match(text, /Activation statusDisabled/);
    assert.match(text, /Activation modeControlled verification/);
    assert.doesNotMatch(text, /One-time payments enabled/);
    assert.match(text, /Scope approval does not verify a cart or payment/);
    assert.match(win.document.body.textContent!, /Customer payments are still disabled/);
    assert.match(win.document.body.textContent!, /Store reviewNot approved/);
    assertActivationReadOnly(f);
  } finally { await f.close(); }
});
test('remaining activation spend uses exact cents and payment attempts subtract reservations', async () => {
  for (const [policy, amount, attempts] of [
    [activation, '$75.99', '3'],
    [{ ...activation, maxGrossMinor: '9007199254740993', reservedGrossMinor: '1' }, '$90,071,992,547,409.92', '3'],
    [{ ...activation, reservedGrossMinor: '10001', reservedPayments: 6 }, '$0.00', '0'],
  ] as const) {
    const f = await mount({ ...base, activation: policy });
    try {
      const rows = [...activationBlock().querySelectorAll('.data-row')].map(row => row.textContent);
      assert.ok(rows.includes(`Remaining spend (USD)${amount}`));
      assert.ok(rows.includes(`Remaining payment attempts${attempts}`));
      assertActivationReadOnly(f);
    } finally { await f.close(); }
  }
});
test('separately approved scopes are explicit and live mode is labeled without promising other features are enabled', async () => {
  const f = await mount({ ...base, paymentsEnabled: true, activation: { ...activation, mode: 'live', scopes: ['one_time', 'subscription', 'upsell', 'retention'] } });
  try {
    const text = activationBlock().textContent!;
    assert.match(text, /Activation modeApproved live scope/);
    for (const label of ['One-time checkout (one_time)', 'Subscriptions (subscription)', 'Saved-card upsells (upsell)', 'Retention (retention)']) {
      assert.ok([...activationBlock().querySelectorAll('.data-row')].some(row => row.textContent === `${label}Approved scope`));
    }
    assert.doesNotMatch(text, /all features (?:live|enabled)|Subscriptions enabled|upsells enabled|Retention enabled/i);
    assertActivationReadOnly(f);
  } finally { await f.close(); }
});
test('disabled or stale policies and invalid or absent limits never invent enabled state or remaining capacity', async () => {
  for (const policy of [
    { ...activation, enabled: false, current: false, maxGrossMinor: null, maxPayments: null },
    { ...activation, enabled: false, maxGrossMinor: '100.00', reservedPayments: -1 },
    { ...activation, enabled: false, reservedGrossMinor: '-1', maxPayments: 1.5 },
    { ...activation, enabled: false, reservedGrossMinor: 'invalid', reservedPayments: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    const f = await mount({ ...base, paymentsEnabled: true, activation: policy });
    try {
      const text = activationBlock().textContent!;
      assert.match(text, /Activation statusDisabled/);
      assert.doesNotMatch(text, /One-time payments enabled|Remaining spend|Remaining payment attempts|NaN|Infinity/);
      if (!policy.current) assert.doesNotMatch(text, /Approved scope/);
      assertActivationReadOnly(f);
    } finally { await f.close(); }
  }
});
test('owner admin can revoke and issue bounded payment activation grants from ShopperReview without touching read-only activation display', async () => {
  const calls: { path: string; options?: Parameters<Requester>[1] }[] = [];
  const api: Requester = async <T,>(path: string, options?: Parameters<Requester>[1]) => {
    calls.push({ path, options: options && structuredClone(options) });
    if (!options) return { ...base, canApprove: true, review, reviewCurrent: true } as T;
    if (path === '/api/admin/payment-activations/revoke') return { activation: { revoked: true } } as T;
    if (path === '/api/admin/payment-activations') return { activation: { grantId: 'grant-new-1', mode: 'verification' } } as T;
    return {} as T;
  };
  const root = createRoot(win.document.getElementById('root')!);
  await act(async () => root.render(<ShopperReview storeId="store-a" shopDomain="fixture.myshopify.com" csrf="fixture-csrf" api={api} showConnector={false} />));
  await settle();
  try {
    activationBlock();
    const section = win.document.querySelector('[aria-label="Owner payment activation grants"]')!;
    assert.ok(section);
    const inputs = [...section.querySelectorAll<HTMLInputElement>('input:not([type="checkbox"])')];
    const revokeInput = inputs.find(input => input.placeholder === 'Existing grant UUID')!;
    const confirmBox = [...section.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].at(-1)!;
    const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => { setter.call(revokeInput, 'grant-old-1'); revokeInput.dispatchEvent(new win.Event('input', { bubbles: true })); });
    await click(confirmBox);
    await click(button('Revoke payment grant'));
    const revokeCall = calls.find(call => call.path === '/api/admin/payment-activations/revoke');
    assert.ok(revokeCall);
    assert.deepEqual(revokeCall.options?.body, { storeId: 'store-a', grantId: 'grant-old-1' });
    await click(confirmBox);
    await click(button('Issue payment grant'));
    const issueCall = calls.find(call => call.path === '/api/admin/payment-activations');
    assert.ok(issueCall);
    const body = issueCall.options?.body as Record<string, unknown>;
    assert.equal(body.storeId, 'store-a');
    assert.equal(body.reviewId, 'review-a');
    assert.equal(body.mode, 'verification');
    assert.deepEqual(body.operations, ['one_time', 'subscription']);
    assert.equal(body.maxGrossMinor, '500');
    assert.equal(body.maxPayments, 5);
    assert.equal(body.confirmed, true);
    assert.match(section.textContent!, /grant-new-1/);
  } finally { await act(async () => root.unmount()); }
});
after(() => { globalThis.fetch = originalFetch; dom.window.close(); });
