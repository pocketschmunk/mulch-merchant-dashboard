import * as React from 'react';
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Requester } from '../src/lib/api';
import type { Store } from '../src/types';
import { SandboxCheckout, SandboxCheckoutPanel, safeSandboxCheckoutUrl } from '../src/pages/SandboxCheckout';
import type { SandboxCheckoutStatus } from '../src/pages/SandboxCheckout';

// Synthetic fixtures only. No account, provider, browser or application API calls.
const store: Store = {
  id: 'fixture-sandbox-store', name: 'Fixture store', shopDomain: 'fixture.myshopify.com', country: 'US',
  plan: 'standard', planStatus: 'active', readiness: { shopify: 'unconnected', payments: 'unconnected', storeReview: 'pending', consent: false },
  lifetimeGrossMinor: '0', earnedBasisPoints: 280,
};
const status: SandboxCheckoutStatus = {
  enabled: true, configured: true, shopifyWriteReady: true,
  attempts: [{ id: 'fixture-attempt', state: 'checkout_created', purchaseUrl: 'https://sandbox.whop.com/checkout/fixture' }],
};
const noop = () => {};
function markup(data: SandboxCheckoutStatus | null = status, props: Partial<React.ComponentProps<typeof SandboxCheckoutPanel>> = {}) {
  return renderToStaticMarkup(<SandboxCheckoutPanel status={data} onCreate={noop} onRefresh={noop} onProcess={noop} onRecover={noop} {...props} />);
}
function button(html: string, label: string): string {
  const found = html.match(new RegExp(`<button[^>]*>${label}</button>`));
  assert.ok(found, `Missing button: ${label}`);
  return found[0];
}

test('runtime component is absent without the exact sandbox build flag and makes no SSR request', () => {
  const api: Requester = async () => { assert.fail('SSR must not call any API'); };
  assert.equal(renderToStaticMarkup(<SandboxCheckout store={store} csrf="fixture-csrf" api={api} />), '');
});

test('strict URL helper accepts only HTTPS on the exact sandbox authority', () => {
  for (const value of ['https://sandbox.whop.com/', 'https://sandbox.whop.com/checkout/fixture?test=1', 'https://sandbox.whop.com']) {
    assert.equal(safeSandboxCheckoutUrl(value), new URL(value).href);
  }
  for (const value of [undefined, null, 42, {}, '', '/checkout', '//sandbox.whop.com/checkout', 'javascript:alert(1)',
    'http://sandbox.whop.com/checkout', 'https://whop.com/checkout', 'https://pay.mulchcheckout.com/?plan=standard',
    'https://sandbox.whop.com.evil.test/checkout', 'https://evil.test/sandbox.whop.com', 'https://sandbox.whop.com./checkout',
    'https://user@sandbox.whop.com/checkout', 'https://user:pass@sandbox.whop.com/checkout', 'https://@sandbox.whop.com/checkout',
    'https://sandbox.whop.com:443/checkout', 'https://sandbox.whop.com:8443/checkout', 'https://sandbox.whop.com:/checkout',
    'https://sandbox.whop.com/checkout#', 'https://sandbox.whop.com/checkout#paid', ' https://sandbox.whop.com/checkout',
    'https://sandbox.whop.com/checkout\n', 'https://sandbox.whop.com/\tcheckout', 'https://sandbox.whop.com\\@evil.test/checkout',
    'https://SANDBOX.whop.com/checkout', 'https://sandbox%2ewhop.com/checkout']) {
    assert.equal(safeSandboxCheckoutUrl(value), null, String(value));
  }
});

test('strict URL helper enforces the 2048-character limit before and after normalization', () => {
  const prefix = 'https://sandbox.whop.com/';
  const limit = prefix + 'a'.repeat(2048 - prefix.length);
  assert.equal(safeSandboxCheckoutUrl(limit), limit);
  assert.equal(safeSandboxCheckoutUrl(limit + 'a'), null);
  assert.equal(safeSandboxCheckoutUrl(prefix + 'é'.repeat(400)), null, 'Encoded URL must also fit the limit');
});

