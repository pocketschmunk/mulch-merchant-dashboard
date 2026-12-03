import * as React from 'react';
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Check } from '../src/types';
import type { Requester } from '../src/lib/api';
import { createSetupCheckController, initialSetupCheckState, readSetupChecks, setupCheckActions } from '../src/lib/setup-check';
import type { SetupCheckState } from '../src/lib/setup-check';
import { SetupCheck, SetupCheckEvidence } from '../src/pages/SetupCheck';
import { SetupCheck as WiredSetupCheck } from '../src/pages/Operations';

const storeId = 'owned-store';
const checks: Check[] = [
  { id: 'plan', label: 'Paid Mulch plan', status: 'verified', detail: 'Current paid merchant membership only.' },
  { id: 'shopify', label: 'Shopify ownership', status: 'verified', detail: 'Read-only provider ownership proof.' },
  { id: 'sandbox-capture', label: 'Sandbox capture', status: 'verified', detail: 'One fake-money capture in the last 30 days.' },
  { id: 'sandbox-fees', label: 'Sandbox collected fees', status: 'verified', detail: 'Actual collected fee, not a requested amount.' },
  { id: 'sandbox-order', label: 'Shopify TEST order', status: 'verified', detail: 'TEST order evidence is not fulfillment.' },
  { id: 'payments', label: 'Live payments', status: 'blocked', detail: 'No live activation.' },
];
const response = { storeId, checks };
function deferred() {
  let resolve!: (value: unknown) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<unknown>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function harness(api: Requester) {
  let selected = true;
  const states: SetupCheckState[] = [];
  const controller = createSetupCheckController({ storeId, api, isCurrent: () => selected, onState: state => states.push(state) });
  return { controller, states, deselect: () => { selected = false; } };
}

test('setup parser keeps only exact owned-store check fields, dropping unused URLs and native payloads', () => {
  assert.deepEqual(readSetupChecks({ ...response, secret: 'unused', checks: checks.map(check => ({ ...check, href: 'https://untrusted.example.test', provider: { token: 'unused' } })) }, storeId), checks);
});
test('foreign, missing and malformed setup envelopes fail closed', () => {
  for (const value of [null, {}, { ...response, storeId: 'foreign' }, { ...response, checks: [] }, { ...response, checks: null }]) assert.throws(() => readSetupChecks(value, storeId), /could not be verified/);
});
test('unknown, duplicate, oversized and invalid check fields cannot become readiness evidence', () => {
  for (const value of [
    [...checks, checks[0]],
    [...checks, { ...checks[1], id: 'unknown' }],
    [{ ...checks[0], status: 'approved' }],
    [{ ...checks[0], label: 'x'.repeat(201) }],
    [{ ...checks[0], detail: 'x'.repeat(2001) }],
    [{ ...checks[0], detail: '\u0000invalid' }],
    [{ ...checks[0], label: '' }],
  ]) assert.throws(() => readSetupChecks({ storeId, checks: value }, storeId), /could not be verified/);
});
test('setup evidence without a current verified paid-plan check is rejected', () => {
  for (const value of [checks.slice(1), [{ ...checks[0], status: 'blocked' }]]) assert.throws(() => readSetupChecks({ storeId, checks: value }, storeId), /could not be verified/);
});
test('controller makes only selected-store GETs with no body, CSRF or provider call', async () => {
  const calls: unknown[] = [];
  const api: Requester = async <T,>(path: string, options?: unknown) => { calls.push([path, options]); return response as T; };
  const h = harness(api);
  await h.controller.activate();
  assert.deepEqual(calls, [['/api/stores/owned-store/setup-check', undefined]]);
  assert.deepEqual(h.states.at(-1), { checks, busy: false, error: '' });
  h.controller.dispose(); await h.controller.refresh(); assert.equal(calls.length, 1);
});
test('a delayed response after selecting another store is discarded', async () => {
  const pending = deferred();
  const api: Requester = async <T,>() => await pending.promise as T;
  const h = harness(api); const work = h.controller.activate();
  h.deselect(); pending.resolve(response); await work;
  assert.equal(h.states.length, 1); assert.equal(h.states[0].checks, null);
});
test('a selected-store change prevents a new API read', async () => {
  const h = harness(async () => { throw new Error('No request allowed'); });
  h.deselect(); await h.controller.activate(); await h.controller.refresh(); assert.equal(h.states.length, 0);
});
test('a newer refresh supersedes an older successful response', async () => {
  const first = deferred(), second = deferred(); let count = 0;
  const api: Requester = async <T,>() => await (++count === 1 ? first.promise : second.promise) as T;
  const h = harness(api); const old = h.controller.activate(); const fresh = h.controller.refresh();
  const updated = [{ ...checks[0], detail: 'Newer current evidence' }];
  second.resolve({ storeId, checks: updated }); await fresh;
  first.resolve(response); await old;
  assert.deepEqual(h.states.at(-1)?.checks, updated); assert.equal(h.states.length, 3);
});
test('a superseded request error cannot overwrite newer evidence', async () => {
  const first = deferred(), second = deferred(); let count = 0;
  const api: Requester = async <T,>() => await (++count === 1 ? first.promise : second.promise) as T;
  const h = harness(api); const old = h.controller.activate(); const fresh = h.controller.refresh();
  second.resolve(response); await fresh; first.reject(new Error('Stale error')); await old;
  assert.equal(h.states.at(-1)?.error, ''); assert.deepEqual(h.states.at(-1)?.checks, checks);
});
test('refresh clears old evidence and failed current reads do not retain a verified result', async () => {
  let first = true;
  const api: Requester = async <T,>() => { if (first) { first = false; return response as T; } throw new Error('Verification unavailable'); };
  const h = harness(api); await h.controller.activate(); await h.controller.refresh();
  assert.deepEqual(h.states[2], { checks: null, busy: true, error: '' });
  assert.deepEqual(h.states.at(-1), { checks: null, busy: false, error: 'Verification unavailable' });
});
test('a foreign response produces no partial or paid details', async () => {
  const api: Requester = async <T,>() => ({ ...response, storeId: 'foreign' }) as T;
  const h = harness(api); await h.controller.activate();
  assert.equal(h.states.at(-1)?.checks, null); assert.match(h.states.at(-1)?.error ?? '', /could not be verified/);
});
test('unmount disposal and StrictMode reactivation suppress prior reads', async () => {
  const first = deferred(), second = deferred(); let count = 0;
  const api: Requester = async <T,>() => await (++count === 1 ? first.promise : second.promise) as T;
  const h = harness(api); const old = h.controller.activate(); h.controller.dispose(); const current = h.controller.activate();
  first.resolve(response); await old; assert.equal(h.states.length, 2);
  second.resolve(response); await current; assert.deepEqual(h.states.at(-1)?.checks, checks);
});
test('SSR groups sandbox history separately from live blockers and uses fixed internal settings links', () => {
  const html = renderToStaticMarkup(<SetupCheckEvidence state={{ checks, error: '', busy: false }} />);
  assert.match(html, /Your merchant setup/); assert.match(html, /Historical sandbox proof · last 30 days/); assert.match(html, /Live launch remains blocked/);
  assert.match(html, /href="\/dashboard\/settings\/billing"/); assert.match(html, /href="\/dashboard\/settings\/shopify"/);
  assert.match(html, /href="\/dashboard\/analytics\/orders"/); assert.match(html, /not fulfillment/);
  assert.doesNotMatch(html, /<form|<input|\/refund|https:\/\//i);
  for (const action of Object.values(setupCheckActions)) assert.match(action.path, /^\/dashboard\//);
});
test('busy and failed SSR states cannot show stale verified evidence', () => {
  for (const state of [{ checks, busy: true, error: '' }, { checks, busy: false, error: 'Current read failed' }, initialSetupCheckState]) {
    const html = renderToStaticMarkup(<SetupCheckEvidence state={state} />);
    assert.doesNotMatch(html, /One fake-money capture|badge good|href=/);
  }
});
test('existing paid setup route exports the new page without performing an SSR request', () => {
  assert.equal(WiredSetupCheck, SetupCheck);
  const api: Requester = async () => { throw new Error('SSR must not call API'); };
  const html = renderToStaticMarkup(<WiredSetupCheck storeId={storeId} api={api} />);
  assert.match(html, /Merchant setup &amp; sandbox evidence/); assert.match(html, /Refresh checks/);
  assert.match(html, /not live-payment approval/); assert.match(html, /does not refresh merchant payment-account verification/);
  assert.doesNotMatch(html, /<form|<input|href="https:/);
});
