import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createCustomerPortalClient, CustomerPortalError, customerPortalPolicy, readCustomerPortalAccessFragment, safePortalAuthorizeUrl } from '../src/lib/customer-portal';
import type { PortalSession, PortalTransport } from '../src/lib/customer-portal';
import { CustomerPortal, CustomerPortalAccessLinks, CustomerPortalDelivery } from '../src/pages/CustomerPortal';
import type { Requester } from '../src/lib/api';
const storeId = randomUUID(); const subId = randomUUID(); const deliveryId = randomUUID();
const session: PortalSession = { token: 'a'.repeat(43), csrfToken: 'b'.repeat(43), expiresAt: '2099-01-01T00:00:00.000Z', policyVersion: customerPortalPolicy };
function fixture(data: unknown = {}) {
  const calls: { path: string; options: RequestInit }[] = [];
  const transport = (async (path, options) => { calls.push({ path: String(path), options: options || {} }); return new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } }); }) as PortalTransport;
  return { calls, client: createCustomerPortalClient(storeId, transport) };
}
test('fragment capability parser accepts one explicit secret, never email or membership authority', () => {
  const access = `${randomUUID()}.${'z'.repeat(43)}`;
  assert.equal(readCustomerPortalAccessFragment({ hash: `#access=${access}` }), access);
  for (const hash of ['#email=public@example.test', '#membership=mem_public', `#access=${access}&access=${access}`, `#access=${access}&email=public@example.test`, '#access=short']) assert.equal(readCustomerPortalAccessFragment({ hash }), '');
});
test('exchange sends explicit consent and policy through same-origin POST without secret query/referrer', async () => {
  const f = fixture(session); const access = `${randomUUID()}.${'x'.repeat(43)}`;
  await f.client.exchange(access);
  assert.equal(f.calls[0].path, `/api/customer-portal/stores/${storeId}/exchange`); assert.ok(!f.calls[0].path.includes(access));
  assert.equal(f.calls[0].options.method, 'POST'); assert.equal(f.calls[0].options.credentials, 'same-origin');
  assert.equal(f.calls[0].options.referrerPolicy, 'no-referrer'); assert.equal(f.calls[0].options.cache, 'no-store');
  assert.deepEqual(JSON.parse(String(f.calls[0].options.body)), { access, accepted: true, policyVersion: customerPortalPolicy });
});
test('customer reads require capability, and mutations require bound customer CSRF headers', async () => {
  const f = fixture({ subscriptions: [] }); await f.client.subscriptions(session);
  const readHeaders = f.calls[0].options.headers as Record<string, string>;
  assert.equal(readHeaders['X-Mulch-Portal-Token'], session.token); assert.equal(readHeaders['X-Mulch-Portal-Csrf'], undefined);
  await f.client.logout(session); const writeHeaders = f.calls[1].options.headers as Record<string, string>;
  assert.equal(writeHeaders['X-Mulch-Portal-Token'], session.token); assert.equal(writeHeaders['X-Mulch-Portal-Csrf'], session.csrfToken);
  assert.equal(f.calls[1].options.body, '{}');
});
test('lost response replay preserves the exact request ID and command; action checks are read-only', async () => {
  const f = fixture({ state: 'unknown' }); const requestId = randomUUID(); const action = { subscriptionId: subId, type: 'cancel' as const, requestId, confirmed: true as const };
  await f.client.perform(session, action); await f.client.perform(session, action);
  assert.equal(f.calls[0].options.body, f.calls[1].options.body); assert.equal(f.calls[0].path, f.calls[1].path);
  assert.equal(f.calls[0].path, `/api/customer-portal/stores/${storeId}/subscriptions/${subId}/cancel`);
  const actionId = randomUUID(); await f.client.action(session, actionId); assert.equal(f.calls[2].options.method, 'GET'); assert.equal(f.calls[2].options.body, undefined);
});
test('delivery updates use PATCH with exact immutable delivery version, not charges or order edits', async () => {
  const f = fixture(); const action = { subscriptionId: subId, deliveryId, type: 'delivery' as const, requestId: randomUUID(), expectedVersion: 4,
    address: { name: 'Isolated test customer', line1: 'Isolated address', city: 'Test city', postalCode: '00000', country: 'US' }, deliveryAt: '2099-01-01T00:00:00.000Z', confirmed: true as const };
  await f.client.perform(session, action); assert.equal(f.calls[0].options.method, 'PATCH');
  assert.equal(f.calls[0].path, `/api/customer-portal/stores/${storeId}/subscriptions/${subId}/deliveries/${deliveryId}`);
  const body = JSON.parse(String(f.calls[0].options.body)); assert.equal(body.expectedVersion, 4); assert.equal(body.requestId, action.requestId);
  assert.equal(body.subscriptionId, undefined); assert.equal(body.deliveryId, undefined); assert.equal(body.type, undefined);
});
test('invalid resource IDs and arbitrary server error messages are not forwarded to UI', async () => {
  assert.throws(() => createCustomerPortalClient('not-a-store'), CustomerPortalError);
  const f = fixture(); assert.throws(() => f.client.action(session, 'mem_not_authority'), CustomerPortalError); assert.equal(f.calls.length, 0);
  const client = createCustomerPortalClient(storeId, (async () => new Response(JSON.stringify({ error: 'portal_unavailable', message: 'SECRET raw native provider tokens' }), { status: 503 })) as PortalTransport);
  await assert.rejects(client.subscriptions(session), error => error instanceof CustomerPortalError && !error.message.includes('SECRET'));
});
test('customer page is usable, honest and contains no email/membership authority or refund action', () => {
  const html = renderToStaticMarkup(<CustomerPortal storeId={storeId} />);
  assert.match(html, /Customer subscription portal/); assert.match(html, /Open my subscriptions/); assert.match(html, /single-use access link/);
  assert.match(html, /No self-service refunds/); assert.doesNotMatch(html, /type="email"|mem_private|provider-secret|Available balance/);
  assert.match(html, /policy mulch-customer-portal-2026-12-10/);
});
test('billed delivery controls are disabled and owner access controls require explicit confirmation', () => {
  const html = renderToStaticMarkup(<CustomerPortalDelivery delivery={{ id: deliveryId, subscriptionId: subId, state: 'billed', version: 1, deliveryAt: '2099-01-01T00:00:00.000Z', editable: false, address: null }} disabled={false} onSubmit={() => { throw new Error('must not mutate'); }} />);
  assert.match(html, /immutable/); assert.match(html, /fieldset disabled/); assert.match(html, /Update future delivery/);
  const api: Requester = async () => { throw new Error('SSR must not call merchant or provider APIs'); };
  const owner = renderToStaticMarkup(<CustomerPortalAccessLinks storeId={storeId} csrf="test-csrf" api={api} />);
  assert.match(owner, /Issue single-use access link/); assert.match(owner, /Revoke customer portal access/); assert.match(owner, /No message is sent automatically/);
  assert.match(owner, /disabled=""/);
});
test('portal capability state is never persisted or logged by new page/client', async () => {
  for (const file of ['../src/pages/CustomerPortal.tsx', '../src/lib/customer-portal.ts']) {
    const source = await readFile(new URL(file, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /localStorage\.|sessionStorage\.|console\.(?:log|warn|error|info)|sendBeacon\(/);
  }
});


test('genuine customer discovery uses a read-only same-origin request without exchanging an owner link', async () => {
  const f = fixture({ authenticated: true, csrfToken: 'c'.repeat(43), expiresAt: session.expiresAt, accessToken: 'PRIVATE_PROVIDER_TOKEN', customerId: 'user_Private' });
  const value = await f.client.signInSession();
  assert.deepEqual(value, { authenticated: true, csrfToken: 'c'.repeat(43), expiresAt: session.expiresAt });
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0].path, `/api/customer-portal/stores/${storeId}/sign-in-session`);
  assert.equal(f.calls[0].options.method, 'GET'); assert.equal(f.calls[0].options.body, undefined);
  assert.equal(f.calls[0].options.credentials, 'same-origin'); assert.equal(f.calls[0].options.cache, 'no-store');
});

