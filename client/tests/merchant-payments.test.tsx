import * as React from 'react';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Requester } from '../src/lib/api';
import {
  canConnectMerchantPayments, isCurrentMerchantPaymentOperation, loadMerchantPayments, merchantCountryCodes,
  merchantVerificationFresh, configureMerchantPaymentTax, requestMerchantPaymentAction, safeMerchantWhopUrl,
} from '../src/lib/merchant-payments';
import type { MerchantPaymentScope, MerchantPaymentsStatus } from '../src/lib/merchant-payments';
import { MerchantPaymentsPanel } from '../src/pages/MerchantPayments';

// Synthetic fixtures only; no browser, account, database or network access.
const scope: MerchantPaymentScope = { storeId: 'fixture-store', shopDomain: 'fixture.myshopify.com', ownerId: 'fixture-owner', csrf: 'FIXTURE_CSRF', generation: 1 };
const status: MerchantPaymentsStatus = {
  environment: 'production', configured: true, ready: true, accountCreated: false, state: 'unconnected',
  verificationApproved: false, checkedAt: null, requiredActions: [], readyForPayments: false, message: '',
};
const render = (current: MerchantPaymentsStatus, shopifyReady = true) => renderToStaticMarkup(
  <MerchantPaymentsPanel status={current} shopifyReady={shopifyReady} country="US" />,
);
const expiry = new Date(Date.now() + 60_000).toISOString();

test('country selector contains ISO codes without inventing provider-supported regions', () => {
  assert.equal(new Set(merchantCountryCodes).size, merchantCountryCodes.length);
  assert.ok(merchantCountryCodes.length > 200);
  for (const code of ['US', 'GB', 'CA', 'SG', 'DE']) assert.ok(merchantCountryCodes.includes(code));
  assert.match(render(status), /actual registered country/);
  assert.match(render(status), /Availability is confirmed by Whop/);
});

test('onboarding explains one store account, verified login email and hosted bank/KYC steps', () => {
  const html = render(status);
  for (const text of ['own Whop account and balance', 'verified Mulch sign-in email', 'in this tab', 'Returning does not prove approval', 'Refresh verification', 'Manage payouts']) assert.ok(html.includes(text), text);
  assert.match(html, /Whop’s hosted setup from the Mulch Connect payments or Continue verification link/);
  assert.match(html, /mobile phone rather than the desktop browser for identity document and selfie verification/);
  assert.match(html, /If Whop provides its own QR code or phone handoff/);
  assert.match(html, /verification on your phone, return to the original Mulch browser\/tab and click Refresh verification/);
  assert.match(html, /business and bank details truthfully at Whop, not in Mulch/);
  assert.match(html, /same store account; do not create another account/);
  assert.doesNotMatch(html, /type="password"|name="apiKey"|name="businessId"|target="_blank"|Disconnect payments/);
});

test('disabled or incomplete server infrastructure and unconnected Shopify block native actions', () => {
  for (const current of [{ ...status, configured: false }, { ...status, ready: false }]) {
    assert.equal(canConnectMerchantPayments(current, true), false);
    assert.match(render(current), /disabled=""[^>]*>Connect payments/);
  }
  assert.equal(canConnectMerchantPayments(status, false), false);
  assert.match(render(status, false), /Shopify app in Store &amp; Shopify first/);
  assert.equal(canConnectMerchantPayments({ ...status, state: 'blocked' }, true), false);
});

test('pending accounts resume their same verification and cannot replace their country', () => {
  const html = render({ ...status, accountCreated: true, registeredCountry: 'US', state: 'verification_pending' });
  assert.match(html, /Verification not finished/);
  assert.match(html, /Continue verification/);
  assert.match(html, /<select(?=[^>]*disabled="")[^>]*>/);
  assert.match(html, /replacement are support-only/);
  assert.match(html, /disabled=""[^>]*>Manage payouts/);
});

test('only current native-approved evidence renders verification complete, never live-payment success', () => {
  const now = Date.now();
  const approved = { ...status, accountCreated: true, state: 'verified' as const, verificationApproved: true, checkedAt: new Date(now - 1000).toISOString() };
  assert.equal(merchantVerificationFresh(approved, now), true);
  assert.match(render(approved), /Whop verification complete/);
  assert.match(render(approved), /does not enable customer charges/);
  for (const changed of [{ checkedAt: new Date(now - 300_000).toISOString() }, { checkedAt: new Date(now + 1000).toISOString() }, { verificationApproved: false }, { checkedAt: null }]) {
    assert.equal(merchantVerificationFresh({ ...approved, ...changed }, now), false);
  }
  assert.equal(merchantVerificationFresh({ ...approved, state: 'verification_pending' }, now), false);
});

