import * as React from 'react';
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { OrderTable } from '../src/pages/Operations';
import type { Order } from '../src/types';
const original: Order = { id: 'synthetic-attempt', orderReference: 'mulch-checkout:synthetic', status: 'succeeded',
  grossMinor: '10800', refundedMinor: '0', expectedFeeMinor: '302', collectedFeeMinor: '302',
  paidAt: '2026-12-07T00:00:00Z', source: 'verified-fee-ledger', shopifyFulfillmentVerified: false };

test('one ledger row shows actual collected Mulch fee and linked Shopify order, not another sale or fulfillment proof', () => {
  const html = renderToStaticMarkup(<OrderTable items={[{ ...original, shopifyOrder: { state: 'recorded',
    shopifyOrderId: 'gid://shopify/Order/123', shopifyOrderName: '#SYNTHETIC-123', inventoryPolicy: 'shopify', fulfillmentSource: 'shopify' } }]} />);
  assert.match(html, /#SYNTHETIC-123/); assert.match(html, /\$108\.00/); assert.match(html, /\$3\.02/);
  assert.match(html, /inventory managed by Shopify/); assert.match(html, /Fulfillment handled in Shopify; not verified here/);
  assert.doesNotMatch(html, /Shopify fulfillment verified|Collection not yet verified/);
  assert.equal((html.match(/mulch-checkout:synthetic/g) ?? []).length, 1);
});

test('pending fee evidence and uncertain order never claim collection, order success or a need to pay twice', () => {
  const html = renderToStaticMarkup(<OrderTable items={[{ ...original, collectedFeeMinor: null,
    shopifyOrder: { state: 'unknown' } }]} />);
  assert.match(html, /Collection not yet verified/); assert.match(html, /Expected: \$3\.02/);
  assert.match(html, /Reconciling original order — do not repay/); assert.doesNotMatch(html, /Recorded · inventory/);
});

test('order review is visible independently from a captured payment and fee ledger', () => {
  const html = renderToStaticMarkup(<OrderTable items={[{ ...original, shopifyOrder: { state: 'review', issue: 'synthetic_issue' } }]} />);
  assert.match(html, /Needs order review — do not repay/); assert.match(html, /Verified fee ledger/);
  assert.doesNotMatch(html, /synthetic_issue|Shopify fulfillment verified/);
});
