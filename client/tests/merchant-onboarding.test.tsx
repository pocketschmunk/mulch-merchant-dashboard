import * as React from 'react';
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { Connections, MerchantPaymentEvidence } from '../src/pages/Operations';
import { createMerchantOnboardingController, initialMerchantOnboardingState, isSandboxMerchantEnvironment, readSandboxMerchantEvidence, safeSandboxMerchantUrl } from '../src/lib/merchant-onboarding';
import type { MerchantEnvironment, MerchantOnboardingState } from '../src/lib/merchant-onboarding';
import type { Bootstrap, PaymentConnection } from '../src/types';
import type { Requester } from '../src/lib/api';

// Synthetic fixtures only. No browser, database, provider or real application requests.
const origin = 'https://mulch-merchant-dashboard-sandbox.onrender.com';
const context: MerchantEnvironment = { origin, sandboxEnabled: false };
const status: PaymentConnection = {
  environment: 'sandbox', configured: true, accountCreated: true, state: 'verification_pending',
  verificationApproved: false, cardPaymentsStatus: 'active', accountCountryMatches: true,
  checkedAt: '2026-12-02T19:00:00.000Z', requiredActions: ['provider-arbitrary-secret'],
  payoutStatus: 'unavailable_in_sandbox', readyForPayments: false, message: 'provider-secret biz_fixture secret@example.test api_key_fixture',
};
const response = { ...status, url: 'https://sandbox.whop.com/hosted/session?session_token=abc%2Bdef%2Fghi%3D&return_url=https%3A%2F%2Fexample.test%2Freturn' };
const bootstrap: Bootstrap = {
  user: { id: 'fixture-owner', name: 'Fixture owner', email: 'owner@example.test' },
  store: { id: 'fixture-store', name: 'Fixture store', shopDomain: 'fixture.myshopify.com', country: 'US', plan: 'standard', planStatus: 'active',
    readiness: { shopify: 'unconnected', payments: 'awaiting_verification', storeReview: 'pending', consent: false },
    lifetimeGrossMinor: '0', earnedBasisPoints: 280, paymentConnection: status },
  resources: {}, analytics: { revenueMinor: '0', orders: 0, averageOrderMinor: '0', sessions: 0, carts: 0, checkouts: 0, paid: 0, storeConversion: null, checkoutConversion: null, series: [] },
  fees: { lifetimeGrossMinor: '0', earnedBasisPoints: 280, expectedFeeMinor: '0', collectedFeeMinor: '0', refundedMinor: '0', unresolvedAttemptId: null, reviewRequired: false }, capabilities: {},
};
const noop = async () => {};
const noApi: Requester = async () => assert.fail('SSR must not call API');
function html(data: Bootstrap = bootstrap, csrf = 'fixture-csrf') {
  return renderToStaticMarkup(<Connections bootstrap={data} csrf={csrf} api={noApi} type="payments" onChanged={noop} />);
}
function button(markup: string, label: string): string {
  const found = markup.match(new RegExp(`<button[^>]*>${label}</button>`));
  assert.ok(found, `Missing button ${label}`); return found[0];
}
function deferred<T>() {
  let resolve!: (value: T) => void; let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function harness(overrides: Partial<Parameters<typeof createMerchantOnboardingController>[0]> = {}) {
  const writes: MerchantOnboardingState[] = []; let changed = 0;
  const controller = createMerchantOnboardingController({
    storeId: 'fixture-store', csrf: 'fixture-csrf', canMutate: true, sandbox: true,
    api: async <T,>() => response as T, isCurrent: () => true, environment: () => context,
    onChanged: async () => { changed++; }, onState: state => writes.push(state), ...overrides,
  });
  return { controller, writes, changed: () => changed };
}

test('sandbox runtime identity requires exact browser origin or the explicit existing public build flag', () => {
  assert.equal(isSandboxMerchantEnvironment(context), true);
  for (const value of ['', 'https://mulch-merchant-dashboard.onrender.com', `${origin}/`, `${origin}:443`, `${origin}.evil.test`, 'http://mulch-merchant-dashboard-sandbox.onrender.com']) {
    assert.equal(isSandboxMerchantEnvironment({ origin: value, sandboxEnabled: false }), false, value);
  }
  assert.equal(isSandboxMerchantEnvironment({ origin: '', sandboxEnabled: true }), true);
  assert.equal(isSandboxMerchantEnvironment({ origin, sandboxEnabled: false }), true);
});

test('hosted links require a sandbox response and trusted runtime context; production lookalikes fail closed', () => {
  assert.equal(safeSandboxMerchantUrl(response, context), response.url);
  assert.equal(safeSandboxMerchantUrl(response, { origin: 'https://mulch-merchant-dashboard.onrender.com', sandboxEnabled: false }), null);
  assert.equal(safeSandboxMerchantUrl(response, { origin: '', sandboxEnabled: true }), response.url);
  for (const environment of ['production', 'live', undefined, true]) assert.equal(safeSandboxMerchantUrl({ ...response, environment }, context), null);
  const original = globalThis.window;
  try {
    Object.assign(globalThis, { window: { location: { origin: `${origin}.evil.test`, search: '?environment=sandbox&verified=true' } } });
    assert.equal(safeSandboxMerchantUrl(response), null, 'Return query cannot authorize sandbox');
    Object.assign(globalThis, { window: { location: { origin, search: '?verified=true' } } });
    assert.equal(safeSandboxMerchantUrl(response), response.url, 'Default reads actual runtime origin');
  } finally { Object.assign(globalThis, { window: original }); }
});

test('exact HTTPS sandbox authority accepts arbitrary provider paths and legitimate hosted query tokens unchanged', () => {
  for (const url of ['https://sandbox.whop.com', 'https://sandbox.whop.com/', 'https://sandbox.whop.com/not-a-guaranteed-path?token=abc%2B%2F%3D&session=x&session=y', response.url]) {
    assert.equal(safeSandboxMerchantUrl({ ...status, url }, context), url);
  }
  for (const url of [null, 42, {}, '', '/hosted', '//sandbox.whop.com/hosted', 'javascript:alert(1)', 'http://sandbox.whop.com/a',
    'https://whop.com/a', 'https://sandbox.whop.com.evil.test/a', 'https://evil.test/sandbox.whop.com', 'https://sandbox.whop.com./a',
    'https://user@sandbox.whop.com/a', 'https://user:pass@sandbox.whop.com/a', 'https://@sandbox.whop.com/a',
    'https://sandbox.whop.com:443/a', 'https://sandbox.whop.com:8443/a', 'https://sandbox.whop.com:/a',
    'https://sandbox.whop.com/a#', 'https://sandbox.whop.com/a#approved', ' https://sandbox.whop.com/a',
    'https://sandbox.whop.com/a\n', 'https://sandbox.whop.com/\ta', 'https://sandbox.whop.com\\@evil.test/a',
    'https://SANDBOX.whop.com/a', 'https://sandbox%2ewhop.com/a', 'https://sandbox.whop.com/a?token=x%0Ay',
    'https://sandbox.whop.com/a%00b', 'https://sandbox.whop.com/a?token=x%7fy', 'https://sandbox.whop.com/a?token=x%C2%85y']) {
    assert.equal(safeSandboxMerchantUrl({ ...status, url }, context), null, String(url));
  }
});

test('expired or malformed hosted link expiry is rejected without constructing a replacement', () => {
  const now = Date.parse('2026-12-02T19:00:00.000Z');
  assert.equal(safeSandboxMerchantUrl({ ...response, expiresAt: '2026-12-02T19:01:00Z' }, context, now), response.url);
  for (const expiresAt of ['2026-12-02T19:00:00Z', '2026-12-02T18:59:00Z', 'secret@example.test', null, 42]) {
    assert.equal(safeSandboxMerchantUrl({ ...response, expiresAt }, context, now), null);
  }
});

test('status projection discards provider messages, arbitrary actions, account identifiers and extra flags', () => {
  const evidence = readSandboxMerchantEvidence({ ...status, accountId: 'biz_secret_fixture', apiKey: 'secret-key', livePaymentsEnabled: true });
  assert.ok(evidence); assert.equal(evidence.requiredActionCount, 1); assert.equal(evidence.readyForPayments, false);
  assert.doesNotMatch(JSON.stringify(evidence), /provider-secret|provider-arbitrary-secret|biz_|apiKey|@|livePaymentsEnabled/);
  assert.equal(readSandboxMerchantEvidence({ ...status, state: 'verified' }), null, 'Verified requires explicit approval');
  for (const extra of [{ environment: 'production' }, { readyForPayments: true }, { payoutStatus: 'active' }, { configured: 'true' }, { state: 'live' }, { requiredActions: [42] }, { message: null }, { cardPaymentsStatus: 'enabled' }]) {
    assert.equal(readSandboxMerchantEvidence({ ...status, ...extra }), null);
  }
});

test('SSR separates active card capability from pending KYC, country configuration and unavailable payouts', () => {
  const markup = html();
  assert.match(markup, /Card-payment capability · sandbox/); assert.match(markup, />active<\/span>/);
  assert.match(markup, /Identity \/ business verification \(KYC\)/); assert.match(markup, /Pending \/ not approved/);
  assert.match(markup, /A configuration match is not merchant-country verification/);
  assert.match(markup, /Live payments remain disabled/); assert.match(markup, /not production payment readiness/);
  assert.match(markup, /Production store review remains pending/);
  assert.match(button(markup, 'Payouts unavailable in sandbox'), /disabled/);
  assert.doesNotMatch(markup, /Manage payouts|href=|provider-secret|biz_fixture|secret@example|api_key_fixture|provider-arbitrary-secret/);
  assert.match(markup, /Provider action required/);
});

test('sandbox approval remains sandbox only, never live activation or a payout guarantee', () => {
  const approved = { ...status, state: 'verified' as const, verificationApproved: true, requiredActions: [] };
  const markup = html({ ...bootstrap, store: { ...bootstrap.store, paymentConnection: approved, readiness: { ...bootstrap.store.readiness, payments: 'verified' } } });
  assert.match(markup, /Approved in sandbox only/); assert.match(markup, /Verified in sandbox only/);
  assert.match(markup, /Live payments remain disabled/); assert.match(markup, /cannot enable live payments or promise a payout/);
  assert.match(button(markup, 'Payouts unavailable in sandbox'), /disabled/);
  const stale = readSandboxMerchantEvidence({ ...approved, state: 'stale' })!;
  assert.match(renderToStaticMarkup(<MerchantPaymentEvidence status={stale} />), /Not current — refresh required/);
});

test('ordinary production SSR retains current buttons/exports without API calls or sandbox links', () => {
  const { paymentConnection: _unused, ...store } = bootstrap.store;
  const markup = html({ ...bootstrap, store: { ...store, readiness: { ...store.readiness, payments: 'unconnected' } } });
  assert.doesNotMatch(button(markup, 'Manage payouts'), /disabled/);
  assert.doesNotMatch(markup, /href=|sandbox\.whop\.com|Payouts unavailable in sandbox/);
  assert.match(markup, /Existing Whop users can retain their login/);
});

test('fee copy, Standard/Premium paid controls and consent policy remain exact', async () => {
  const markup = html();
  for (const text of ['2.8% below $50,000', '1.5% from $50,000', '0.5% from $250,000', 'tax-inclusive before processor deductions', 'The whole threshold-crossing payment uses the lower rate', 'earned rates never increase', 'Processing fees are separate']) assert.ok(markup.includes(text), text);
  for (const plan of ['standard', 'premium'] as const) assert.doesNotMatch(button(html({ ...bootstrap, store: { ...bootstrap.store, plan } }), 'Connect payments'), /disabled/);
  for (const label of ['Connect payments', 'Refresh verification', 'Record fee-policy consent']) assert.match(button(html(bootstrap, ''), label), /disabled/);
  const requests: unknown[] = [];
  const { controller, changed } = harness({ api: async <T,>(path: string, options?: unknown) => { requests.push({ path, options }); return {} as T; } });
  await controller.consent(); assert.equal(requests.length, 0, 'Unchecked consent makes no request');
  controller.setAccepted(true); await controller.consent();
  assert.deepEqual(requests, [{ path: '/api/stores/fixture-store/consent', options: { method: 'POST', csrf: 'fixture-csrf', body: { policyVersion: 'mulch-2026-11-24-280-150-50', accepted: true } } }]);
  assert.equal(changed(), 1); assert.match(controller.getState().message, /not payment connection or merchant verification/);
});

test('connect performs one explicit same-origin CSRF request and only stores the exact returned sandbox link', async () => {
  const requests: unknown[] = [];
  const { controller, changed } = harness({ api: async <T,>(path: string, options?: unknown) => { requests.push({ path, options }); return response as T; } });
  assert.equal(requests.length, 0, 'Controller construction makes no request');
  await controller.connect('connect');
  assert.deepEqual(requests, [{ path: '/api/stores/fixture-store/connections/payments', options: { method: 'POST', csrf: 'fixture-csrf', body: { action: 'connect' } } }]);
  assert.equal(controller.getState().url, response.url); assert.equal(controller.getState().status?.verificationApproved, false);
  assert.equal(controller.getState().busy, false); assert.equal(changed(), 1);
});

test('refresh is explicit and never preserves or exposes a returned hosted URL; sandbox payouts never call API', async () => {
  const actions: unknown[] = [];
  const { controller } = harness({ api: async <T,>(_path: string, options?: { body?: unknown }) => { actions.push(options?.body); return response as T; } });
  await controller.connect('connect'); assert.equal(controller.getState().url, response.url);
  await controller.connect('refresh'); assert.equal(controller.getState().url, null);
  assert.match(controller.getState().message, /No payment was created/);
  await controller.connect('payouts'); assert.deepEqual(actions, [{ action: 'connect' }, { action: 'refresh' }]);
});

test('unsupported production, legacy and unsafe responses fail closed with fixed copy and no provider URL', async () => {
  for (const data of [{ ...response, environment: 'production', message: 'SECRET' }, { url: response.url, state: 'SECRET', readyForPayments: true }, { ...response, url: 'https://whop.com/live' }]) {
    const { controller } = harness({ api: async <T,>() => data as T });
    await controller.connect('connect');
    assert.equal(controller.getState().url, null); assert.doesNotMatch(JSON.stringify(controller.getState()), /SECRET|https:\/\/whop\.com/);
    assert.match(controller.getState().message + controller.getState().error, /No (?:implemented|safe)/);
  }
});

test('stale connection completion cannot publish a link, status, error, busy result or onChanged into a new store', async () => {
  for (const fail of [false, true]) {
    const pending = deferred<unknown>(); let selected = 'fixture-store';
    const old = harness({ api: async <T,>() => pending.promise as Promise<T>, isCurrent: () => selected === 'fixture-store' });
    old.controller.setAccepted(true); const request = old.controller.connect('connect');
    selected = 'new-store'; old.controller.dispose();
    const next = harness({ storeId: 'new-store' }); const writesBefore = old.writes.length;
    if (fail) pending.reject(new Error('SECRET old store error')); else pending.resolve(response);
    await request;
    assert.equal(old.writes.length, writesBefore); assert.equal(old.changed(), 0);
    assert.deepEqual(old.controller.getState(), initialMerchantOnboardingState());
    assert.deepEqual(next.controller.getState(), initialMerchantOnboardingState()); assert.equal(next.writes.length, 0);
  }
});

test('selection predicate guards completion even before old-component cleanup', async () => {
  const pending = deferred<unknown>(); let selected = true;
  const { controller, writes, changed } = harness({ api: async <T,>() => pending.promise as Promise<T>, isCurrent: () => selected });
  const request = controller.connect('connect'); selected = false; const count = writes.length;
  pending.resolve(response); await request;
  assert.equal(changed(), 0); assert.equal(writes.length, count); assert.equal(controller.getState().url, null);
});

test('stale consent success and errors never reset new-store consent or call onChanged', async () => {
  for (const fail of [false, true]) {
    const pending = deferred<unknown>();
    const old = harness({ api: async <T,>() => pending.promise as Promise<T> });
    old.controller.setAccepted(true); const request = old.controller.consent(); old.controller.dispose();
    const next = harness({ storeId: 'new-store' }); next.controller.setAccepted(true);
    const writesBefore = old.writes.length;
    if (fail) pending.reject(new Error('secret@example.test')); else pending.resolve({});
    await request;
    assert.equal(old.changed(), 0); assert.equal(old.writes.length, writesBefore);
    assert.equal(next.controller.getState().accepted, true); assert.equal(next.controller.getState().message, '');
    assert.deepEqual(old.controller.getState(), initialMerchantOnboardingState());
  }
});

test('unmount/dispose plus reactivation invalidates the earlier request generation', async () => {
  const pending = deferred<unknown>(); const { controller, writes, changed } = harness({ api: async <T,>() => pending.promise as Promise<T> });
  const request = controller.connect('connect'); controller.dispose(); controller.activate(); const count = writes.length;
  pending.resolve(response); await request;
  assert.equal(writes.length, count); assert.equal(changed(), 0); assert.equal(controller.getState().url, null);
});

test('pending onChanged completion or failure cannot publish into a disposed controller', async () => {
  for (const fail of [false, true]) {
    const reloaded = deferred<void>(); let calls = 0;
    const { controller, writes } = harness({ onChanged: () => { calls++; return reloaded.promise; } });
    const request = controller.connect('connect'); await Promise.resolve(); assert.equal(calls, 1);
    controller.dispose(); const count = writes.length;
    if (fail) reloaded.reject(new Error('provider-secret')); else reloaded.resolve();
    await request; assert.equal(writes.length, count); assert.deepEqual(controller.getState(), initialMerchantOnboardingState());
  }
});

test('busy duplicate clicks, missing CSRF and inactive/unpaid guards never start another request', async () => {
  for (const extra of [{ csrf: '' }, { canMutate: false }]) {
    const { controller } = harness({ ...extra, api: async () => assert.fail('Guard must block request') });
    controller.setAccepted(true); await controller.connect('connect'); await controller.connect('refresh'); await controller.consent();
  }
  const pending = deferred<unknown>(); let calls = 0;
  const { controller } = harness({ api: async <T,>() => { calls++; return pending.promise as Promise<T>; } });
  const first = controller.connect('connect'); await controller.connect('refresh'); controller.setAccepted(true); await controller.consent();
  assert.equal(calls, 1); pending.resolve(response); await first;
});

test('server errors are fixed safe text rather than arbitrary keys, identifiers, emails or provider details', async () => {
  const { controller } = harness({ api: async () => { throw new Error('biz_secret api_key_fixture secret@example.test <script>unsafe</script>'); } });
  await controller.connect('connect');
  assert.equal(controller.getState().busy, false); assert.equal(controller.getState().url, null);
  assert.match(controller.getState().error, /could not be confirmed/);
  assert.doesNotMatch(JSON.stringify(controller.getState()), /biz_secret|api_key_fixture|@|<script>/);
});
