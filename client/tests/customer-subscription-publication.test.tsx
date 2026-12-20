import * as React from 'react';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { renderToStaticMarkup } from 'react-dom/server';
import { ApiError } from '../src/lib/api';
import type { Requester } from '../src/lib/api';
import type { Access, Bootstrap, Resource } from '../src/types';
import { DashboardPage } from '../src/pages/Dashboard';
import {
  CustomerSubscriptionPublisher, CustomerSubscriptionPublisherPanel, customerSubscriptionPublicationIssue,
  isCurrentCustomerSubscriptionPublication, requestCustomerSubscriptionPublication,
} from '../src/pages/CustomerRuntimeOperations';
import type { CustomerSubscriptionPublicationResult, CustomerSubscriptionPublicationScope } from '../src/pages/CustomerRuntimeOperations';

// Synthetic owned-resource fixtures and injected APIs only: no browser, DB or provider access.
const offer: Resource = {
  id: 'fixture/offer', kind: 'subscription-rule', title: 'Owned fixture subscription', status: 'draft', version: 7,
  config: { priceMinor: '2500', discountPercent: 0, trialDays: 0 }, createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
};
const response: CustomerSubscriptionPublicationResult = { offerId: offer.id, version: offer.version, published: true, paymentsEnabled: false, nativeVerified: false };
const neverApi: Requester = async () => { throw new Error('SSR must not call an API or provider'); };
const scopeFor = (api: Requester): CustomerSubscriptionPublicationScope => ({
  storeId: 'fixture/store', csrf: 'FIXTURE_CSRF', api, generation: 1, offerId: offer.id, offerVersion: offer.version, offerStatus: offer.status,
});
const render = (overrides: Partial<React.ComponentProps<typeof CustomerSubscriptionPublisherPanel>> = {}) => renderToStaticMarkup(
  <CustomerSubscriptionPublisherPanel resources={[offer]} offerId={offer.id} {...overrides} />,
);
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}

test('SSR requires explicit confirmation, shows actual stored status and never claims collection or native activation', () => {
  const html = render();
  for (const text of ['Subscription offer publication', 'Current offer version: 7', 'Not published (draft)',
    'Saving an offer creates a draft', 'increment its version', 'does not activate money collection or verify native acceptance',
    'Existing enrolled subscriptions are unchanged', 'I explicitly authorize']) assert.ok(html.includes(text), text);
  assert.match(html, /type="checkbox"/);
  assert.doesNotMatch(html, /type="checkbox"[^>]*checked=""/);
  assert.match(html, /disabled=""[^>]*>Publish subscription offer/);
  assert.match(html, /disabled=""[^>]*>Unpublish subscription offer/);
  assert.doesNotMatch(render({ confirmed: true }), /disabled=""[^>]*>Publish subscription offer/);
  for (const overrides of [{ busy: true, confirmed: true }, { blocked: true, confirmed: true }, { sessionReady: false, confirmed: true }]) {
    assert.match(render(overrides), /disabled=""[^>]*>Publish subscription offer/);
  }
  assert.match(render({ busy: true }), /<select[^>]*disabled=""/);
  assert.match(render({ busy: true }), /type="checkbox"[^>]*disabled=""/);
  assert.match(render({ sessionReady: false }), /current session with CSRF is required/);
  const initial = renderToStaticMarkup(<CustomerSubscriptionPublisher storeId="fixture-store" csrf="FIXTURE_CSRF" api={neverApi} resources={[offer]} onChanged={async () => { throw new Error('SSR callback must not run'); }} />);
  assert.match(initial, /Owned fixture subscription/);
  assert.match(initial, /disabled=""[^>]*>Publish subscription offer/);
  assert.doesNotMatch(initial, /API reports version|Native verification: verified|money collection activated/);
});

