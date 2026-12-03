import * as React from 'react';
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { merchantBillingDestination, shouldRecheckMerchantAccess } from '../src/lib/merchant-billing';
import { PurchasePage } from '../src/pages/Purchase';
import { paidGate } from '../src/lib/routes';
import { paidBindingKey, reconcilePaidStores } from '../src/lib/access';
import type { Access, Session, Store } from '../src/types';
import type { Requester } from '../src/lib/api';

const session: Session = { authenticated: true, user: { id: 'test-merchant', email: 'fixture@example.test', name: 'Test fixture' }, csrfToken: 'test-csrf' };
const store: Store = { id: 'existing-store', name: 'Retained test store', shopDomain: 'fixture.myshopify.com', country: 'US', plan: 'standard', planStatus: 'active', readiness: { shopify: 'unconnected', payments: 'unconnected', storeReview: 'pending', consent: false }, lifetimeGrossMinor: '0', earnedBasisPoints: 280 };
const paid: Access = { hasAccess: true, entitlements: [{ id: 'original-membership-binding', status: 'active', plan: 'standard', storeId: store.id }], plans: [], verification: { configured: true, message: 'Test-only current-period paid proof' } };
const denied: Access = { ...paid, hasAccess: false, entitlements: [], verification: { configured: true, message: 'Current-period payment required' } };
const noop = async () => {};

test('official production merchant billing link is an exact HTTPS destination without credentials or member identifiers', () => {
  assert.deepEqual(merchantBillingDestination('production'), { environment: 'production', url: 'https://whop.com/@me/settings/memberships' });
  const url = new URL(merchantBillingDestination('production').url);
  assert.equal(url.protocol, 'https:'); assert.equal(url.username + url.password + url.search + url.hash + url.port, '');
  assert.equal(url.hostname, 'whop.com');
});

test('unknown environment cannot select a production fallback or arbitrary recovery URL', () => {
  for (const value of [undefined, null, '', 'sandbox', 'Sandbox', 'https://evil.test', 'production?next=evil']) {
    assert.throws(() => merchantBillingDestination(value as 'production'), /Unknown merchant billing environment/);
  }
});

test('authenticated locked and paid merchants recheck access; anonymous, login and hidden screens do not', () => {
  assert.equal(shouldRecheckMerchantAccess(true, 'purchase'), true);
  assert.equal(shouldRecheckMerchantAccess(true, 'dashboard'), true);
  assert.equal(shouldRecheckMerchantAccess(true, 'login'), false);
  for (const gate of ['login', 'purchase', 'dashboard'] as const) {
    assert.equal(shouldRecheckMerchantAccess(false, gate), false);
    assert.equal(shouldRecheckMerchantAccess(undefined, gate), false);
    assert.equal(shouldRecheckMerchantAccess(true, gate, false), false);
  }
});

test('unpaid screen offers explicit existing-membership billing repair without exposing private navigation or card fields', () => {
  const html = renderToStaticMarkup(<PurchasePage session={session} access={denied} error="" busy={false} refresh={noop} logout={noop} />);
  assert.match(html, /Update billing for your existing Mulch subscription/);
  assert.match(html, /https:\/\/whop\.com\/@me\/settings\/memberships/);
  assert.match(html, /target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer"/);
  assert.match(html, /Updating a card alone does not unlock access/);
  assert.match(html, /payment must succeed and be verified/);
  assert.match(html, /Do not purchase a duplicate subscription/);
  assert.match(html, /every 60 seconds and when you return/);
  assert.match(html, /cancel the existing membership/);
  assert.match(html, /does not offer a self-service refund/);
  assert.match(html, /\$150/); assert.match(html, /\$250/);
  assert.match(html, /https:\/\/pay\.mulchcheckout\.com\/\?plan=standard/);
  assert.match(html, /https:\/\/pay\.mulchcheckout\.com\/\?plan=premium/);
  assert.doesNotMatch(html, /nav-rail|href="\/dashboard|<form|<input|type="password"|\/refund/);
});

test('card update or billing success return without server proof cannot request private stores or restore access', async () => {
  const api: Requester = async () => { throw new Error('Unpaid flow must not call private API'); };
  assert.equal(paidGate(session, denied), 'purchase');
  assert.deepEqual(await reconcilePaidStores(api, denied, store.id), { stores: [], storeId: '' });
  assert.equal(paidGate(session, { ...denied, hasAccess: true }), 'purchase');
});

test('verified payment recovery reloads the same existing authorized store without creating another subscription or store', async () => {
  const calls: string[] = [];
  const api: Requester = async <T,>(path: string, options?: unknown) => {
    calls.push(path); assert.equal(options, undefined);
    assert.equal(path, '/api/stores'); return { stores: [store] } as T;
  };
  assert.notEqual(paidBindingKey(denied), paidBindingKey(paid));
  const result = await reconcilePaidStores(api, paid, '');
  assert.deepEqual(result, { stores: [store], storeId: store.id });
  assert.deepEqual(calls, ['/api/stores']); assert.equal(paidGate(session, paid), 'dashboard');
  assert.equal(paid.entitlements[0].id, 'original-membership-binding');
});

test('failure of one membership does not revoke an unrelated paid store or choose the unpaid store', async () => {
  const otherStore = { ...store, id: 'other-paid-store' };
  const otherPaid = { ...paid, entitlements: [{ ...paid.entitlements[0], id: 'other-membership-binding', storeId: otherStore.id }] };
  const api: Requester = async <T,>() => ({ stores: [store, otherStore] }) as T;
  assert.equal(paidGate(session, otherPaid), 'dashboard');
  assert.deepEqual(await reconcilePaidStores(api, otherPaid, store.id), { stores: [otherStore], storeId: otherStore.id });
});

test('production app wires visible 60-second and return refresh for locked and paid screens without URL-return grants', async () => {
  const { readFile } = await import('node:fs/promises');
  const app = await readFile(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.match(app, /shouldRecheckMerchantAccess\(session\.authenticated, gate\)/);
  assert.match(app, /shouldRecheckMerchantAccess\(session\.authenticated, gate, document\.visibilityState === 'visible'\)/);
  assert.match(app, /setInterval\(\(\) => void poll\(\), 60_000\)/);
  assert.match(app, /addEventListener\('visibilitychange', visibility\)/);
  assert.match(app, /api<Access>\('\/api\/access'\)/);
  assert.doesNotMatch(app, /SandboxCartCustomer|sandboxBilling|location\.search|URLSearchParams/);
});

test('production merchant billing UI has no sandbox helper imports or sandbox components', async () => {
  const { readFile } = await import('node:fs/promises');
  for (const name of ['src/components/MerchantBillingRecovery.tsx', 'src/pages/MerchantBilling.tsx', 'src/pages/Dashboard.tsx', 'src/pages/Purchase.tsx', 'src/lib/merchant-billing.ts']) {
    const source = await readFile(new URL(`../${name}`, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /sandbox\.whop\.com|sandboxBilling|billing-links|SandboxCart|SandboxSales|SandboxChild|SandboxFees/);
  }
});

test('visible window focus and page return reuse entitlement polling and remove their listeners on cleanup', async () => {
  const { readFile } = await import('node:fs/promises');
  const app = await readFile(new URL('../src/App.tsx', import.meta.url), 'utf8');
  for (const event of ['focus', 'pageshow']) {
    assert.ok(app.includes(`window.addEventListener('${event}', visibility)`));
    assert.ok(app.includes(`window.removeEventListener('${event}', visibility)`));
  }
});