test('verified customer sign-in requires explicit portal consent and the customer-auth CSRF header, not merchant CSRF', async () => {
  const f = fixture(session); await f.client.signIn('c'.repeat(43));
  assert.equal((f.calls[0].options.headers as Record<string, string>)['X-Mulch-Customer-CSRF'], 'c'.repeat(43));
  assert.equal((f.calls[0].options.headers as Record<string, string>)['X-CSRF-Token'], undefined);
  assert.deepEqual(JSON.parse(String(f.calls[0].options.body)), { accepted: true, policyVersion: customerPortalPolicy });
});

test('malformed or expired discovery never provides a customer sign-in capability', async () => {
  for (const data of [{ authenticated: true, csrfToken: 'short', expiresAt: session.expiresAt },
    { authenticated: true, csrfToken: 'c'.repeat(43), expiresAt: '2000-01-01T00:00:00.000Z' },
    { authenticated: true, csrfToken: 'c'.repeat(43), expiresAt: 'invalid' }, {}]) {
    await assert.rejects(fixture(data).client.signInSession(), CustomerPortalError);
  }
  assert.deepEqual(await fixture({ authenticated: false, accessToken: 'NOT_AUTHORITY' }).client.signInSession(), { authenticated: false });
});

function portalAuthorizeUrl() {
  const url = new URL('https://api.whop.com/oauth/authorize');
  url.search = new URLSearchParams({ client_id: 'app_kvKMQEHEskWmPe', redirect_uri: 'https://merchant.example.test/api/customer-auth/callback',
    response_type: 'code', scope: 'openid', state: 's'.repeat(43), nonce: 'n'.repeat(43), code_challenge: 'c'.repeat(43), code_challenge_method: 'S256' }).toString();
  return url;
}
test('standalone sign-in requires explicit consent and an exact minimal Whop PKCE authorization URL', async () => {
  const url = portalAuthorizeUrl(), f = fixture({ authorizeUrl: url.href, accessToken: 'NOT_RETURNED_TO_PAGE' });
  await assert.rejects(() => f.client.startSignIn(false, 'https://merchant.example.test'), CustomerPortalError);
  assert.equal(f.calls.length, 0);
  assert.equal(await f.client.startSignIn(true, 'https://merchant.example.test'), url.href);
  assert.equal(f.calls[0].path, `/api/customer-portal/stores/${storeId}/sign-in-start`);
  assert.deepEqual(JSON.parse(String(f.calls[0].options.body)), { accepted: true, policyVersion: customerPortalPolicy });
  assert.equal(f.calls[0].options.method, 'POST'); assert.equal(f.calls[0].options.credentials, 'same-origin');
  assert.equal((f.calls[0].options.headers as Record<string, string>)['X-Mulch-Checkout-Token'], undefined);
});
test('standalone portal sign-in never redirects to an arbitrary host, callback, scope or non-PKCE response', () => {
  for (const change of [
    (url: URL) => { url.host = 'whop.example.test'; },
    (url: URL) => { url.searchParams.set('redirect_uri', 'https://other.example.test/api/customer-auth/callback'); },
    (url: URL) => { url.searchParams.set('redirect_uri', 'https://merchant.example.test/api/customer-auth/callback?token=private'); },
    (url: URL) => { url.searchParams.set('scope', 'openid member:payment_methods:use'); },
    (url: URL) => { url.searchParams.set('response_type', 'token'); },
    (url: URL) => { url.searchParams.set('code_challenge_method', 'plain'); },
    (url: URL) => { url.searchParams.delete('nonce'); },
    (url: URL) => { url.searchParams.append('state', 'duplicate'); },
    (url: URL) => { url.searchParams.set('login_hint', 'private@example.test'); },
    (url: URL) => { url.hash = '#private'; },
  ]) { const url = portalAuthorizeUrl(); change(url); assert.throws(() => safePortalAuthorizeUrl(url.href, 'https://merchant.example.test'), CustomerPortalError); }
  const html = renderToStaticMarkup(<CustomerPortal storeId={storeId} />);
  assert.match(html, /Sign in with Whop/); assert.match(html, /No new purchase or checkout is required/);
});

