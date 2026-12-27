import * as React from 'react';
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { routes, authPaths, resolveRoute } from '../src/lib/routes';
import { DashboardPage, configKindsByRoute, screenTypes } from '../src/pages/Dashboard';
import { HelpPage, guides } from '../src/pages/Help';
import { MerchantBillingRecovery } from '../src/components/MerchantBillingRecovery';
import { CheckoutPreview } from '../src/components/CheckoutBuilder';
import { StoreCreator, PurchasePage } from '../src/pages/Purchase';
import { ResourceFields } from '../src/components/ResourceFields';
import { AuthPage } from '../src/pages/Auth';
import { schemas, freshConfig } from '../src/lib/resourceSchemas';
import { initialDesign } from '../src/lib/builder';
import { Shell } from '../src/components/Shell';
import type { Access, Bootstrap, Session } from '../src/types';
import type { Requester } from '../src/lib/api';
// Synthetic accounts exist exclusively in tests; no app import or public fixture route.
const session: Session = { authenticated: true, user: { id: 'test-owner', name: 'Internal fixture', email: 'fixture@example.test' }, csrfToken: 'fixture-csrf' };
const bootstrap: Bootstrap = { user: session.user!, store: { id: 'fixture-store', name: 'Internal fixture store', shopDomain: 'fixture.myshopify.com', country: 'US', plan: 'premium', planStatus: 'active', readiness: { shopify: 'unconnected', payments: 'unconnected', storeReview: 'pending', consent: false }, lifetimeGrossMinor: '0', earnedBasisPoints: 280 }, resources: {}, analytics: { revenueMinor: '0', orders: 0, averageOrderMinor: '0', sessions: 0, carts: 0, checkouts: 0, paid: 0, storeConversion: null, checkoutConversion: null, series: [], mrrMinor: '0', subscribers: 0, churn: null, upcomingRenewals: [] }, fees: { lifetimeGrossMinor: '0', earnedBasisPoints: 280, expectedFeeMinor: '0', collectedFeeMinor: '0', refundedMinor: '0', unresolvedAttemptId: null, reviewRequired: false }, capabilities: {} };
const access: Access = { hasAccess: true, entitlements: [{ id: 'unassigned', status: 'active', plan: 'premium', storeId: null }], plans: [], verification: { configured: true, message: 'Test-only proof' } };
const api: Requester = async () => { throw new Error('SSR test must never call provider or API'); };
const noop = async () => {};
for (const route of routes) test(`paid route is wired and renders: ${route.path || 'Home'}`, () => {
  assert.ok(screenTypes[route.path]);
  const html = renderToStaticMarkup(<DashboardPage route={route} bootstrap={bootstrap} access={access} stores={[bootstrap.store]} csrf="test" api={api} onChanged={noop} onCreated={noop} onStore={() => {}} refreshAccess={noop} />);
  assert.ok(html.length > 50); assert.doesNotMatch(html, /This destination is not implemented/);
  assert.doesNotMatch(html, /assistant|openai|\bmcp\b|ai-mcp/i);
});
for (const route of routes.filter(item => item.premium)) test(`Standard sees explicit upgrade gate, not editor: ${route.path}`, () => {
  const standard = { ...bootstrap, store: { ...bootstrap.store, plan: 'standard' as const } };
  const html = renderToStaticMarkup(<DashboardPage route={route} bootstrap={standard} access={access} stores={[standard.store]} csrf="test" api={api} onChanged={noop} onCreated={noop} onStore={() => {}} refreshAccess={noop} />);
  assert.match(html, /PREMIUM FEATURE/); assert.match(html, /no Premium resource data is requested/); assert.doesNotMatch(html, /Save draft|resource-form/);
  assert.match(html, /cancellation settings/); assert.match(html, /\$250 monthly per store/); assert.doesNotMatch(html, /payment recovery|dunning|failed-renewal/i);
});
for (const kind of Object.keys(schemas) as (keyof typeof schemas)[]) test(`exact field form renders without raw JSON editor: ${kind}`, () => {
  const html = renderToStaticMarkup(<ResourceFields kind={kind} config={freshConfig(kind)} onChange={() => {}} designs={[]} />);
  assert.ok(html.length > 20); assert.doesNotMatch(html, /JSON|apiKey|accessToken/);
});
test('sample preview has disabled charge presentation and no scripts', () => {
  for (const device of ['desktop', 'mobile'] as const) {
    const html = renderToStaticMarkup(<CheckoutPreview design={initialDesign()} device={device} />);
    assert.match(html, /SAMPLE PREVIEW/); assert.match(html, /payment disabled/); assert.match(html, /Sample product/); assert.doesNotMatch(html, /<script|<form|<button/);
  }
});
test('purchase gate has exact paid URLs and never exposes dashboard navigation', () => {
  const html = renderToStaticMarkup(<PurchasePage session={session} access={null} error="Provider missing" busy={false} refresh={noop} logout={noop} />);
  assert.match(html, /https:\/\/pay\.mulchcheckout\.com\/\?plan=standard/); assert.match(html, /https:\/\/pay\.mulchcheckout\.com\/\?plan=premium/);
  assert.match(html, /\$150/); assert.match(html, /\$250/); assert.match(html, /Provider verification unavailable/); assert.doesNotMatch(html, /nav-rail|href="\/dashboard/);
});
test('store creator exposes active unassigned entitlement ID, no client plan override', () => {
  const html = renderToStaticMarkup(<StoreCreator access={access} csrf="test" api={api} onCreated={noop} />);
  assert.match(html, /value="unassigned"/); assert.match(html, /server chooses the plan/); assert.doesNotMatch(html, /name="plan"|value="standard"|value="premium"/);
  assert.match(html, /maxLength="100"/i); assert.match(html, /Declared country/);
  assert.match(html, /business country remains unverified until provider review/);
  assert.doesNotMatch(html, /Verification country|server verified|maxLength="120"/i);
  const none = renderToStaticMarkup(<StoreCreator access={{ ...access, entitlements: [] }} csrf="test" api={api} onCreated={noop} />); assert.match(none, /No active unassigned membership/); assert.doesNotMatch(none, /<form/);
});
test('navigation contains every functional destination and readiness badges', () => {
  const html = renderToStaticMarkup(<Shell route={routes[0]} store={bootstrap.store} stores={[bootstrap.store]} session={session} onStore={() => {}} logout={noop} refreshAccess={noop} dark={false} toggleTheme={() => {}}>Test-only content</Shell>);
  for (const route of routes) assert.ok(html.includes(route.title.replaceAll('&', '&amp;')), route.title);
  assert.match(html, /Payments not verified/); assert.match(html, /2.8% earned fee/); assert.match(html, /Your money, when you need it/);
  assert.doesNotMatch(html, /Payment recovery|subscriptions\/recovery|dunning/i);
  for (const title of ['Subscriptions: Setup', 'Subscriptions: Portal', 'Subscriptions: Subscribers', 'Settings: Plan &amp; billing']) assert.ok(html.includes(title), title);
});
test('retired store-data destination is unavailable and never advertised', () => {
  assert.deepEqual(Object.keys(screenTypes).sort(), routes.map(route => route.path).sort());
  assert.equal(configKindsByRoute['settings/ai-mcp'], undefined);
  assert.equal(screenTypes['settings/ai-mcp'], undefined);
  for (const path of ['/dashboard/settings/ai-mcp', '/dashboard/settings/ai-mcp/']) assert.equal(resolveRoute(path), null);
  let calls = 0;
  const requester: Requester = async () => { calls++; throw new Error('Retired destination must not request data'); };
  const stale = renderToStaticMarkup(<DashboardPage route={{ path: 'settings/ai-mcp', title: 'Retired destination', group: 'Settings', description: '' }} bootstrap={bootstrap} access={access} stores={[bootstrap.store]} csrf="test" api={requester} onChanged={noop} onCreated={noop} onStore={() => {}} refreshAccess={noop} />);
  assert.match(stale, /This destination is not implemented/);
  assert.equal(calls, 0);
  const shell = renderToStaticMarkup(<Shell route={routes[0]} store={bootstrap.store} stores={[bootstrap.store]} session={session} onStore={() => {}} logout={noop} refreshAccess={noop} dark={false} toggleTheme={() => {}}>Test-only content</Shell>);
  const purchase = renderToStaticMarkup(<PurchasePage session={session} access={null} error="" busy={false} refresh={noop} logout={noop} />);
  for (const html of [shell, stale, purchase, renderToStaticMarkup(<HelpPage />)]) assert.doesNotMatch(html, /assistant|openai|\bmcp\b|ai-mcp/i);
  assert.match(shell, /Refresh paid membership verification/);
  assert.match(purchase, /PAID MEMBERSHIP REQUIRED/);
});
test('removed recovery configuration and stale route cannot render an editor or payment records', () => {
  assert.equal(configKindsByRoute['subscriptions/recovery'], undefined);
  assert.equal(screenTypes['subscriptions/recovery'], undefined);
  assert.ok(!Object.values(configKindsByRoute).flat().some(kind => String(kind) === 'recovery'));
  const html = renderToStaticMarkup(<DashboardPage route={{ path: 'subscriptions/recovery', title: 'Retired destination', group: 'Subscriptions', description: '' }} bootstrap={bootstrap} access={access} stores={[bootstrap.store]} csrf="test" api={api} onChanged={noop} onCreated={noop} onStore={() => {}} refreshAccess={noop} />);
  assert.match(html, /This destination is not implemented/);
  assert.doesNotMatch(html, /Failed-renewal evidence|Recovery history|resource-form|Save draft/);
});
test('Help excludes customer dunning while retaining cancellation, refunds and Shopify signup guidance', () => {
  const html = renderToStaticMarkup(<HelpPage />);
  assert.match(html, /Customer failed-renewal payment recovery and dunning are not offered on either plan/);
  assert.match(html, /cancel future renewals/); assert.match(html, /Refund requests are contact-only/); assert.match(html, /refunds remain owner-issued/);
  assert.match(html, /Mulch SaaS membership billing through Whop remains available separately/);
  assert.match(html, /Verify your email before signing in/); assert.match(html, /store-created Shopify app/); assert.match(html, /read_products, read_orders, write_orders, read_all_orders/); assert.match(html, /Never send a secret in chat/);
  const premiumGuide = guides.find(guide => guide.title === 'Standard versus Premium');
  assert.ok(premiumGuide); assert.doesNotMatch(premiumGuide.text, /recovery|dunning/i);
  const draftsGuide = guides.find(guide => guide.title === 'Configuration and activation');
  assert.ok(draftsGuide); assert.doesNotMatch(draftsGuide.text, /recovery|dunning/i);
});
test('merchant Mulch membership billing repair remains available with verified access and no duplicate purchase', () => {
  const html = renderToStaticMarkup(<MerchantBillingRecovery />);
  assert.match(html, /Update billing for your existing Mulch subscription/); assert.match(html, /Update payment method in Whop/);
  assert.match(html, /paid dashboard access stays locked/); assert.match(html, /store data and membership binding are retained/);
  assert.match(html, /payment must succeed and be verified/); assert.match(html, /Do not purchase a duplicate subscription/);
  assert.match(html, /cancel the existing membership in Whop/); assert.match(html, /does not offer a self-service refund/);
});
test('all five auth screens render without automatic token consumption', () => {
  const original = globalThis.window;
  Object.assign(globalThis, { window: { location: { search: '?token=internal-test-only' } } });
  try { for (const path of authPaths) { const html = renderToStaticMarkup(<AuthPage path={path} api={api} configured={true} onLogin={noop} />); assert.match(html, /Your money/); assert.ok(html.includes('<form')); if (path === '/verify-email' || path === '/reset-password') assert.match(html, /internal-test-only/); } }
  finally { Object.assign(globalThis, { window: original }); }
});

test('supported order shape displays captured gross, refunds, paid date and ledger-only fulfillment evidence', async () => {
  const { OrderTable } = await import('../src/pages/Operations');
  const html = renderToStaticMarkup(<OrderTable items={[{ id: 'internal-test-order', orderReference: 'ORDER-123', status: 'succeeded',
    grossMinor: '10800', refundedMinor: '2000', paidAt: '2026-11-24T03:00:00.000Z', source: 'verified-fee-ledger', shopifyFulfillmentVerified: false }]} />);
  assert.match(html, /ORDER-123/); assert.match(html, /\$108\.00/); assert.match(html, /\$20\.00/);
  assert.match(html, /2026-11-24T03:00:00.000Z/); assert.match(html, /Verified fee ledger/); assert.match(html, /Shopify sync unverified/);
  assert.doesNotMatch(html, /Not reported|Shopify fulfillment verified/);
});