test('only current subscription-rule resources are selectable; drafts, published and revoked states remain distinct', () => {
  const active = { ...offer, status: 'active' as const };
  const published = render({ resources: [active], confirmed: true });
  assert.match(published, /Published \(active\)/);
  assert.match(published, /disabled=""[^>]*>Publish subscription offer/);
  assert.doesNotMatch(published, /disabled=""[^>]*>Unpublish subscription offer/);
  assert.match(render({ resources: [{ ...offer, status: 'configured' }] }), /Not published \(configured\)/);
  const unrelated = { ...offer, id: 'fixture-upsell', kind: 'offer' as const, title: 'Unrelated upsell fixture' };
  assert.doesNotMatch(render({ resources: [offer, unrelated] }), /Unrelated upsell fixture/);
  assert.match(render({ resources: [] }), /No owned subscription rules are available/);
  assert.match(render({ offerId: 'not-owned' }), /disabled=""[^>]*>Publish subscription offer/);
});

test('actual API result, not the clicked action, describes publication; later edits discard old-version results', () => {
  const published = render({ confirmed: true, result: { ...response, paymentsEnabled: true } });
  assert.match(published, /API reports version 7 published/);
  assert.match(published, /API paymentsEnabled: true/);
  assert.match(published, /Native verification: not verified/);
  assert.match(published, /not proof of a charge or provider acceptance/);
  assert.match(published, /disabled=""[^>]*>Publish subscription offer/);
  assert.doesNotMatch(published, /disabled=""[^>]*>Unpublish subscription offer/);
  const revoked = render({ resources: [{ ...offer, status: 'active' }], result: { ...response, published: false }, confirmed: true });
  assert.match(revoked, /API reports version 7 unpublished/);
  assert.match(revoked, /Not published \(configured\)/);
  assert.match(revoked, /disabled=""[^>]*>Unpublish subscription offer/);
  const edited = render({ resources: [{ ...offer, version: 8 }], result: response });
  assert.match(edited, /Current offer version: 8/);
  assert.match(edited, /Not published \(draft\)/);
  assert.doesNotMatch(edited, /API reports version 7/);
  assert.doesNotMatch(render({ result: { ...response, offerId: 'unowned' } }), /API reports version/);
});

test('validated discounts and trials may publish, while invalid terms remain unchanged and revocable', async () => {
  assert.equal(customerSubscriptionPublicationIssue(offer), null);
  for (const config of [{ ...offer.config, discountPercent: 10 }, { ...offer.config, trialDays: 14 }, { ...offer.config, discountPercent: 12.34, trialDays: 90 }]) {
    const supported = { ...offer, config };
    assert.equal(customerSubscriptionPublicationIssue(supported), null);
    assert.doesNotMatch(render({ resources: [supported], confirmed: true }), /disabled=""[^>]*>Publish subscription offer/);
    assert.deepEqual(supported.config, config);
  }
  for (const config of [{ ...offer.config, discountPercent: 101 }, { ...offer.config, trialDays: 91 },
    { ...offer.config, priceMinor: '' }, { ...offer.config, priceMinor: '0' }, { ...offer.config, discountPercent: '0' }]) {
    const invalid = { ...offer, config };
    assert.match(customerSubscriptionPublicationIssue(invalid)!, /validated USD catalog prices/);
    assert.match(render({ resources: [invalid], confirmed: true }), /disabled=""[^>]*>Publish subscription offer/);
    const captured = scopeFor(neverApi);
    await assert.rejects(requestCustomerSubscriptionPublication({ scope: captured, current: () => captured, offer: invalid, confirmed: true, action: 'publish' }), /no terms are changed here/);
    assert.deepEqual(invalid.config, config);
  }
  assert.match(customerSubscriptionPublicationIssue({ ...offer, config: { ...offer.config, discountPercent: 100 } })!, /at least \$1\.00/);
  const invalidActive = { ...offer, status: 'active' as const, config: { ...offer.config, trialDays: 91 } };
  assert.doesNotMatch(render({ resources: [invalidActive], confirmed: true }), /disabled=""[^>]*>Unpublish subscription offer/);
});

