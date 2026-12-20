import * as React from 'react';
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseCheckoutDomainsStatus } from '../src/lib/checkout-domains';
import { CheckoutDomainsPanel } from '../src/pages/CheckoutDomains';
const storeId = '123e4567-e89b-42d3-a456-426614174000';
const domainId = '123e4567-e89b-42d3-a456-426614174001';
const host = 'checkout.capacity-merchant.com';
const base = { storeId, sourceImplemented: true, nativeVerified: false, configured: true, schemaReady: true,
  provisioningSchemaReady: true, available: false, registrationApproved: false, domain: null };
const domain = { id: domainId, hostname: host, state: 'pending', verified: false, available: false, issue: null,
  lastCheckedAt: null, verificationExpiresAt: null, ssl: { healthy: false, validFrom: null, expiresAt: null }, checkoutUrl: null,
  instructions: { ownership: { type: 'TXT', name: `_mulch-checkout.${host}`, value: `mulch-checkout-v1=${domainId}:${'A'.repeat(43)}` },
    routing: { type: 'CNAME', name: host, value: 'mulch-merchant-dashboard.onrender.com' }, removeAAAA: true, proxyMode: 'DNS only' } };
function capacity(used: number) {
  const remaining = Math.max(0, 2 - used), minor = Math.max(0, used - 2) * 25;
  return { state: remaining === 0 ? 'full' : remaining === 1 ? 'warning' : 'ok', scope: 'workspace', used, includedLimit: 2,
    remaining, conservative: true, extraDomainMonthlyUsd: '0.25', estimatedMonthlyOverageUsd: `${Math.floor(minor / 100)}.${String(minor % 100).padStart(2, '0')}`,
    checkedAt: new Date().toISOString(), inventoryComplete: true, automaticUpgrade: false };
}
const failed = { ...capacity(0), state: 'unavailable', used: null, remaining: null, estimatedMonthlyOverageUsd: null, checkedAt: null, inventoryComplete: false };

test('native domain counts use conservative allowance, warning and exact decimal estimates with no automatic upgrade', () => {
  for (const used of [0, 1, 2, 3, 7, 100, 2000]) {
    const c = capacity(used), status = parseCheckoutDomainsStatus({ ...base, capacity: c }, storeId);
    assert.deepEqual(status.capacity, c);
    const html = renderToStaticMarkup(<CheckoutDomainsPanel status={status} />);
    assert.match(html, /Workspace domain capacity/);
    assert.match(html, new RegExp(`Remaining: ${c.remaining}`));
    assert.ok(html.includes(`$${c.estimatedMonthlyOverageUsd}/month`));
    assert.match(html, /not an invoice/); assert.match(html, /There is no automatic upgrade/);
    assert.match(html, /workspace upgrade is not required/);
    if (used === 1) assert.match(html, /One included domain remains/);
    if (used >= 2) assert.match(html, /Included capacity is full/);
  }
});

test('malformed, inconsistent, incomplete or forged native capacity cannot imply free capacity', () => {
  const c = capacity(1);
  for (const patch of [{ scope: 'service' }, { includedLimit: 15 }, { conservative: false }, { automaticUpgrade: true },
    { used: -1 }, { used: 1.5 }, { used: 2001 }, { used: '1' }, { remaining: 2 }, { state: 'ok' },
    { inventoryComplete: false }, { checkedAt: null }, { checkedAt: 'not-a-date' },
    { extraDomainMonthlyUsd: '0.00' }, { estimatedMonthlyOverageUsd: '$0.00' }, { estimatedMonthlyOverageUsd: 'FREE' }]) {
    assert.throws(() => parseCheckoutDomainsStatus({ ...base, capacity: { ...c, ...patch } }, storeId));
  }
  for (const patch of [{ used: 0 }, { remaining: 2 }, { inventoryComplete: true }, { checkedAt: new Date().toISOString() }, { estimatedMonthlyOverageUsd: '0.00' }]) {
    assert.throws(() => parseCheckoutDomainsStatus({ ...base, capacity: { ...failed, ...patch } }, storeId));
  }
});

test('capacity unavailable never displays a fabricated zero or free slot, and refresh failure hides earlier counts', () => {
  const status = parseCheckoutDomainsStatus({ ...base, capacity: failed }, storeId);
  const html = renderToStaticMarkup(<CheckoutDomainsPanel status={status} />);
  assert.match(html, /Workspace domain capacity is unavailable/);
  assert.doesNotMatch(html, /Remaining:|\$0.00\/month|included domains used|<meter/);
  const previous = parseCheckoutDomainsStatus({ ...base, capacity: capacity(1) }, storeId);
  assert.doesNotMatch(renderToStaticMarkup(<CheckoutDomainsPanel status={previous} error="Refresh failed" />), /Remaining:|<meter/);
  assert.doesNotMatch(renderToStaticMarkup(<CheckoutDomainsPanel status={previous} busy />), /Remaining:|<meter/);
});

test('ordinary merchant and legacy snapshots have no workspace counts or operator Render links', () => {
  for (const patch of [{}, { capacity: null }]) {
    const status = parseCheckoutDomainsStatus({ ...base, ...patch, domain }, storeId);
    assert.equal(status.capacity, null);
    const html = renderToStaticMarkup(<CheckoutDomainsPanel status={status} csrfAvailable />);
    assert.match(html, /Contact the Mulch operator/);
    assert.doesNotMatch(html, /https:\/\/dashboard.render.com|Workspace domain capacity|Remaining:/);
    assert.match(html, /Copy name/); assert.match(html, /Copy value/);
    assert.match(html, /Custom domain setup steps/); assert.match(html, /Step 5: Verify DNS, SSL, and readiness/);
  }
});

test('owner-only manual service registration complements existing read verification without disabling approved provisioning', () => {
  const status = parseCheckoutDomainsStatus({ ...base, capacity: capacity(1), domain }, storeId);
  const html = renderToStaticMarkup(<CheckoutDomainsPanel status={status} csrfAvailable />);
  assert.match(html, /https:\/\/dashboard.render.com\/web\/srv-dc3mffl9el5s738v1960\/settings/);
  assert.match(html, /Render’s Verify action/); assert.match(html, /Additional-domain billing requires separate Mulch approval/);
  assert.match(html, /Render automatically issues and renews TLS certificates/);
  assert.match(html, /disabled=""[^>]*>Provision domain/);
  let calls = 0;
  const approved = parseCheckoutDomainsStatus({ ...base, registrationApproved: true, capacity: capacity(1), domain }, storeId);
  const approvedHtml = renderToStaticMarkup(<CheckoutDomainsPanel status={approved} csrfAvailable onProvision={() => { calls++; }} />);
  assert.match(approvedHtml, /Add only this chosen hostname/); assert.match(approvedHtml, /no paid overage is approved/);
  assert.doesNotMatch(approvedHtml, /Provision domain \(disabled\)/);
  assert.equal(calls, 0);
});
