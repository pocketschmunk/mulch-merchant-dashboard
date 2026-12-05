import * as React from 'react';
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { currentMerchantBilling, loadMerchantBilling } from '../src/lib/merchant-billing';
import { MerchantBillingSummary } from '../src/pages/MerchantBilling';
import type { MerchantBillingSnapshot, Store } from '../src/types';
import type { Requester } from '../src/lib/api';

const now = Date.parse('2030-01-01T00:00:00.000Z');
const base: Store = { id: 'owner-store', name: 'Owner store', shopDomain: 'owner.myshopify.com', country: 'US', plan: 'premium', planStatus: 'active', accessSource: 'owner-admin', readiness: { shopify: 'unconnected', payments: 'unconnected', storeReview: 'pending', consent: false }, lifetimeGrossMinor: '0', earnedBasisPoints: 280 };
const admin: MerchantBillingSnapshot = { storeId: base.id, plan: 'premium', planStatus: 'active', accessSource: 'owner-admin', paidAccessUntil: null, verificationExpiresAt: null };
const paidStore: Store = { ...base, id: 'paid-store', plan: 'standard', accessSource: 'paid-membership' };
const paid: MerchantBillingSnapshot = { storeId: paidStore.id, plan: 'standard', planStatus: 'active', accessSource: 'paid-membership', paidAccessUntil: '2030-02-01T00:00:00.000Z', verificationExpiresAt: '2030-01-02T00:00:00.000Z' };

test('valid owner-admin DTO is exact-store Premium active access with null payment deadlines', async () => {
  assert.equal(currentMerchantBilling(admin, base, now), true);
  const calls: string[] = [];
  const api: Requester = async <T,>(path: string) => { calls.push(path); return admin as T; };
  assert.deepEqual(await loadMerchantBilling(api, base, () => true, () => now), admin);
  assert.deepEqual(calls, ['/api/stores/owner-store/billing']);
});

test('owner-admin validation rejects foreign store, paid source, and fabricated deadlines', () => {
  for (const value of [
    { ...admin, storeId: 'foreign-store' },
    { ...admin, accessSource: 'paid-membership' as const },
    { ...admin, paidAccessUntil: '2030-02-01T00:00:00.000Z' },
    { ...admin, verificationExpiresAt: '2030-02-01T00:00:00.000Z' },
    { ...admin, plan: 'standard' as const },
  ]) assert.equal(currentMerchantBilling(value, base, now), false);
  assert.equal(currentMerchantBilling({ ...admin, accessSource: 'owner-admin', paidAccessUntil: null, verificationExpiresAt: null }, { ...base, accessSource: undefined }, now), false);
});

test('ordinary paid membership retains timestamp validation and rejects admin source', () => {
  assert.equal(currentMerchantBilling(paid, paidStore, now), true);
  assert.equal(currentMerchantBilling({ ...paid, paidAccessUntil: null }, paidStore, now), false);
  assert.equal(currentMerchantBilling({ ...paid, accessSource: 'owner-admin', paidAccessUntil: null, verificationExpiresAt: null }, paidStore, now), false);
});

test('admin billing rendering names the exemption and does not fabricate paid wording', () => {
  const html = renderToStaticMarkup(<MerchantBillingSummary store={base} snapshot={admin} />);
  for (const text of ['Administrator access', 'Subscription requirement', 'Exempt', 'no paid period or expiry', 'Subscription payment is exempt', 'original Whop subscription is independent', 'not automatically canceled', 'No repayment is required']) assert.match(html, new RegExp(text));
  assert.doesNotMatch(html, /Paid access through|Verification lease through|Active paid access verified|\$250|renewal charge/);
});