test('injected API sends only protected store-scoped POST with exact version and explicit true confirmation', async () => {
  const calls: { path: string; options: unknown }[] = [];
  const api: Requester = async <T,>(path: string, options?: unknown) => {
    calls.push({ path, options });
    return { ...response, published: path.endsWith('/publish') } as T;
  };
  const scope = scopeFor(api);
  const before = structuredClone(offer);
  for (const action of ['publish', 'unpublish'] as const) {
    const value = await requestCustomerSubscriptionPublication({ scope, current: () => scope, offer, confirmed: true, action });
    assert.equal(value!.published, action === 'publish');
  }
  assert.deepEqual(calls, ['publish', 'unpublish'].map(action => ({
    path: `/api/stores/fixture%2Fstore/customer-subscriptions/offers/fixture%2Foffer/${action}`,
    options: { method: 'POST', csrf: 'FIXTURE_CSRF', body: { version: 7, confirmed: true } },
  })));
  assert.deepEqual(offer, before);
  for (const invalid of [{ ...scope, csrf: '' }, { ...scope, offerVersion: 6 }, { ...scope, offerId: 'other' }]) {
    await assert.rejects(requestCustomerSubscriptionPublication({ scope: invalid, current: () => invalid, offer, confirmed: true, action: 'publish' }), /Confirm the current owned/);
  }
  await assert.rejects(requestCustomerSubscriptionPublication({ scope, current: () => scope, offer, confirmed: false, action: 'publish' }), /Confirm the current owned/);
  assert.equal(calls.length, 2);
  const reportingUnpublished: Requester = async <T,>() => ({ ...response, published: false }) as T;
  const actual = scopeFor(reportingUnpublished);
  assert.equal((await requestCustomerSubscriptionPublication({ scope: actual, current: () => actual, offer, confirmed: true, action: 'publish' }))!.published, false);
});

test('store, CSRF, API, generation, selection and saved-resource changes suppress stale responses and preflight requests', async () => {
  const changes: Partial<CustomerSubscriptionPublicationScope>[] = [
    { storeId: 'another-store' }, { csrf: 'NEW_CSRF' }, { api: neverApi }, { generation: 2 },
    { offerId: 'another-offer' }, { offerVersion: 8 }, { offerStatus: 'configured' },
  ];
  for (const change of changes) {
    const pending = deferred<CustomerSubscriptionPublicationResult>();
    let calls = 0;
    const api: Requester = async <T,>() => { calls++; return await pending.promise as T; };
    const scope = scopeFor(api);
    let current = scope;
    assert.equal(isCurrentCustomerSubscriptionPublication(scope, current), true);
    const request = requestCustomerSubscriptionPublication({ scope, current: () => current, offer, confirmed: true, action: 'publish' });
    current = { ...scope, ...change };
    assert.equal(isCurrentCustomerSubscriptionPublication(scope, current), false);
    pending.resolve(response);
    assert.equal(await request, null, Object.keys(change)[0]);
    assert.equal(await requestCustomerSubscriptionPublication({ scope, current: () => current, offer, confirmed: true, action: 'publish' }), null);
    assert.equal(calls, 1);
  }
});

test('malformed or mismatched responses and API errors never synthesize publication success or retry', async () => {
  for (const value of [null, {}, { ...response, offerId: 'other' }, { ...response, version: 8 },
    { ...response, published: 'true' }, { ...response, paymentsEnabled: undefined }, { ...response, nativeVerified: true }]) {
    const api: Requester = async <T,>() => value as T;
    const scope = scopeFor(api);
    await assert.rejects(requestCustomerSubscriptionPublication({ scope, current: () => scope, offer, confirmed: true, action: 'publish' }), /API did not confirm publication/);
  }
  for (const error of [new ApiError(409, 'version_conflict', 'Changed elsewhere'), new ApiError(403, 'csrf_invalid', 'Invalid CSRF'), new Error('Lost response')]) {
    let calls = 0;
    const api: Requester = async () => { calls++; throw error; };
    const scope = scopeFor(api);
    await assert.rejects(requestCustomerSubscriptionPublication({ scope, current: () => scope, offer, confirmed: true, action: 'publish' }), value => value === error);
    assert.equal(calls, 1);
  }
});

