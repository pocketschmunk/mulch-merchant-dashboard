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
