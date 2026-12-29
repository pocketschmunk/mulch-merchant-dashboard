import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createCustomerPortalClient, customerPortalPolicy, CustomerPortalError, readPortalPaymentMethodSetup, readPortalPaymentMethodStatus } from '../src/lib/customer-portal';
import type { PortalPaymentMethodStatus, PortalSession, PortalTransport } from '../src/lib/customer-portal';
import { CustomerPortalPaymentMethodControls } from '../src/pages/CustomerPortal';
import { mountSubscriptionSetup } from '../src/lib/customer-subscription-enrollment';
import { continueShopperPayment } from '../src/lib/shopper-checkout';
import type { WhopLoader } from '../src/lib/shopper-checkout';
const storeId = randomUUID(), subscriptionId = randomUUID(), setupId = randomUUID(), origin = 'https://card-client.example';
const session: PortalSession = { token: 'a'.repeat(43), csrfToken: 'b'.repeat(43), expiresAt: '2099-01-01T00:00:00.000Z', policyVersion: customerPortalPolicy };
const ready: PortalPaymentMethodStatus = { state: 'buyer_oauth_setup_ready', consentAvailable: true, setupCreationAvailable: true,
  replacementImplemented: true, nativeVerified: false, version: 0, paymentAccountId: 'biz_CardClient', returnUrl: `${origin}/customer-portal/${storeId}` };
