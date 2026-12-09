import * as React from 'react';
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import type { Requester } from '../src/lib/api';
import { loadShopperOperations } from '../src/lib/shopper-operations';
import type { OperationsStatus } from '../src/lib/shopper-operations';
import { ShopperOperationsPanel } from '../src/pages/ShopperOperations';
const storeId = '123e4567-e89b-42d3-a456-426614174000';
const id = '123e4567-e89b-42d3-a456-426614174001';
const status: OperationsStatus = { storeId, available: true, checkedAt: new Date().toISOString(),
  counts: { feeReview: 0, feePending: 0, orderReview: 0, missingOrders: 1, completionReview: 0, stalledJobs: 0 },
  incidents: [{ id, checkoutId: id, attemptId: id, kind: 'missing_order', issue: 'operator_review', observedAt: null }],
  truncated: false, message: 'PRIVATE_PROVIDER_MESSAGE' };
const requester = (value: unknown): Requester => async <T,>() => value as T;
test('operations loader reads only the selected store and substitutes fixed safe messages', async () => {
  const calls: unknown[] = [];
  const api: Requester = async <T,>(path: string, options?: unknown) => { calls.push({ path, options }); return status as T; };
  const value = await loadShopperOperations(api, storeId);
  assert.deepEqual(calls, [{ path: `/api/stores/${storeId}/shopper-operations`, options: undefined }]);
  assert.doesNotMatch(value.message, /PRIVATE_PROVIDER/);
});
test('malformed and foreign-store snapshots never show an all-clear status', async () => {
  for (const patch of [{ storeId: id }, { available: 'true' }, { checkedAt: 'bad' }, { truncated: 'false' },
    { counts: { ...status.counts, missingOrders: -1 } }, { counts: { ...status.counts, feeReview: 0.5 } },
    { incidents: [{ ...status.incidents[0], id: 'private' }] }, { incidents: [{ ...status.incidents[0], issue: 'buyer@example.test' }] },
    { incidents: [{ ...status.incidents[0], kind: 'PRIVATE_PROVIDER' }] }]) await assert.rejects(loadShopperOperations(requester({ ...status, ...patch }), storeId));
});
test('incident rendering exposes safe recovery steps without payment or order replay controls', () => {
  const html = renderToStaticMarkup(<ShopperOperationsPanel status={status} refresh={() => {}} />);
  assert.match(html, /Payments need attention/); assert.match(html, /Captured payment without a recorded Shopify order/);
  assert.match(html, /Ask the buyer not to pay again/); assert.match(html, /does not authorize another order write/);
  assert.match(html, /cannot clear holds or replay/); assert.match(html, /email and SMS delivery are not configured/);
  assert.doesNotMatch(html, /PRIVATE_PROVIDER_MESSAGE|<form|Retry payment|Recreate order|Clear hold/);
});
test('unavailable and failed status never imply a healthy empty queue; prior data is labeled stale', () => {
  const unavailable = renderToStaticMarkup(<ShopperOperationsPanel status={{ ...status, available: false }} />);
  assert.match(unavailable, /No all-clear status is confirmed/); assert.doesNotMatch(unavailable, /No current payment incidents detected/);
  const failed = renderToStaticMarkup(<ShopperOperationsPanel status={status} error="Failed to refresh" />);
  assert.match(failed, /may be stale/);
  const normal = renderToStaticMarkup(<ShopperOperationsPanel status={{ ...status, incidents: [], counts: { feeReview: 0, feePending: 0, orderReview: 0, missingOrders: 0, completionReview: 0, stalledJobs: 0 } }} />);
  assert.match(normal, /No current payment incidents detected/);
});
test('polling is bounded to a visible selected store, avoids overlap and clears lifecycle handlers', () => {
  const source = readFileSync(new URL('../src/pages/ShopperOperations.tsx', import.meta.url), 'utf8');
  assert.match(source, /document.visibilityState !== 'hidden'/); assert.match(source, /!active \|\| pending/);
  assert.match(source, /result\?\.storeId === storeId && result.api === api/); assert.match(source, /document.removeEventListener\('visibilitychange'/);
  assert.match(source, /60000/); assert.doesNotMatch(source, /method: 'POST'|localStorage|sessionStorage|\/api\/shopper\/checkouts/);
});
