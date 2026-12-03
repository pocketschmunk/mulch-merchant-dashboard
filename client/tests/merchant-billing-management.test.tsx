import * as React from 'react';
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { currentMerchantBilling, loadMerchantBilling } from '../src/lib/merchant-billing';
import { MerchantBillingSummary } from '../src/pages/MerchantBilling';
import { MerchantBillingRecovery } from '../src/components/MerchantBillingRecovery';
import { DashboardPage } from '../src/pages/Dashboard';
import { routes } from '../src/lib/routes';
import type { Access, Bootstrap, MerchantBillingSnapshot, Store } from '../src/types';
import type { Requester } from '../src/lib/api';

const now = Date.parse('2030-01-01T00:00:00.000Z');
const store: Store = { id: 'owned-store', name: 'Owned test store', shopDomain: 'fixture.myshopify.com', country: 'US', plan: 'standard', planStatus: 'active', readiness: { shopify: 'unconnected', payments: 'unconnected', storeReview: 'pending', consent: false }, lifetimeGrossMinor: '0', earnedBasisPoints: 280 };
const snapshot: MerchantBillingSnapshot = { storeId: store.id, plan: store.plan, planStatus: 'active', paidAccessUntil: '2030-02-01T00:00:00.000Z', verificationExpiresAt: '2030-01-01T00:01:00.000Z' };
const noop = async () => {};

test('billing read uses only the selected paid-store GET and keeps no provider or invoice payload', async () => {
  const calls: unknown[] = [];
  const api: Requester = async <T,>(path: string, options?: unknown) => {
    calls.push([path, options]); return { ...snapshot, invoiceAmount: 14999, providerSecret: 'test-only-unrendered', plans: [], features: {} } as T;
  };
  assert.deepEqual(await loadMerchantBilling(api, store, () => true, () => now), snapshot);
  assert.deepEqual(calls, [['/api/stores/owned-store/billing', undefined]]);
});

test('billing evidence must match the exact store and current plan with future paid and verification boundaries', () => {
  assert.equal(currentMerchantBilling(snapshot, store, now), true);
  for (const change of [{ storeId: 'foreign-store' }, { plan: 'premium' }, { planStatus: 'past_due' }, { paidAccessUntil: '2029-12-31T00:00:00.000Z' }, { verificationExpiresAt: '2030-01-01T00:00:00.000Z' }, { paidAccessUntil: null }, { verificationExpiresAt: 'not-a-date' }]) {
    assert.equal(currentMerchantBilling({ ...snapshot, ...change }, store, now), false);
  }
  for (const value of [null, {}, undefined, 'active']) assert.equal(currentMerchantBilling(value, store, now), false);
});

test('mismatched or expired billing results fail closed rather than showing an active membership', async () => {
  for (const result of [{ ...snapshot, storeId: 'foreign' }, { ...snapshot, plan: 'premium' }, { ...snapshot, verificationExpiresAt: '2029-01-01T00:00:00.000Z' }]) {
    const api: Requester = async <T,>() => result as T;
    await assert.rejects(loadMerchantBilling(api, store, () => true, () => now), /could not be verified/);
  }
});

test('a store switch before a request prevents the billing call', async () => {
  const api: Requester = async () => { throw new Error('No stale request allowed'); };
  assert.equal(await loadMerchantBilling(api, store, () => false), null);
});

test('a delayed response after a store switch cannot become current billing evidence', async () => {
  let resolve!: (value: unknown) => void; let current = true;
  const response = new Promise<unknown>(done => { resolve = done; });
  const api: Requester = async <T,>() => await response as T;
  const pending = loadMerchantBilling(api, store, () => current, () => now);
  current = false; resolve(snapshot); assert.equal(await pending, null);
});

test('expiry is evaluated after the request, not at its earlier start time', async () => {
  let clock = now;
  const api: Requester = async <T,>() => { clock = now + 61_000; return snapshot as T; };
  await assert.rejects(loadMerchantBilling(api, store, () => true, () => clock), /could not be verified/);
});

test('provider or API read failure cannot return partial billing proof', async () => {
  const api: Requester = async () => { throw new Error('Test unavailable'); };
  await assert.rejects(loadMerchantBilling(api, store, () => true, () => now), /Test unavailable/);
});

test('owned summary shows actual access dates, not an invoice or predicted renewal charge', () => {
  const html = renderToStaticMarkup(<MerchantBillingSummary store={store} snapshot={snapshot} />);
  assert.match(html, /Owned test store/); assert.match(html, /Active paid access verified/);
  assert.match(html, /Paid access through · UTC/); assert.match(html, /2030-02-01T00:00:00.000Z/);
  assert.match(html, /not a new invoice, next charge date or guarantee/);
  assert.doesNotMatch(html, /\$150|\$149\.99|Invoice amount|Next renewal:/);
});