const pending = { setupId, state: 'requires_action', version: 0, nativeVerified: false, clientSecret: 'sint_CardClient_secret_SYNTHETIC' };
function fixture(value: unknown) {
  const calls: { path: string; init: RequestInit }[] = [];
  const transport = (async (path, init) => { calls.push({ path: String(path), init: init || {} }); return Response.json(value, { status: 202 }); }) as PortalTransport;
  return { calls, client: createCustomerPortalClient(storeId, transport) };
}
test('card setup sends only the setup confirmation token, explicit recurring consent, exact version and both CSRF proofs', async () => {
  const f = fixture(pending), input = { requestId: randomUUID(), confirmationToken: 'ctok_SYNTHETIC', expectedVersion: 0, accepted: true };
  assert.deepEqual(await f.client.createPaymentMethodSetup(session, subscriptionId, 'c'.repeat(43), input), pending);
  await f.client.createPaymentMethodSetup(session, subscriptionId, 'c'.repeat(43), input);
  assert.equal(f.calls[0].path, `/api/customer-portal/stores/${storeId}/subscriptions/${subscriptionId}/payment-method/setup`);
  assert.equal(f.calls[0].init.body, f.calls[1].init.body);
  assert.deepEqual(JSON.parse(String(f.calls[0].init.body)), { ...input, allowOffSession: true, policyVersion: customerPortalPolicy });
  const headers = f.calls[0].init.headers as Record<string,string>;
  assert.equal(headers['X-Mulch-Portal-Token'], session.token); assert.equal(headers['X-Mulch-Portal-Csrf'], session.csrfToken); assert.equal(headers['X-Mulch-Customer-CSRF'], 'c'.repeat(43));
  assert.equal(f.calls[0].init.credentials, 'same-origin'); assert.equal(f.calls[0].init.cache, 'no-store'); assert.equal(f.calls[0].init.referrerPolicy, 'no-referrer');
  assert.doesNotMatch(f.calls[0].path, /ctok_|payt_|sint_|token=/);
});
test('complete operation accepts a local setup UUID only, never an arbitrary native saved-method ID', async () => {
  const success = { setupId, state: 'succeeded', version: 1, nativeVerified: true }, f = fixture(success);
  assert.deepEqual(await f.client.completePaymentMethodSetup(session, subscriptionId, 'c'.repeat(43), setupId), success);
  assert.equal(f.calls[0].path, `/api/customer-portal/stores/${storeId}/subscriptions/${subscriptionId}/payment-method/setups/${setupId}/complete`);
  assert.equal(f.calls[0].init.method, 'POST'); assert.equal(f.calls[0].init.body, '{}');
  await assert.rejects(f.client.completePaymentMethodSetup(session, subscriptionId, 'c'.repeat(43), 'payt_Arbitrary'), CustomerPortalError);
  assert.equal(f.calls.length, 1);
});
test('no implicit consent, saved-ID substitution or invalid method version can reach transport', async () => {
  const f = fixture(pending), command = { requestId: randomUUID(), confirmationToken: 'ctok_SYNTHETIC', expectedVersion: 0, accepted: true };
  for (const change of [{ accepted: false }, { confirmationToken: 'payt_Arbitrary' }, { expectedVersion: -1 }, { expectedVersion: 1.5 }])
    await assert.rejects(f.client.createPaymentMethodSetup(session, subscriptionId, 'c'.repeat(43), { ...command, ...change }), CustomerPortalError);
  await assert.rejects(f.client.createPaymentMethodSetup(session, subscriptionId, '', command), CustomerPortalError); assert.equal(f.calls.length, 0);
});
test('setup responses strip provider data and never mark processing/SDK/permission as native verified success', () => {
  assert.deepEqual(readPortalPaymentMethodSetup({ ...pending, accessToken: 'PRIVATE', payment_method_id: 'payt_PRIVATE' }), pending);
  for (const value of [{ ...pending, nativeVerified: true }, { ...pending, version: -1 }, { ...pending, setupId: 'sint_Native' },
    { ...pending, state: 'permission_granted' }, { ...pending, state: 'succeeded', nativeVerified: true }, { ...pending, clientSecret: 'https://foreign.example' }])
    assert.throws(() => readPortalPaymentMethodSetup(value), CustomerPortalError);
});
test('status validates exact hosted return location and dedicated child, not an arbitrary URL or fake permission success', async () => {
  assert.deepEqual(readPortalPaymentMethodStatus(ready, ready.returnUrl), ready);
  for (const change of [{ returnUrl: 'https://foreign.example' }, { paymentAccountId: 'biz_9mMz04b8KEJcd7' }, { version: undefined },
    { state: 'buyer_oauth_consent_required' }, { nativeVerified: true }, { replacementImplemented: false }])
    assert.throws(() => readPortalPaymentMethodStatus({ ...ready, ...change }, ready.returnUrl), CustomerPortalError);
  const f = fixture(ready); assert.deepEqual(await f.client.paymentMethodStatus(session, subscriptionId, origin), ready);
});
test('actual SDK setup helper mounts buyer-present setup mode with no amount or fallback and destroys on abort', async () => {
  const calls: unknown[] = [], events: Record<string, { onReady?: () => void; onChange?: (v:{complete:boolean}) => void }> = {};
  let destroyed = 0, readyCount = 0, complete = false;
  const payments = { create(kind: string, options: typeof events[string]) { events[kind] = options; return { mount(node: unknown) { calls.push({ kind, node }); } }; },
    async createConfirmationToken(input: unknown) { calls.push(input); return { confirmationToken: 'ctok_SDK', type: 'card' }; }, destroy() { destroyed++; } };
  const loader = (() => (options: unknown) => { calls.push(options); return { payments: { create(options: unknown) { calls.push(options); return payments; } } }; }) as unknown as WhopLoader;
  const signal = new AbortController(), nodes = { email: {} as HTMLElement, payment: {} as HTMLElement, branding: {} as HTMLElement };
  const card = await mountSubscriptionSetup('biz_CardClient', ready.returnUrl!, nodes, { onReady() { readyCount++; }, onComplete(v) { complete = v; }, onError() { assert.fail('Unexpected SDK error'); } }, signal.signal, loader);
  assert.deepEqual(calls[0], { environment: 'production' });
  assert.deepEqual(calls[1], { accountId: 'biz_CardClient', mode: 'setup', currency: 'usd', returnUrl: ready.returnUrl,
    paymentMethodConfiguration: { enabled: ['card'], disabled: ['shop_pay'], include_platform_defaults: false } });
  events.email.onReady?.(); events.payment.onReady?.(); assert.equal(readyCount, 0); events.branding.onReady?.(); assert.equal(readyCount, 1);
  events.payment.onChange?.({ complete: true }); assert.equal(complete, true);
  assert.equal((await card.createConfirmationToken({})).confirmationToken, 'ctok_SDK');
  signal.abort(); card.destroy(); assert.equal(destroyed, 1); await assert.rejects(card.createConfirmationToken({}));
});
test('SDK handleNextAction result is ignored as proof and only drives the documented buyer action', async () => {
  const calls: unknown[] = [], loader = (() => () => ({ payments: { async handleNextAction(input: unknown) { calls.push(input); return { status: 'succeeded' }; } } })) as unknown as WhopLoader;
  const result = await continueShopperPayment(pending.clientSecret, new AbortController().signal, loader);
  assert.equal(result, undefined); assert.deepEqual(calls, [{ clientSecret: pending.clientSecret }]);
});
test('card UI presents explicit consent, no-charge setup, original payment identity and native GET proof accurately', () => {
  const html = renderToStaticMarkup(<CustomerPortalPaymentMethodControls status={ready} disabled={false} onConsent={() => { throw Error(); }}
    onCreate={async () => { throw Error('No SSR mutation'); }} onComplete={async () => { throw Error('No SSR mutation'); }} />);
  assert.match(html, /Save replacement card/); assert.match(html, /explicitly authorize/); assert.match(html, /Setup charges nothing/); assert.match(html, /Original payments keep their original card identity/);
  assert.match(html, /disabled=""/); assert.doesNotMatch(html, /type="text"|saved card is not available|customer.*refund/i);
  const success = renderToStaticMarkup(<CustomerPortalPaymentMethodControls status={{ ...ready, setup: { setupId, state: 'succeeded', version: 1, nativeVerified: true } }} disabled={false} onConsent={() => { throw Error(); }} />);
  assert.match(success, /Native card setup and replacement were verified/); assert.match(success, /Submitted payments are unchanged/);
});

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
type LocalSdk = { payments: { create: (options: Record<string, unknown>) => unknown; handleNextAction: (input: { clientSecret: string }) => Promise<unknown> } };
let mountedSdk: LocalSdk;
// The installed SDK loader caches the constructor, so keep one constructor and
// provide each mounted fixture's local handle. Never load an external SDK script.
const localSdk = () => mountedSdk;
async function mountMethodControls(initialSetup?: PortalPaymentMethodStatus['setup']) {
  const { JSDOM, VirtualConsole } = await import('jsdom');
  const dom = new JSDOM('<!doctype html><div id="method-root"></div>', {
    url: ready.returnUrl, pretendToBeVisual: true, virtualConsole: new VirtualConsole(),
  });
  const win = dom.window, previous = new Map<string, PropertyDescriptor | undefined>();
  const calls: { path: string; init: RequestInit }[] = [], actions: string[] = [];
  const creation = deferred<unknown>(), action = deferred<unknown>(), nextAction = deferred<unknown>();
  const completions: (unknown | Promise<unknown>)[] = [];
  let tokens = 0, destroys = 0, closed = false;
  const transport = (async (path, init = {}) => {
    calls.push({ path: String(path), init });
    assert.equal(init.method, 'POST'); assert.equal(init.credentials, 'same-origin');
    const headers = init.headers as Record<string, string>;
    assert.equal(headers['X-Mulch-Portal-Token'], session.token);
    assert.equal(headers['X-Mulch-Customer-CSRF'], 'c'.repeat(43));
    let value: unknown;
    if (String(path).endsWith('/payment-method/setup')) value = await creation.promise;
    else {
      assert.equal(String(path), `/api/customer-portal/stores/${storeId}/subscriptions/${subscriptionId}/payment-method/setups/${setupId}/complete`);
      assert.equal(init.body, '{}'); assert.ok(completions.length, 'Unexpected completion/polling'); value = await completions.shift();
    }
    return Response.json(value);
  }) as PortalTransport;
  for (const [name, value] of Object.entries({ window: win, document: win.document, navigator: win.navigator,
    HTMLElement: win.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true,
    fetch: () => assert.fail('Ambient network forbidden in mounted fixture') })) {
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  (win as unknown as { WhopElements: typeof localSdk }).WhopElements = localSdk;
  mountedSdk = { payments: {
    create(options) {
      assert.equal(options.mode, 'setup'); assert.equal(options.accountId, ready.paymentAccountId); assert.equal(options.returnUrl, ready.returnUrl);
      assert.equal('amount' in options, false);
      return {
        create(_kind: string, callbacks: { onReady: () => void; onChange?: (event: { complete: boolean }) => void }) {
          return { mount(node: HTMLElement) { assert.ok(node.isConnected); callbacks.onReady(); callbacks.onChange?.({ complete: true }); } };
        },
        async createConfirmationToken(input: unknown) { assert.deepEqual(input, {}); tokens++; return { type: 'card', confirmationToken: 'ctok_MOUNTED' }; },
        destroy() { destroys++; },
      };
    },
    async handleNextAction(input) { actions.push(input.clientSecret); return actions.length === 1 ? action.promise : nextAction.promise; },
  } };
  const client = createCustomerPortalClient(storeId, transport);
  const { createRoot } = await import('react-dom/client'), root = createRoot(win.document.getElementById('method-root')!);
  const onCreate = (input: { requestId: string; confirmationToken: string; expectedVersion: number; accepted: boolean }) => client.createPaymentMethodSetup(session, subscriptionId, 'c'.repeat(43), input);
  const onComplete = (id: string) => client.completePaymentMethodSetup(session, subscriptionId, 'c'.repeat(43), id);
  async function settle() { await React.act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); }
  async function click(node: Element) { await React.act(async () => { node.dispatchEvent(new win.MouseEvent('click', { bubbles: true })); }); await settle(); }
  function button(text: string) { const node = [...win.document.querySelectorAll('button')].find(value => value.textContent === text); assert.ok(node, text); return node; }
  await React.act(async () => root.render(<CustomerPortalPaymentMethodControls status={{ ...ready, ...(initialSetup ? { setup: initialSetup } : {}) }} disabled={false}
    onConsent={() => assert.fail('Unexpected consent redirect')} onCreate={onCreate} onComplete={onComplete} />));
  await settle();
  async function start() {
    const consent = win.document.querySelector('input[type="checkbox"]'); assert.ok(consent); await click(consent);
    const save = button('Save replacement card'); assert.equal(save.disabled, false); await click(save);
  }
  async function unmount() { if (!closed) { closed = true; await React.act(async () => root.unmount()); } }
  async function close() {
    await unmount(); dom.window.close();
    for (const [name, descriptor] of previous) { if (descriptor) Object.defineProperty(globalThis, name, descriptor); else Reflect.deleteProperty(globalThis, name); }
  }
  return { win, calls, actions, creation, action, nextAction, completions, settle, click, button, start, unmount, close,
    counts: () => ({ tokens, destroys, creates: calls.filter(value => value.path.endsWith('/payment-method/setup')).length,
      completes: calls.filter(value => value.path.endsWith('/complete')).length }) };
}
const processing = { setupId, state: 'processing' as const, version: 0, nativeVerified: false };
const succeeded = { setupId, state: 'succeeded' as const, version: 1, nativeVerified: true };

