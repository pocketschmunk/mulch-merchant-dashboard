import * as React from 'react';
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { SandboxSalesPanel } from '../src/pages/SandboxSales';
import { DashboardPage } from '../src/pages/Dashboard';
import { routes } from '../src/lib/routes';
import type { Bootstrap, SandboxSalesReport } from '../src/types';
import type { Requester } from '../src/lib/api';

const report: SandboxSalesReport = {
  environment: 'sandbox', currencyCode: 'USD', period: '30d', generatedAt: '2026-12-03T02:00:00.000Z',
  summary: { capturedCount: 1, testOrderCount: 1, pendingCount: 0, reviewCount: 0,
    capturedGrossMinor: '3295', expectedFeeMinor: '92', collectedFeeMinor: '92' },
  items: [{ id: 'test-only-cart', createdAt: '2026-12-02T21:30:00.000Z', state: 'order_created',
    paymentId: 'pay_testOnly', paidAt: '2026-12-02T21:42:39.813Z', grossMinor: '3295', expectedFeeMinor: '92',
    collectedFeeMinor: '92', basisPoints: 280, feeStatus: 'collected', shopifyOrderId: 'gid://shopify/Order/123',
    shopifyOrderName: 'Sandbox order 123', orderStatus: 'created', reviewRequired: false }], hasMore: false,
};
const render = (value: SandboxSalesReport | null | undefined) => renderToStaticMarkup(<SandboxSalesPanel report={value} />);
const bootstrap: Bootstrap = {
  user: { id: 'internal-owner', email: 'fixture@example.test', name: 'Test only' },
  store: { id: 'internal-store', name: 'Test store', shopDomain: 'mulch-integration-test.myshopify.com', country: 'US',
    plan: 'standard', planStatus: 'active', readiness: { shopify: 'verified', payments: 'unconnected', storeReview: 'pending', consent: true },
    lifetimeGrossMinor: '0', earnedBasisPoints: 280 },
  analytics: { revenueMinor: '0', orders: 0, averageOrderMinor: '0', sessions: 0, carts: 0, checkouts: 0, paid: 0,
    storeConversion: null, checkoutConversion: null, series: [] },
  fees: { lifetimeGrossMinor: '0', earnedBasisPoints: 280, expectedFeeMinor: '0', collectedFeeMinor: '0',
    refundedMinor: '0', unresolvedAttemptId: null, reviewRequired: false }, resources: {}, capabilities: {}, sandboxSales: report,
};
const api: Requester = async () => { throw new Error('Rendering must not call any API'); };
const noop = async () => {};
const page = (path: string, data: Bootstrap = bootstrap) => renderToStaticMarkup(<DashboardPage
  route={routes.find(route => route.path === path)!} bootstrap={data} access={{ hasAccess: true, entitlements: [], plans: [], verification: { configured: true, message: 'Test' } }}
  stores={[data.store]} csrf="test-only" api={api} onChanged={noop} onCreated={noop} onStore={() => {}} refreshAccess={noop} />);

test('report is absent when server supplied no sandbox evidence', () => {
  assert.equal(render(undefined), ''); assert.equal(render(null), '');
  assert.equal(render({ ...report, environment: 'production' } as unknown as SandboxSalesReport), '');
});
test('verified payment, actual fee and TEST order appear with honest sandbox boundaries', () => {
  const html = render(report);
  for (const value of ['Sandbox sales &amp; collected fees', '$32.95', '$0.92', 'Capture verified', 'Collected', 'TEST order created',
    'pay_testOnly', 'gid://shopify/Order/123', 'Fake-money sandbox', 'not spendable provider balance', 'not fulfillment proof', 'does not refresh provider evidence']) assert.ok(html.includes(value), value);
  assert.doesNotMatch(html, /<button|<a |<form|Refund payment|Cancel subscription|Shopify fulfillment verified/);
});
test('requested fees and quote amounts never masquerade as collected or captured', () => {
  const item = { ...report.items[0], paidAt: null, paymentId: null, collectedFeeMinor: null, feeStatus: 'awaiting_payment' as const, orderStatus: 'not_created' as const, shopifyOrderId: null, shopifyOrderName: null };
  const html = render({ ...report, summary: { ...report.summary, capturedCount: 0, capturedGrossMinor: '0', expectedFeeMinor: '0', collectedFeeMinor: '0', testOrderCount: 0, pendingCount: 1 }, items: [item] });
  assert.match(html, /Reserved quote, not captured/); assert.match(html, /Awaiting payment/); assert.match(html, /Not verified/);
  assert.doesNotMatch(html, /Capture verified|TEST order created/);
});
test('missing actual fee remains pending and is not formatted as a collected zero', () => {
  const html = render({ ...report, items: [{ ...report.items[0], collectedFeeMinor: null, feeStatus: 'pending' }] });
  assert.match(html, /Collection pending/); assert.match(html, /Not verified/);
});
test('mismatched actual fee amount remains visible with a review warning', () => {
  const html = render({ ...report, summary: { ...report.summary, collectedFeeMinor: '90', reviewCount: 1 },
    items: [{ ...report.items[0], collectedFeeMinor: '90', feeStatus: 'review_required', orderStatus: 'review_required', reviewRequired: true, shopifyOrderId: null, shopifyOrderName: null }] });
  assert.match(html, /\$0\.90/); assert.match(html, /Review required/); assert.match(html, /Missing or mismatched proof/);
  assert.doesNotMatch(html, /TEST order created/);
});
test('empty and truncated periods are explicit; totals are not limited to visible rows', () => {
  assert.match(render({ ...report, items: [] }), /No merchant-child sandbox sales in this period/);
  assert.match(render({ ...report, hasMore: true }), /Summary totals cover every eligible record/);
});
test('money formatting stays exact beyond JavaScript safe integer precision', () => {
  assert.match(render({ ...report, summary: { ...report.summary, capturedGrossMinor: '900719925474099312' } }), /\$9,007,199,254,740,993\.12/);
});
test('references are escaped rather than interpreted as HTML or checkout links', () => {
  const html = render({ ...report, items: [{ ...report.items[0], shopifyOrderName: '<script>untrusted</script>' }] });
  assert.match(html, /&lt;script&gt;untrusted&lt;\/script&gt;/); assert.doesNotMatch(html, /<script|href=/);
});
for (const path of ['', 'analytics/overview', 'analytics/orders']) test(`sandbox report appears on the intended paid Standard route: ${path || 'Home'}`, () => {
  const html = page(path); assert.match(html, /Sandbox sales &amp; collected fees/);
  if (path !== 'analytics/orders') assert.match(html, /No captured revenue yet/);
  assert.equal(bootstrap.analytics.revenueMinor, '0'); assert.equal(bootstrap.fees.lifetimeGrossMinor, '0');
});
test('production bootstrap and unrelated merchant screens do not show the sandbox panel', () => {
  assert.doesNotMatch(page('', { ...bootstrap, sandboxSales: undefined }), /Sandbox sales &amp; collected fees/);
  assert.doesNotMatch(page('settings/payments'), /Sandbox sales &amp; collected fees/);
});
