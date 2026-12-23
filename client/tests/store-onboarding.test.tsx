import * as React from 'react';
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadStoreOnboarding, StoreOnboarding, StoreOnboardingPanel, submitDomainCorrection } from '../src/pages/StoreOnboarding';
import type { StoreOnboardingState } from '../src/pages/StoreOnboarding';
import type { Store } from '../src/types';
import type { Requester } from '../src/lib/api';
const store: Store = { id: 'fixture-store', name: 'Fixture store', shopDomain: 'old.myshopify.com', country: 'US', plan: 'standard', planStatus: 'active', readiness: { shopify: 'unconnected', payments: 'unconnected', storeReview: 'pending', consent: false }, lifetimeGrossMinor: '0', earnedBasisPoints: 280 };
const state: StoreOnboardingState = { canCorrectDomain: true, shopDomain: store.shopDomain, reason: 'unused_onboarding', message: 'Unused server-checked store.' };
const noop = () => {};
function panel(overrides: Partial<React.ComponentProps<typeof StoreOnboardingPanel>> = {}) {
  return renderToStaticMarkup(<StoreOnboardingPanel state={state} next="new.myshopify.com" confirmed busy={false} onNext={noop} onConfirmed={noop} onSubmit={noop} onRefresh={noop} {...overrides} />);
}
function saveButton(html: string) { const found = html.match(/<button[^>]*>Save corrected domain<\/button>/); assert.ok(found); return found[0]; }

test('mount only checks eligibility; SSR never calls API, mutates or invents eligibility', () => {
  const api: Requester = async () => { assert.fail('No request during server rendering'); };
  const html = renderToStaticMarkup(<StoreOnboarding store={store} csrf="test" api={api} onCorrected={async () => {}} />);
  assert.match(html, /Checking server eligibility/); assert.doesNotMatch(html, /<form|Save corrected domain/);
});
test('only eligible unused store exposes confirmed correction, without plan/country/binding inputs', () => {
  const html = panel(); assert.match(html, /old.myshopify.com/); assert.doesNotMatch(saveButton(html), /disabled/);
  assert.match(html, /Only a store that has never started Shopify authorization can be corrected/);
  assert.doesNotMatch(html, /does not transfer|stay unchanged/);
  assert.match(html, /cannot release it/); assert.doesNotMatch(html, /name="plan"|name="country"|entitlementId|apiKey/);
});
test('unconfirmed, unchanged, empty, busy or server-locked state cannot present an enabled save', () => {
  for (const extra of [{ confirmed: false }, { next: store.shopDomain }, { next: '' }, { busy: true }]) assert.match(panel(extra), /<button[^>]*disabled[^>]*>(?:Save corrected domain|Saving correction…)<\/button>/);
  const locked = panel({ state: { ...state, canCorrectDomain: false, reason: 'store_in_use' } });
  assert.doesNotMatch(locked, /<form|Save corrected domain/);
});
test('request uses exact owned endpoint, CSRF and expected domain, then returns only server-confirmed record', async () => {
  let count = 0;
  const api: Requester = async <T,>(path: string, options?: { method?: string; body?: unknown; csrf?: string }) => {
    count++; assert.equal(path, '/api/stores/fixture-store/onboarding/correct-domain');
    assert.deepEqual(options, { method: 'POST', csrf: 'fixture-csrf', body: { expectedShopDomain: store.shopDomain, shopDomain: 'NEW.myshopify.com', confirmed: true } });
    return { store: { ...store, shopDomain: 'new.myshopify.com' } } as T;
  };
  const corrected = await submitDomainCorrection(api, store, state, 'fixture-csrf', ' NEW.myshopify.com ', true);
  assert.ok(corrected);
  assert.equal(count, 1); assert.equal(corrected.id, store.id); assert.equal(corrected.plan, 'standard'); assert.equal(corrected.country, 'US');
});
test('stale/locked/unconfirmed/unchanged inputs never issue a request', async () => {
  const api: Requester = async () => assert.fail('Invalid request must not be sent');
  for (const [current, next, confirmed] of [
    [{ ...state, canCorrectDomain: false }, 'new.myshopify.com', true],
    [{ ...state, shopDomain: 'stale.myshopify.com' }, 'new.myshopify.com', true],
    [state, 'new.myshopify.com', false], [state, 'old.myshopify.com', true], [state, '', true],
  ] as [StoreOnboardingState, string, boolean][]) await assert.rejects(submitDomainCorrection(api, store, current, 'test', next, confirmed));
});
test('server error and foreign/mismatching response are not treated as a successful correction', async () => {
  await assert.rejects(submitDomainCorrection(async () => { throw new Error('History locked'); }, store, state, 'test', 'new.myshopify.com', true), /History locked/);
  for (const changed of [{ ...store, id: 'other' }, store]) {
    const api: Requester = async <T,>() => ({ store: changed }) as T;
    await assert.rejects(submitDomainCorrection(api, store, state, 'test', 'new.myshopify.com', true), /did not confirm/);
  }
});

test('eligibility read uses the selected owned-store GET without mutation, card or plan inputs', async () => {
  const calls: unknown[] = [];
  const api: Requester = async <T,>(path: string, options?: unknown) => { calls.push([path, options]); return state as T; };
  assert.deepEqual(await loadStoreOnboarding(api, store), state);
  assert.deepEqual(calls, [['/api/stores/fixture-store/onboarding', undefined]]);
});
test('eligibility cannot be inferred from a mismatched domain or malformed server response', async () => {
  for (const value of [null, {}, { ...state, shopDomain: 'foreign.myshopify.com' }, { ...state, canCorrectDomain: 'true' }]) {
    const api: Requester = async <T,>() => value as T;
    await assert.rejects(loadStoreOnboarding(api, store), /did not confirm eligibility/);
  }
});
test('stale eligibility and correction callbacks cannot start any API request', async () => {
  const api: Requester = async () => assert.fail('No stale callback may fetch or mutate');
  assert.equal(await loadStoreOnboarding(api, store, () => false), null);
  assert.equal(await submitDomainCorrection(api, store, state, 'test', 'new.myshopify.com', true, () => false), null);
});
test('delayed eligibility read cannot overwrite a newer read or a selected store change', async () => {
  let version = 1; let finish!: (value: StoreOnboardingState) => void;
  const delayed = new Promise<StoreOnboardingState>(resolve => { finish = resolve; });
  const api: Requester = async <T,>() => await delayed as T;
  const pending = loadStoreOnboarding(api, store, () => version === 1);
  version = 2; finish(state);
  assert.equal(await pending, null);
});
test('delayed correction after a store/session switch never publishes a successful record', async () => {
  let current = true; let finish!: (value: { store: Store }) => void;
  const delayed = new Promise<{ store: Store }>(resolve => { finish = resolve; });
  const api: Requester = async <T,>() => await delayed as T;
  const pending = submitDomainCorrection(api, store, state, 'test', 'new.myshopify.com', true, () => current);
  current = false; finish({ store: { ...store, shopDomain: 'new.myshopify.com' } });
  assert.equal(await pending, null);
});
test('domain correction response cannot silently change plan, country or membership status', async () => {
  for (const change of [{ plan: 'premium' }, { country: 'CA' }, { planStatus: 'past_due' }]) {
    const api: Requester = async <T,>() => ({ store: { ...store, shopDomain: 'new.myshopify.com', ...change } }) as T;
    await assert.rejects(submitDomainCorrection(api, store, state, 'test', 'new.myshopify.com', true), /did not confirm/);
  }
});