test('mounted replacement handles a late GET secret, then the latest rotated action on the same setup and requires final server proof', async () => {
  const f = await mountMethodControls(), proof = deferred<unknown>();
  try {
    f.completions.push({ ...pending, clientSecret: 'sint_CardClient_secret_LATE' }, proof.promise);
    await f.start(); await React.act(async () => f.creation.resolve(processing)); await f.settle();
    assert.deepEqual(f.actions, ['sint_CardClient_secret_LATE']);
    assert.deepEqual(f.counts(), { tokens: 1, destroys: 0, creates: 1, completes: 1 });
    assert.doesNotMatch(f.win.document.body.textContent!, /Native card setup and replacement were verified/);
    assert.equal(f.button('Check same card setup').disabled, true);
    await React.act(async () => f.action.resolve({ status: 'succeeded' })); await f.settle();
    assert.equal(f.counts().completes, 2); assert.doesNotMatch(f.win.document.body.textContent!, /Native card setup and replacement were verified/);
    await React.act(async () => proof.resolve({ ...pending, clientSecret: 'sint_CardClient_secret_ROTATED_OLD' })); await f.settle();
    assert.equal(f.actions.length, 1, 'No automatic action/polling loop'); assert.equal(f.button('Save replacement card').disabled, true);
    f.completions.push({ ...pending, clientSecret: 'sint_CardClient_secret_ROTATED_CURRENT' }, succeeded);
    await f.click(f.button('Check same card setup'));
    assert.deepEqual(f.actions, ['sint_CardClient_secret_LATE', 'sint_CardClient_secret_ROTATED_CURRENT']);
    await React.act(async () => f.nextAction.resolve({ status: 'succeeded' })); await f.settle();
    assert.match(f.win.document.body.textContent!, /Native card setup and replacement were verified/);
    assert.match(f.win.document.body.textContent!, /method version 1/);
    assert.deepEqual(f.counts(), { tokens: 1, destroys: 0, creates: 1, completes: 4 });
    assert.doesNotMatch(f.win.document.body.innerHTML, /sint_CardClient_secret_|ctok_MOUNTED/);
    assert.equal(f.win.document.querySelector('script'), null);
  } finally { await f.close(); }
});