test('Dashboard uses real owned subscription-rule bootstrap resources next to setup and runtime, with an independent Premium gate', () => {
  const bootstrap: Bootstrap = {
    user: { id: 'fixture-owner', email: 'fixture@example.test', name: 'Fixture owner' },
    store: { id: 'fixture-store', name: 'Fixture store', shopDomain: 'fixture.myshopify.com', country: 'US', plan: 'premium', planStatus: 'active',
      readiness: { shopify: 'unconnected', payments: 'unconnected', storeReview: 'pending', consent: false }, lifetimeGrossMinor: '0', earnedBasisPoints: 280 },
    resources: { 'subscription-rule': [offer], offer: [{ ...offer, id: 'wrong-resource', kind: 'offer', title: 'Wrong source fixture' }] },
    analytics: { revenueMinor: '0', orders: 0, averageOrderMinor: '0', sessions: 0, carts: 0, checkouts: 0, paid: 0, storeConversion: null, checkoutConversion: null, series: [] },
    fees: { lifetimeGrossMinor: '0', earnedBasisPoints: 280, expectedFeeMinor: '0', collectedFeeMinor: '0', refundedMinor: '0', unresolvedAttemptId: null, reviewRequired: false }, capabilities: {},
  };
  const access: Access = { hasAccess: true, entitlements: [], plans: [], verification: { configured: true, message: 'Fixture only' } };
  const noop = async () => {};
  const dashboard = (current: Bootstrap) => renderToStaticMarkup(<DashboardPage route={{ path: 'subscriptions/setup', title: 'Subscriptions', group: 'Subscriptions', description: '' }} bootstrap={current} access={access} stores={[current.store]} csrf="FIXTURE_CSRF" api={neverApi} onChanged={noop} onCreated={noop} onStore={() => {}} refreshAccess={noop} />);
  const html = dashboard(bootstrap);
  for (const text of ['Subscriber setup', 'Subscription offer publication', 'Customer subscription runtime', offer.title]) assert.ok(html.includes(text), text);
  assert.doesNotMatch(html, /Wrong source fixture/);
  const standard = dashboard({ ...bootstrap, store: { ...bootstrap.store, plan: 'standard' } });
  assert.match(standard, /PREMIUM FEATURE/);
  assert.doesNotMatch(standard, /Subscription offer publication|Owned fixture subscription/);
});

test('component wiring guards stale errors, immediate binding changes, unmounts and duplicate pending operations', async () => {
  const source = await readFile(new URL('../src/pages/CustomerRuntimeOperations.tsx', import.meta.url), 'utf8');
  const publisher = source.slice(source.indexOf('export function CustomerSubscriptionPublisher({'), source.indexOf('type RuntimeStatus'));
  assert.match(publisher, /binding\.current = \{ storeId, csrf, api/);
  assert.match(publisher, /current\(view\.scope\) \? view : emptyPublicationView/);
  assert.match(publisher, /pending\.current && current\(pending\.current\)/);
  assert.match(publisher, /if \(!response \|\| !current\(scope\)\) return/);
  assert.match(publisher, /if \(current\(scope\)\) setView/);
  assert.match(publisher, /return \(\) => \{ generation\.current\+\+; \}/);
  assert.match(publisher, /offer\?\.id, offer\?\.version, offer\?\.status/);
  assert.doesNotMatch(publisher, /fetch\(|window\.|localStorage|sessionStorage|setTimeout|\.confirm\(/);
});