test('Whop redirects accept only an unexpired exact HTTPS production host', () => {
  const url = 'https://whop.com/verify-identity/biz_FIXTURE/';
  assert.equal(safeMerchantWhopUrl(url, expiry), url);
  for (const unsafe of ['https://sandbox.whop.com/verify-identity/x', 'https://whop.com.evil.test/x', 'https://evil.test/x', 'https://user:pass@whop.com/x', 'http://whop.com/x', 'https://whop.com:9443/x', 'https://whop.com/x#fragment', ' https://whop.com/x', 'https://whop.com\\@evil.test/x', 'javascript:alert(1)']) {
    assert.equal(safeMerchantWhopUrl(unsafe, expiry), null, unsafe);
  }
  assert.equal(safeMerchantWhopUrl(url, new Date(Date.now() - 1).toISOString()), null);
  assert.equal(safeMerchantWhopUrl(url, undefined), null);
});

test('status and explicit mutations use only the captured store endpoint and CSRF; country is creation-only', async () => {
  const calls: { path: string; options: unknown }[] = [];
  const api: Requester = async <T,>(path: string, options?: unknown) => { calls.push({ path, options }); return status as T; };
  await loadMerchantPayments(api, scope.storeId);
  await requestMerchantPaymentAction(api, scope, 'connect', 'US');
  await requestMerchantPaymentAction(api, scope, 'refresh', 'GB');
  await requestMerchantPaymentAction(api, scope, 'payouts', 'CA');
  assert.deepEqual(calls, [
    { path: '/api/stores/fixture-store/merchant-onboarding', options: undefined },
    { path: '/api/stores/fixture-store/connections/payments', options: { method: 'POST', csrf: 'FIXTURE_CSRF', body: { action: 'connect', country: 'US' } } },
    { path: '/api/stores/fixture-store/connections/payments', options: { method: 'POST', csrf: 'FIXTURE_CSRF', body: { action: 'refresh' } } },
    { path: '/api/stores/fixture-store/connections/payments', options: { method: 'POST', csrf: 'FIXTURE_CSRF', body: { action: 'payouts' } } },
  ]);
  assert.throws(() => requestMerchantPaymentAction(api, scope, 'connect', 'ZZ'), /registered country/);
});

test('store, shop, user, session and operation changes discard stale results', () => {
  assert.equal(isCurrentMerchantPaymentOperation(scope, { ...scope }), true);
  for (const changed of [{ storeId: 'another-store' }, { shopDomain: 'other.myshopify.com' }, { ownerId: 'another-owner' }, { csrf: 'ANOTHER_CSRF' }, { generation: 2 }]) {
    assert.equal(isCurrentMerchantPaymentOperation(scope, { ...scope, ...changed }), false);
  }
});

test('source follows the same-tab path only after both operation and strict Whop-link guards', async () => {
  const source = await readFile(new URL('../src/pages/MerchantPayments.tsx', import.meta.url), 'utf8');
  assert.match(source, /safeMerchantWhopUrl\(response.url, response.expiresAt\)/);
  assert.match(source, /await onChanged\(\);\s*if \(!current\(scope\)\) return;/);
  assert.match(source, /window.location.assign\(safe\)/);
  assert.doesNotMatch(source, /window.open|localStorage|sessionStorage|document.cookie|URLSearchParams/);
});

test('tax remittance state renders clearly and configureMerchantPaymentTax posts with CSRF', async () => {
  const offHtml = render({ ...status, accountCreated: true, state: 'verified', verificationApproved: true, taxRemittedBy: 'none' });
  assert.match(offHtml, /Not configured \(quotes \$0\.00\)/);
  assert.match(offHtml, /Enable Whop tax collection/);
  const onHtml = render({ ...status, accountCreated: true, state: 'verified', verificationApproved: true, taxRemittedBy: 'whop' });
  assert.match(onHtml, /Whop collects and remits/);
  assert.doesNotMatch(onHtml, /Enable Whop tax collection/);
  const calls: { path: string; options: unknown }[] = [];
  const api: Requester = async <T,>(path: string, options?: unknown) => { calls.push({ path, options }); return status as T; };
  await configureMerchantPaymentTax(api, scope, 'whop');
  assert.deepEqual(calls, [{ path: '/api/stores/fixture-store/merchant-onboarding/tax', options: { method: 'POST', csrf: 'FIXTURE_CSRF', body: { taxRemittedBy: 'whop' } } }]);
});