test('mounted action rejection retains the setup for explicit latest-action checking without repost or private error disclosure', async () => {
  const f = await mountMethodControls();
  try {
    await f.start(); await React.act(async () => f.creation.resolve(pending)); await f.settle();
    await React.act(async () => f.action.reject(Error('SYNTHETIC_PRIVATE_PROVIDER_SECRET'))); await f.settle();
    assert.equal(f.counts().completes, 0); assert.equal(f.button('Save replacement card').disabled, true);
    assert.doesNotMatch(f.win.document.body.textContent!, /SYNTHETIC_PRIVATE_PROVIDER_SECRET|Native card setup and replacement were verified/);
    f.completions.push({ ...pending, clientSecret: 'sint_CardClient_secret_RETRY_ACTION' }, succeeded);
    await f.click(f.button('Check same card setup')); await React.act(async () => f.nextAction.resolve({ status: 'succeeded' })); await f.settle();
    assert.match(f.win.document.body.textContent!, /Native card setup and replacement were verified/);
    assert.deepEqual(f.counts(), { tokens: 1, destroys: 0, creates: 1, completes: 2 });
    assert.deepEqual(f.actions, [pending.clientSecret, 'sint_CardClient_secret_RETRY_ACTION']);
  } finally { await f.close(); }
});