test('createRetentionIntent requires customer CSRF, verifies cancellationPerformed false, and builds exact same-origin offer URL', async () => {
  const subId = '43aa8326-c819-4213-800e-8bf9043bc630';
  const reqId = '11111111-1111-4111-8111-111111111111';
  const intentId = '22222222-2222-4222-8222-222222222222';
  const token = 't'.repeat(43);
  const csrf = 'c'.repeat(43);
  const expiresAt = new Date(Date.now() + 600000).toISOString();
  const ok = fixture({ id: intentId, token, expiresAt, cancellationPerformed: false }, 201);
  const url = await ok.client.createRetentionIntent(subId, csrf, reqId, 'https://merchant.example.test');
  assert.equal(url, `https://merchant.example.test/customer-offers/cancellation-intents/${intentId}#token=${token}`);
  assert.equal(ok.calls[0].path, `/api/customer-upsells/subscriptions/${subId}/cancellation-intents`);
  assert.equal(ok.calls[0].options.method, 'POST');
  assert.equal(ok.calls[0].options.credentials, 'same-origin');
  assert.equal((ok.calls[0].options.headers as Record<string, string>)['X-Mulch-Customer-CSRF'], csrf);
  assert.deepEqual(JSON.parse(String(ok.calls[0].options.body)), { requestId: reqId, requested: true });
  await assert.rejects(ok.client.createRetentionIntent(subId, 'short', reqId, 'https://merchant.example.test'), CustomerPortalError);
  await assert.rejects(fixture({ id: intentId, token, expiresAt, cancellationPerformed: true }, 201).client.createRetentionIntent(subId, csrf, reqId, 'https://merchant.example.test'), CustomerPortalError);
  await assert.rejects(fixture({ id: intentId, token, expiresAt: '2000-01-01T00:00:00.000Z', cancellationPerformed: false }, 201).client.createRetentionIntent(subId, csrf, reqId, 'https://merchant.example.test'), CustomerPortalError);
});
