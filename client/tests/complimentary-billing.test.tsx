import * as React from 'react';
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { currentMerchantBilling } from '../src/lib/merchant-billing';
import { MerchantBillingPage, MerchantBillingSummary } from '../src/pages/MerchantBilling';
import { paidGate } from '../src/lib/routes';
import { validStoreAccess } from '../src/lib/access';
import { authenticatedLandingPath } from '../src/lib/onboarding-navigation';
import type { Store, Access, Session, MerchantBillingSnapshot } from '../src/types';
Object.assign(globalThis, { React });
const store: Store = { id: 'a5358ed0-9199-4ba5-86f4-924fdc2eaefa', name: 'Complimentary fixture',
  shopDomain: 'complimentary-fixture.myshopify.com', country: 'US', plan: 'premium', planStatus: 'active', accessSource: 'complimentary',
  readiness: { shopify: 'unconnected', payments: 'unconnected', storeReview: 'pending', consent: false }, lifetimeGrossMinor: '0', earnedBasisPoints: 280 };
const snapshot: MerchantBillingSnapshot = { storeId: store.id, plan: 'premium', planStatus: 'active', accessSource: 'complimentary', paidAccessUntil: null, verificationExpiresAt: null };
const access: Access = { hasAccess: true, accessSource: 'complimentary', entitlements: [{ id: store.id, plan: 'premium', status: 'active', storeId: store.id, source: 'complimentary' }], plans: [], verification: { configured: true, message: 'Complimentary fixture' } };
const session: Session = { authenticated: true, user: { id: store.id, email: 'fixture@example.test', name: 'Fixture' }, csrfToken: 'fixture-csrf' };

test('complimentary DTO requires the same owned Premium source and null paid dates', () => {
  assert.equal(currentMerchantBilling(snapshot, store), true);
  for (const changed of [{ accessSource: 'owner-admin' }, { accessSource: 'paid-membership' }, { plan: 'standard' }, { storeId: 'foreign' }, { paidAccessUntil: '2099-01-01T00:00:00Z' }]) {
    assert.equal(currentMerchantBilling({ ...snapshot, ...changed }, store), false);
  }
  assert.equal(currentMerchantBilling(snapshot, { ...store, accessSource: 'paid-membership' }), false);
});
test('complimentary summary states waiver, normal fees and no paid/admin claim', () => {
  const html = renderToStaticMarkup(<MerchantBillingSummary store={store} snapshot={snapshot} />);
  assert.match(html, /Complimentary Premium access/); assert.match(html, /Waived · no expiry/);
  assert.match(html, /Normal transaction fees apply/); assert.match(html, /not a paid Whop subscription or administrator access/);
  assert.doesNotMatch(html, /Active paid access verified|Paid access through|Administrator billing status/);
});
test('complimentary billing page omits purchase and payment-recovery prompts', () => {
  const api = async <T,>() => snapshot as T;
  const html = renderToStaticMarkup(<MerchantBillingPage store={store} api={api} refreshAccess={async () => {}} />);
  assert.match(html, /Complimentary billing status/); assert.match(html, /one store with no end date/);
  assert.doesNotMatch(html, /Published Mulch plan prices|Refresh paid access|Update billing for your existing|pay\.mulchcheckout/);
});
test('verified complimentary binding opens normal Premium setup without bypassing authentication or another store', () => {
  assert.equal(paidGate(session, access), 'dashboard'); assert.equal(validStoreAccess(store, access), true);
  assert.equal(authenticatedLandingPath(session, access, [store]), '/dashboard/settings/shopify');
  assert.equal(validStoreAccess({ ...store, id: 'foreign' }, access), false);
  assert.equal(paidGate({ authenticated: false }, access), 'login');
});