test('mounted reload checks the existing setup and destroys SDK on unmount before a late action result', async () => {
  const f = await mountMethodControls(processing);
  try {
    assert.equal(f.button('Save replacement card').disabled, true);
    f.completions.push(pending); await f.click(f.button('Check same card setup'));
    assert.deepEqual(f.actions, [pending.clientSecret]);
    await f.unmount(); assert.equal(f.counts().destroys, 1);
    await React.act(async () => f.action.resolve({ status: 'succeeded' })); await f.settle();
    assert.deepEqual(f.counts(), { tokens: 0, destroys: 1, creates: 0, completes: 1 });
    assert.equal(f.win.document.getElementById('method-root')!.textContent, '');
  } finally { await f.close(); }
});

test('portal card replacement blocks stored Whop cards and requires a freshly entered card', async () => {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<div id="method-stored"></div>', { url: ready.returnUrl });
  const win = dom.window, names = ['window', 'document', 'navigator', 'HTMLElement', 'IS_REACT_ACT_ENVIRONMENT'] as const;
  const previous = new Map(names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const [name, value] of Object.entries({ window: win, document: win.document, navigator: win.navigator, HTMLElement: win.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true })) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  (win as unknown as { WhopElements: typeof localSdk }).WhopElements = localSdk;
  let paymentChange: ((v: { complete: boolean; paymentMethod: { id: string | null; type: string } | null }) => void) | undefined;
  let tokens = 0;
  mountedSdk = { payments: {
    create() {
      return {
        create(kind: string, callbacks: { autoSelect?: boolean; onReady: () => void; onChange?: typeof paymentChange }) {
          if (kind === 'payment') { assert.equal(callbacks.autoSelect, false); paymentChange = callbacks.onChange; }
          return { mount() { callbacks.onReady(); if (kind === 'payment') callbacks.onChange?.({ complete: true, paymentMethod: { id: 'payt_Existing', type: 'card' } }); } };
        },
        async createConfirmationToken() { tokens++; return { type: 'card', confirmationToken: 'ctok_FRESH' }; },
        destroy() {},
      };
    },
    async handleNextAction() { return { status: 'succeeded' }; },
  } };
  const { createRoot } = await import('react-dom/client'), root = createRoot(win.document.getElementById('method-stored')!);
  try {
    await React.act(async () => root.render(<CustomerPortalPaymentMethodControls status={ready} disabled={false}
      onConsent={() => { throw Error(); }} onCreate={async () => pending} onComplete={async () => pending} />));
    await React.act(async () => { await new Promise(r => setTimeout(r, 0)); });
    const checkbox = win.document.querySelector('input[type="checkbox"]') as HTMLInputElement;
    await React.act(async () => { checkbox.click(); });
    const button = [...win.document.querySelectorAll('button')].find(v => v.textContent === 'Save replacement card')!;
    assert.equal(button.disabled, true);
    assert.match(win.document.body.textContent!, /Previously saved Whop cards cannot be submitted/);
    await React.act(async () => { paymentChange?.({ complete: true, paymentMethod: { id: null, type: 'card' } }); });
    assert.equal(button.disabled, false);
    assert.doesNotMatch(win.document.body.textContent!, /Previously saved Whop cards cannot be submitted/);
    assert.equal(tokens, 0);
  } finally {
    await React.act(async () => root.unmount()); dom.window.close();
    for (const name of names) { const d = previous.get(name); if (d) Object.defineProperty(globalThis, name, d); else Reflect.deleteProperty(globalThis, name); }
  }
});