test('panel labels the fixed customer test honestly and links only to fake checkout in a protected new tab', () => {
  const html = markup();
  assert.match(html, /Customer checkout · fake payment only/);
  assert.match(html, /USD 10\.00 · one custom item/);
  assert.match(html, /No real charge\. Not a subscription\./);
  assert.match(html, /not a Mulch membership checkout or native Shopify checkout/);
  assert.match(html, /No live checkout fallback/);
  assert.match(html, /href="https:\/\/sandbox\.whop\.com\/checkout\/fixture" target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer"/);
  assert.doesNotMatch(button(html, 'Create sandbox checkout'), /disabled/);
  assert.doesNotMatch(button(html, 'Verify payment / reconcile'), /disabled/);
  assert.match(html, /client never asserts that payment was made/);
  assert.match(html, /There is no polling or automatic replacement/);
  assert.match(html, /not real revenue or verified fulfillment/);
});

test('unsafe or absent purchase URLs never produce an external link or live fallback', () => {
  for (const purchaseUrl of [undefined, 'https://whop.com/checkout/live', 'https://sandbox.whop.com:443/checkout', 'https://sandbox.whop.com/checkout#paid']) {
    const html = markup({ ...status, attempts: [{ ...status.attempts[0], purchaseUrl }] });
    assert.doesNotMatch(html, /<a\b|href=/);
    assert.match(html, /No safe sandbox checkout link/);
  }
});

test('disabled or unconfigured server status prevents creation and reconciliation with explicit notices', () => {
  for (const overrides of [{ enabled: false }, { configured: false }]) {
    const html = markup({ ...status, ...overrides });
    assert.match(button(html, 'Create sandbox checkout'), /disabled/);
    assert.match(button(html, 'Verify payment / reconcile'), /disabled/);
  }
  assert.match(markup({ ...status, enabled: false }), /server has disabled sandbox checkout/);
  assert.match(markup({ ...status, configured: false }), /credentials are not configured on the server/);
  const unavailable = markup(null);
  assert.match(button(unavailable, 'Create sandbox checkout'), /disabled/);
  assert.match(unavailable, /Refresh status before creating/);
});

test('missing Shopify write permission does not claim readiness or permit reconciliation', () => {
  const html = markup({ ...status, shopifyWriteReady: false });
  assert.match(html, /Shopify test-order writes are not ready/);
  assert.match(html, /Required authorization or write permission/);
  assert.match(button(html, 'Verify payment / reconcile'), /disabled/);
  assert.doesNotMatch(button(html, 'Create sandbox checkout'), /disabled/, 'A fake checkout is independent of Shopify write readiness');
});

test('order_created disables processing and reports only explicit test-order evidence', () => {
  const html = markup({ ...status, attempts: [{ id: 'fixture-finished', state: 'order_created', paymentId: 'fixture-payment',
    order: { id: 'fixture-order', name: '#TEST-1', test: true, total: '10.00', currencyCode: 'USD' }, message: 'Fixture reconciliation result' }] });
  assert.match(button(html, 'Verify payment / reconcile'), /disabled/);
  assert.match(html, /fixture-payment/);
  assert.match(html, /#TEST-1/);
  assert.match(html, /Test order/);
  assert.match(html, /USD 10\.00/);
  assert.match(html, /Fixture reconciliation result/);
  assert.doesNotMatch(html, /customer@example\.test|Collected revenue|Payment successful/);
});

test('a non-test order is a warning, never silently labeled as a test', () => {
  const html = markup({ ...status, attempts: [{ id: 'fixture-review', state: 'order_created',
    order: { id: 'fixture-order', name: '#REVIEW', test: false, total: '10.00', currencyCode: 'USD' } }] });
  assert.match(html, /Non-test order reported — stop and review/);
  assert.doesNotMatch(html, />Test order</);
});

test('uncertain creation and ambiguous outcomes tell the owner to retry the same request, not auto replace', () => {
  const html = markup({ ...status, attempts: [{ id: 'fixture-unknown', state: 'order_create_unknown', message: 'Review required' }] },
    { retryCreate: true, error: 'Fixture network failure' });
  assert.match(html, /role="alert"/);
  assert.match(html, /Fixture network failure/);
  assert.match(html, /retries the same request ID; it does not start a replacement test/);
  assert.match(html, /ambiguous, unknown or failed outcomes/);
  assert.match(html, /existing attempt before deciding to start another test/);
  assert.match(html, /order_create_unknown/);
  assert.match(html, /No order reported/);
});

test('busy operations and absent CSRF token disable all mutation controls', () => {
  for (const operation of ['creating', 'refreshing', 'processing'] as const) {
    const html = markup(status, { operation });
    for (const label of ['Create sandbox checkout', 'Refresh status', 'Verify payment / reconcile']) {
      assert.match(button(html, label), /disabled/);
    }
  }
  const html = markup(status, { canMutate: false });
  assert.match(button(html, 'Create sandbox checkout'), /disabled/);
  assert.match(button(html, 'Verify payment / reconcile'), /disabled/);
  assert.match(html, /session has no CSRF token/);
  assert.doesNotMatch(button(html, 'Refresh status'), /disabled/);
});

test('approved recovery is available only for a paid order_uncertain attempt', () => {
  const html = markup({ ...status, attempts: [{ id: 'fixture-uncertain', state: 'order_uncertain', paymentId: 'fixture-payment',
    recovery: { available: true, used: false } }] });
  assert.doesNotMatch(button(html, 'Run approved recovery once'), /disabled/);
  assert.match(html, /One approved USD10 test-order recovery using this existing paid attempt/);
  assert.match(html, /checks Shopify first\/reuses the existing match/);
  assert.match(html, /no new charge/);
  assert.match(html, /duplicate test order remains possible/);
});

test('recovery is disabled while busy, without CSRF, or without Shopify writes', () => {
  const uncertain = { ...status, attempts: [{ id: 'fixture-uncertain', state: 'order_uncertain', paymentId: 'fixture-payment',
    recovery: { available: true, used: false } }] };
  assert.match(button(markup(uncertain, { operation: 'recovering' }), 'Run approved recovery once'), /disabled/);
  assert.match(button(markup(uncertain, { canMutate: false }), 'Run approved recovery once'), /disabled/);
  assert.match(button(markup({ ...uncertain, shopifyWriteReady: false }), 'Run approved recovery once'), /disabled/);
});

test('used recovery is not offered even when the server reports it was once available', () => {
  const html = markup({ ...status, attempts: [{ id: 'fixture-used', state: 'order_uncertain', paymentId: 'fixture-payment',
    recovery: { available: true, used: true, outcome: 'already_consumed' } }] });
  assert.doesNotMatch(html, /Run approved recovery once/);
});

test('separately approved diagnostic is available without reopening the consumed recovery', () => {
  const diagnostic = { ...status, attempts: [{ id: 'fixture-diagnostic', state: 'order_uncertain', paymentId: 'fixture-payment',
    recovery: { available: false, used: true, outcome: 'known_rejection' }, diagnosticRecovery: { available: true, used: false } }] };
  const html = markup(diagnostic, { onDiagnose: noop });
  assert.doesNotMatch(button(html, 'Run approved diagnostic once'), /disabled/);
  assert.doesNotMatch(html, /Run approved recovery once/);
  assert.match(html, /Preserves the first recovery/);
  assert.match(html, /No new charge; duplicate-test-order risk remains/);
  for (const props of [{ operation: 'diagnosing' as const }, { canMutate: false }, { onDiagnose: undefined }]) {
    assert.match(button(markup(diagnostic, { onDiagnose: noop, ...props }), 'Run approved diagnostic once'), /disabled/);
  }
  assert.match(button(markup({ ...diagnostic, shopifyWriteReady: false }, { onDiagnose: noop }), 'Run approved diagnostic once'), /disabled/);
});

test('used, unpaid, unavailable or completed diagnostic attempts cannot offer another diagnostic action', () => {
  for (const attempt of [
    { id: 'fixture-used', state: 'order_uncertain', paymentId: 'fixture-payment', diagnosticRecovery: { available: true, used: true } },
    { id: 'fixture-unpaid', state: 'order_uncertain', diagnosticRecovery: { available: true, used: false } },
    { id: 'fixture-unavailable', state: 'order_uncertain', paymentId: 'fixture-payment', diagnosticRecovery: { available: false, used: false } },
    { id: 'fixture-done', state: 'order_created', paymentId: 'fixture-payment', diagnosticRecovery: { available: true, used: false } },
  ]) assert.doesNotMatch(markup({ ...status, attempts: [attempt] }, { onDiagnose: noop }), /Run approved diagnostic once/);
});

test('native validation detail is displayed as escaped text, not markup or success proof', () => {
  const html = markup({ ...status, attempts: [{ id: 'fixture-rejected', state: 'order_uncertain', paymentId: 'fixture-payment',
    message: 'Shopify diagnostic: INVALID; field order; validation: <script>synthetic</script>',
    diagnosticRecovery: { available: false, used: true, outcome: 'known_rejection' } }] });
  assert.match(html, /validation: &lt;script&gt;synthetic&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script>|Run approved diagnostic once/);
  assert.match(html, /No order reported/);
});
