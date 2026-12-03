import * as React from 'react';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Requester } from '../src/lib/api';
import type { Check } from '../src/types';
import { isCurrentSetupCheckRequest, loadSetupChecks, setupCheckDestination } from '../src/lib/setup-check';
import { SetupChecksPanel } from '../src/pages/Operations';
import { guides } from '../src/pages/Help';

const api: Requester = async () => { throw new Error('Synthetic test; no provider or network access'); };

test('setup checks use only the selected store GET without a mutation or provider action', async () => {
  const calls: unknown[] = [];
  const requester: Requester = async <T,>(path: string, options?: unknown) => {
    calls.push({ path, options }); return { checks: [] } as T;
  };
  assert.deepEqual(await loadSetupChecks(requester, 'fixture-store'), { checks: [] });
  assert.deepEqual(calls, [{ path: '/api/stores/fixture-store/setup-check', options: undefined }]);
});

test('store, requester/session and latest request generation changes discard old results', () => {
  const captured = { storeId: 'fixture-store', api, generation: 1 };
  assert.equal(isCurrentSetupCheckRequest(captured, { ...captured }), true);
  for (const changed of [{ storeId: 'other-store' }, { api: (async () => undefined) as Requester }, { generation: 2 }]) {
    assert.equal(isCurrentSetupCheckRequest(captured, { ...captured, ...changed }), false);
  }
});

test('setup destinations are fixed local navigation; arbitrary status ids have no redirect', () => {
  for (const id of ['country', 'consent', 'whop-onboarding', 'whop-account', 'whop-verification', 'payments']) {
    assert.equal(setupCheckDestination(id)?.path, '/dashboard/settings/payments');
  }
  assert.equal(setupCheckDestination('shopify')?.path, '/dashboard/settings/shopify');
  for (const id of ['https://evil.example.test', 'javascript:alert(1)', '//whop.com', 'not-a-check']) assert.equal(setupCheckDestination(id), null);
});

test('the panel separates account verification from blocked customer collection and explains explicit refresh', () => {
  const checks: Check[] = [
    { id: 'whop-account', label: 'Store Whop account', status: 'configured', detail: 'The permanent account is bound to this store.' },
    { id: 'whop-verification', label: 'Whop verification', status: 'verified', detail: 'Fresh saved identity evidence was observed.' },
    { id: 'payments', label: 'Customer payments', status: 'blocked', detail: 'Customer payments remain disabled.' },
  ];
  const html = renderToStaticMarkup(<SetupChecksPanel checks={checks} refresh={() => {}} />);
  for (const text of ['saved store evidence', 'do not contact payment providers', 'Refresh Whop verification explicitly', 'Open Payments settings', 'Customer payments remain disabled.', 'blocked']) assert.ok(html.includes(text), text);
  assert.doesNotMatch(html, /Continue verification|Connect payments|https:\/\/whop\.com|target="_blank"/);
});

test('request lifecycle source guards all outcomes and prevents display of another store’s result', async () => {
  const source = await readFile(new URL('../src/pages/Operations.tsx', import.meta.url), 'utf8');
  const setup = source.slice(source.indexOf('export function SetupCheck('), source.indexOf('export function Connections('));
  assert.equal((setup.match(/if \(!isCurrentSetupCheckRequest\(captured, current.current\)\) return;/g) || []).length, 2);
  assert.match(setup, /result\?\.storeId === storeId && result.api === api/);
  assert.match(setup, /return \(\) => \{ current.current.generation \+= 1; \}/);
  assert.doesNotMatch(setup, /method: 'POST'|window.location|window.open|localStorage|sessionStorage/);
});

test('help distinguishes store-created apps, genuine Whop KYC and isolated no-money testing', () => {
  const text = guides.map(guide => guide.text).join('\n');
  for (const phrase of ['Client Secret only in the secure connection form', 'Returning to Mulch does not prove approval', 'production API a sandbox', 'no real shopper is required', 'Customer payments remain disabled', 'same account']) assert.ok(text.includes(phrase), phrase);
});