test('foreign, missing and read-error summaries never display another store or active paid details', () => {
  const wrong = renderToStaticMarkup(<MerchantBillingSummary store={{ ...store, id: 'different-store' }} snapshot={snapshot} />);
  assert.doesNotMatch(wrong, /Owned test store|2030-02-01|Active paid access verified/);
  const failed = renderToStaticMarkup(<MerchantBillingSummary store={store} snapshot={snapshot} error="Verification unavailable" />);
  assert.match(failed, /Verification unavailable/); assert.doesNotMatch(failed, /2030-02-01|Active paid access verified/);
  const missing = renderToStaticMarkup(<MerchantBillingSummary store={store} snapshot={null} />);
  assert.doesNotMatch(missing, /2030-02-01|Active paid access verified/);
});

test('paid management mode offers an explicit Whop existing-membership link, not a refund or charge action', () => {
  const html = renderToStaticMarkup(<MerchantBillingRecovery mode="manage" />);
  assert.match(html, /Manage your existing Mulch subscription/); assert.match(html, /Manage billing or cancel in Whop/);
  assert.match(html, /https:\/\/whop\.com\/@me\/settings\/memberships/);
  assert.match(html, /target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer"/);
  assert.match(html, /effective cancellation date/); assert.match(html, /does not offer a self-service refund/);
  assert.doesNotMatch(html, /<form|<input|\/refund|\/charge|onclick=/i);
});

for (const plan of ['standard', 'premium'] as const) test(`paid ${plan} billing route exposes management and labels prices as published, not verified invoices`, () => {
  const currentStore = { ...store, plan };
  const bootstrap: Bootstrap = { user: { id: 'test-owner', name: 'Test', email: 'fixture@example.test' }, store: currentStore, resources: {}, analytics: { revenueMinor: '0', orders: 0, averageOrderMinor: '0', sessions: 0, carts: 0, checkouts: 0, paid: 0, storeConversion: null, checkoutConversion: null, series: [] }, fees: { lifetimeGrossMinor: '0', earnedBasisPoints: 280, expectedFeeMinor: '0', collectedFeeMinor: '0', refundedMinor: '0', unresolvedAttemptId: null, reviewRequired: false }, capabilities: {} };
  const access: Access = { hasAccess: true, entitlements: [{ id: 'test-binding', plan, status: 'active', storeId: store.id }], plans: [], verification: { configured: true, message: 'Test only' } };
  const api: Requester = async () => { throw new Error('SSR cannot call APIs'); };
  const html = renderToStaticMarkup(<DashboardPage route={routes.find(item => item.path === 'settings/billing')!} bootstrap={bootstrap} access={access} stores={[currentStore]} csrf="test-csrf" api={api} onChanged={noop} onCreated={noop} onStore={() => {}} refreshAccess={noop} />);
  assert.match(html, /Manage billing or cancel in Whop/); assert.match(html, /Published Mulch plan prices/);
  assert.match(html, /not provider-verified invoice or renewal amounts/);
  assert.match(html, /\$150/); assert.match(html, /\$250/); assert.match(html, /Refresh payment verification/);
  assert.doesNotMatch(html, /Provider-verified plans|PREMIUM FEATURE/);
});

test('both billing deadlines are exclusive: one millisecond before is current and equality or later is closed', () => {
  const deadline = Date.parse('2030-01-01T00:01:00.000Z');
  for (const boundary of ['paidAccessUntil', 'verificationExpiresAt'] as const) {
    const value = { ...snapshot, paidAccessUntil: '2030-02-01T00:00:00.000Z', verificationExpiresAt: '2030-02-01T00:00:00.000Z', [boundary]: '2030-01-01T00:01:00.000Z' };
    assert.equal(currentMerchantBilling(value, store, deadline - 1), true);
    assert.equal(currentMerchantBilling(value, store, deadline), false);
    assert.equal(currentMerchantBilling(value, store, deadline + 1), false);
  }
});

test('an inactive store cannot request billing or acquire access from an otherwise current summary', async () => {
  const inactive = { ...store, planStatus: 'past_due' } as unknown as Store;
  const api: Requester = async () => assert.fail('Inactive stores must not read billing');
  assert.equal(currentMerchantBilling(snapshot, inactive, now), false);
  assert.equal(await loadMerchantBilling(api, inactive, () => true, () => now), null);
});
