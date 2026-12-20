import * as React from 'react';
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { CUSTOMER_TRACKING_POLICY, parseCustomerTrackingStatus, customerTrackingDeliveryLabel, customerTrackingIssueLabel } from '../src/lib/customer-tracking';
import { CustomerTrackingDelivery } from '../src/pages/CustomerTracking';
const STORE = '6de52fbb-2b1e-4ee1-95ec-497cd54d9be7';
const snapshot = () => ({ implemented: true, nativeVerified: false, policyVersion: CUSTOMER_TRACKING_POLICY,
  firstParty: { available: true, schemaReady: true }, scriptPath: `/api/tracking/stores/${STORE}/script.js`,
  destinations: [{ provider: 'meta', destinationId: '123456', configured: false, nativeVerified: false, issue: 'delivery_disabled' },
    { provider: 'google', destinationId: 'G-TESTING', configured: true, nativeVerified: false }],
  delivery: [{ provider: 'meta', state: 'unknown', count: 1, issue: 'provider_unknown', maximum_attempts: 1 },
    { provider: 'google', state: 'received', count: 2, issue: null, maximum_attempts: 1 }] });

test('tracking gap: client distinguishes Meta event acceptance, GA4 HTTP receipt and lost-outcome no-replay', () => {
  assert.match(customerTrackingDeliveryLabel({ provider: 'meta', state: 'received' }), /Meta accepted the event; attribution unverified/);
  assert.match(customerTrackingDeliveryLabel({ provider: 'google', state: 'received' }), /HTTP request; validation and reporting unverified/);
  assert.match(customerTrackingDeliveryLabel({ provider: 'meta', state: 'unknown' }), /never replayed/);
  assert.equal(customerTrackingIssueLabel('private-token buyer@example.test'), '');
});
test('tracking gap: status parsing strips raw provider details and never promotes mocks to native verified', () => {
  const input = { ...snapshot(), receiptMeaning: 'private-token', retention: 'buyer@example.test', providerObject: { secret: 'private' } };
  input.destinations[0].issue = 'private-token';
  const status = parseCustomerTrackingStatus(input, STORE);
  assert.doesNotMatch(JSON.stringify(status), /private-token|buyer@|providerObject/); assert.equal(status.nativeVerified, false);
  assert.equal(status.destinations[0].issue, 'credentials_unavailable'); assert.equal(status.deliveryPolicy?.unknownOutcomeReplay, false);
});
test('tracking gap: malformed and cross-store snapshots, native claims and invalid receipt states fail closed', () => {
  for (const patch of [{ nativeVerified: true }, { scriptPath: '/api/tracking/stores/foreign/script.js' }, { policyVersion: 'old' },
    { delivery: [{ provider: 'google', state: 'attributed', count: 1 }] }, { delivery: [{ provider: 'meta', state: 'received', count: -1 }] },
    { delivery: [{ provider: 'meta', state: 'unknown', count: 1, maximum_attempts: 6 }] },
    { destinations: [{ provider: 'google', destinationId: 'G-TESTING', configured: true, nativeVerified: true }] },
    { destinations: [snapshot().destinations[0], snapshot().destinations[0]] }])
    assert.throws(() => parseCustomerTrackingStatus({ ...snapshot(), ...patch }, STORE), /unavailable/);
});
test('tracking gap: dashboard renders only Meta blocked destinations and honest acceptance diagnostics without changing legacy receipts', () => {
  const status = parseCustomerTrackingStatus(snapshot(), STORE), before = JSON.stringify(status);
  const html = renderToStaticMarkup(<CustomerTrackingDelivery status={status} />);
  assert.match(html, /Meta Conversions API/); assert.match(html, /External delivery is disabled/);
  assert.match(html, /Outcome unknown; never replayed/); assert.match(html, /last 90 days/);
  assert.match(html, /Meta delivery has not been externally verified/); assert.match(html, /up to five attempts with the original event ID/);
  assert.doesNotMatch(html, /Google|GA4|HTTP request|count-only|<button|<input|Send test|Activate ads|native verified/);
  assert.equal((html.match(/<tr>/g) ?? []).length, 2); assert.equal(JSON.stringify(status), before);
  assert.equal(status.destinations.length, 2); assert.equal(status.delivery.length, 2);
});
test('tracking gap: empty receipt diagnostics never imply a verified external connection', () => {
  const html = renderToStaticMarkup(<CustomerTrackingDelivery status={parseCustomerTrackingStatus({ ...snapshot(), destinations: [], delivery: [] }, STORE)} />);
  assert.match(html, /not proof of a native connection/); assert.match(html, /No unique enabled exact-store Meta server destination/);
});
test('tracking gap: legacy Google-only data renders an empty Meta state, not a connection or Google receipts', () => {
  const source = snapshot();
  const status = parseCustomerTrackingStatus({ ...source, destinations: source.destinations.slice(1), delivery: source.delivery.slice(1) }, STORE);
  const html = renderToStaticMarkup(<CustomerTrackingDelivery status={status} />);
  assert.match(html, /No unique enabled exact-store Meta server destination/); assert.match(html, /No Meta delivery receipts recorded/);
  assert.match(html, /not proof of a native connection/); assert.doesNotMatch(html, /Google|GA4|HTTP request|Approved server credentials configured/);
  assert.equal(status.destinations[0].provider, 'google'); assert.equal(status.delivery[0].provider, 'google');
});
test('tracking gap: accepted Meta events are still explicitly attribution-unverified', () => {
  const source = snapshot();
  const html = renderToStaticMarkup(<CustomerTrackingDelivery status={parseCustomerTrackingStatus({ ...source,
    delivery: [{ provider: 'meta', state: 'received', count: 1, maximum_attempts: 1 }] }, STORE)} />);
  assert.match(html, /Meta accepted the event; attribution unverified/); assert.doesNotMatch(html, /Google|GA4/);
});
