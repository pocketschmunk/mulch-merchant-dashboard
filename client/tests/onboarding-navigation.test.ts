import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { authenticatedLandingPath, isDashboardEntryPath, SHOPIFY_SETUP_PATH } from '../src/lib/onboarding-navigation';
import type { Access, Session, Store } from '../src/types';

const session: Session = { authenticated: true, user: { id: 'fixture-owner', email: 'fixture@example.test', name: 'Fixture' }, csrfToken: 'fixture-csrf', authMode: 'email' };
const store: Store = { id: 'fixture-store', name: 'Fixture', shopDomain: 'fixture.myshopify.com', country: 'US', plan: 'standard', planStatus: 'active', readiness: { shopify: 'unconnected', payments: 'unconnected', storeReview: 'pending', consent: false }, lifetimeGrossMinor: '0', earnedBasisPoints: 280 };
const access: Access = { hasAccess: true, entitlements: [{ id: 'fixture-membership', status: 'active', plan: 'standard', storeId: store.id }], plans: [], verification: { configured: true, message: 'Synthetic paid-access fixture' } };

for (const plan of ['standard', 'premium'] as const) test(`new ${plan} store enters Shopify setup after verified dashboard access`, () => {
  const owned = { ...store, plan };
  const current = { ...access, entitlements: [{ ...access.entitlements[0], plan }] };
  assert.equal(authenticatedLandingPath(session, current, [owned]), SHOPIFY_SETUP_PATH);
  assert.equal(authenticatedLandingPath(session, current, [{ ...owned, readiness: { ...owned.readiness, shopify: 'configured' } }]), SHOPIFY_SETUP_PATH);
});

test('a returning Shopify-connected store keeps its Home destination', () => {
  assert.equal(authenticatedLandingPath(session, access, [{ ...store, readiness: { ...store.readiness, shopify: 'verified' } }]), '/dashboard');
});

test('routing never grants dashboard access to anonymous or unverified/unpaid sessions', () => {
  assert.equal(authenticatedLandingPath(null, access, [store]), '/login');
  assert.equal(authenticatedLandingPath({ ...session, csrfToken: undefined }, access, [store]), '/login');
  for (const current of [null, { ...access, hasAccess: false }, { ...access, verification: { configured: false, message: '' } }, { ...access, entitlements: [] }]) {
    assert.equal(authenticatedLandingPath(session, current, [store]), '/purchase');
  }
});

test('only the exact selected currently authorized store determines the entry screen', () => {
  const connected = { ...store, id: 'connected-store', readiness: { ...store.readiness, shopify: 'verified' } };
  const current = { ...access, entitlements: [...access.entitlements, { ...access.entitlements[0], id: 'second-membership', storeId: connected.id }] };
  assert.equal(authenticatedLandingPath(session, current, [connected, store], store.id), SHOPIFY_SETUP_PATH);
  assert.equal(authenticatedLandingPath(session, current, [store, connected], connected.id), '/dashboard');
  assert.equal(authenticatedLandingPath(session, access, [connected, store]), SHOPIFY_SETUP_PATH);
  assert.equal(authenticatedLandingPath(session, access, [{ ...store, plan: 'premium', readiness: { ...store.readiness, shopify: 'verified' } }]), SHOPIFY_SETUP_PATH);
  assert.equal(authenticatedLandingPath(session, current, [connected], 'missing-store'), SHOPIFY_SETUP_PATH);
});

test('a paid account without a bound store starts Shopify setup but retains the store-creation gate', () => {
  const current = { ...access, entitlements: [{ ...access.entitlements[0], storeId: null }] };
  assert.equal(authenticatedLandingPath(session, current, []), SHOPIFY_SETUP_PATH);
});

test('only initial entry routes redirect; deliberate Home navigation and deep links remain available', () => {
  for (const path of ['/', '/purchase', '/login', '/signup']) assert.equal(isDashboardEntryPath(path), true);
  for (const path of ['/dashboard', '/dashboard/']) {
    assert.equal(isDashboardEntryPath(path), false);
    assert.equal(isDashboardEntryPath(path, true), true);
  }
  for (const path of ['/dashboard/settings/payments', '/dashboard/settings/shopify', '/dashboard/analytics/orders', '/verify-email', '/reset-password', '/dashboard?success=true', 'https://foreign.example/']) {
    assert.equal(isDashboardEntryPath(path), false);
    assert.equal(isDashboardEntryPath(path, true), false);
  }
});

test('login, restored session and store creation use the same rule without changing plan-checkout handling', async () => {
  const source = await readFile(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.match(source, /navigate\(authenticatedLandingPath\(next, result.access, result.stores\), true\)/);
  assert.match(source, /paidGate\(nextSession, result.access\) === 'dashboard' && isDashboardEntryPath\(window.location.pathname, true\)/);
  assert.match(source, /navigate\(authenticatedLandingPath\(session, result.access, result.stores, store.id\), true\)/);
  assert.match(source, /gate === 'dashboard' && isDashboardEntryPath\(path\)/);
  assert.match(source, /if \(!stores.length\)[\s\S]*Begin Shopify setup\.[\s\S]*<StoreCreator access=\{access\}/);
  assert.match(source, /nextGate === 'purchase' && checkoutPlan[\s\S]*window.location.assign\(checkoutRedirectUrl/);
  assert.match(source, /currentCheckoutPlan\(\)/);
  assert.doesNotMatch(source, /localStorage[^\n]*(?:shopify|onboarding|hasAccess)/i);
});
