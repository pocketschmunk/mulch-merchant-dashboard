import * as React from 'react';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { renderToStaticMarkup } from 'react-dom/server';
import { ApiError } from '../src/lib/api';
import type { Requester } from '../src/lib/api';
import type { Resource } from '../src/types';
import {
  activeSubscriptionProducts, draftFromSubscriptionOffer, isCurrentSubscriberSetupOperation, loadSubscriberSetup,
  newSubscriptionDraft, parseSubscriptionPrice, previewSubscription, saveSubscriberSetupGuarded, SubscriberSetupReloadRequiredError, validateSubscriptionConfig, validateSubscriptionDraft,
} from '../src/lib/subscriberSetup';
import type { SubscriberSetupDTO, SubscriberSetupScope, SubscriptionConfig, SubscriptionDraft, SubscriptionProduct } from '../src/lib/subscriberSetup';
import { SubscriptionSetup, SubscriptionSetupPanel } from '../src/pages/SubscriptionSetup';

// Synthetic DTOs and injected requesters only. No browser, database or provider access.
const products: SubscriptionProduct[] = [
  { id: 'gid://shopify/Product/101', title: 'Fixture ACTIVE product', status: 'ACTIVE' },
  { id: 'gid://shopify/Product/102', title: 'Fixture draft product', status: 'DRAFT' },
  { id: 'gid://shopify/Product/103', title: 'Fixture archived product', status: 'ARCHIVED' },
];
const config: SubscriptionConfig = { name: 'Fixture subscription', productId: products[0].id, cadence: 'monthly', discountPercent: 10, trialDays: 0, priceMinor: '2500', currency: 'usd', taxMode: 'exclusive' };
const draft: SubscriptionDraft = { ...newSubscriptionDraft(), title: 'Fixture offer', name: config.name, productId: config.productId, price: '25.00', discountPercent: '10' };
const item: Resource = { id: 'fixture-offer', kind: 'subscription-rule', title: draft.title, status: 'draft', version: 3, config: { ...config }, createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z' };
const setup: SubscriberSetupDTO = {
  storeId: 'fixture-store', currency: 'usd', shopify: { connected: true, shopDomain: 'fixture.myshopify.com', lastSyncedAt: '2026-12-01T00:00:00Z', truncated: false },
  products, whop: { accountCreated: true, verificationApproved: true, state: 'verified', readyForSubscriptions: false },
  offers: [{ item, preview: previewSubscription(config), issues: [] }], liveEnrollment: false, message: 'Saved configuration only.',
};
const neverApi: Requester = async () => { throw new Error('SSR must not request an API or provider'); };
const scopeFor = (api: Requester): SubscriberSetupScope => ({ storeId: setup.storeId, csrf: 'FIXTURE_CSRF', api, generation: 1 });
const render = (overrides: Partial<React.ComponentProps<typeof SubscriptionSetupPanel>> = {}) => renderToStaticMarkup(
  <SubscriptionSetupPanel setup={setup} draft={draft} selected={null} {...overrides} />,
);
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

test('USD price text parses exact canonical cents and rejects floats, notation and out-of-range prices', () => {
  for (const [input, expected] of [['1', '100'], ['1.2', '120'], ['1.01', '101'], ['00025.00', '2500'], ['999999.99', '99999999'], ['1000000.00', '100000000']]) {
    assert.equal(parseSubscriptionPrice(input), expected, input);
  }
  for (const input of ['', '0', '0.99', '1000000.01', '1.001', '1.', '.99', '-1', '+1', '1e2', '1,000.00', ' 1.00', '1.00 ', 'Infinity', 'NaN']) {
    assert.equal(parseSubscriptionPrice(input), null, input);
  }
});

test('preview matches server half-up charge rounding and keeps first charge equal to renewal for fixed-day periods', async () => {
  const { subscriberPreview } = await import('../../server/src/subscriber-setup.js');
  for (const [priceMinor, discountPercent] of [['199', 50], ['201', 50], ['100', 0.5], ['203', 0.25], ['100000000', 33.33]] as const) {
    const candidate = { ...config, priceMinor, discountPercent };
    assert.deepEqual(previewSubscription(candidate), subscriberPreview(candidate));
  }
  const halfway = previewSubscription({ ...config, priceMinor: '201', discountPercent: 50 });
  assert.equal(halfway.renewalPriceMinor, '101'); // 100.5 cents charge rounds up to 101 cents.
  assert.equal(halfway.firstChargeMinor, halfway.renewalPriceMinor);
  const precise = previewSubscription({ ...config, priceMinor: '100000000', discountPercent: 33.33 });
  assert.equal(precise.renewalPriceMinor, '66670000');
  for (const [cadence, days] of [['weekly', 7], ['monthly', 30], ['quarterly', 90]] as const) {
    const preview = previewSubscription({ ...config, cadence });
    assert.equal(preview.billingPeriodDays, days);
    assert.equal(preview.firstChargeMinor, '2250');
    assert.equal(preview.additionalInitialChargeMinor, '0');
    assert.equal(preview.trialDays, 0);
    assert.equal(preview.whopPlanId, null);
    assert.equal(preview.canEnroll, false);
    assert.equal(preview.cancelAtPeriodEnd, true);
    assert.equal(preview.selfServiceRefunds, false);
  }
  assert.throws(() => previewSubscription({ ...config, priceMinor: '100', discountPercent: 1 }), /at least \$1.00/);
});

test('validation requires an imported ACTIVE product and strict supported config; legacy trials require explicit edits', () => {
  assert.deepEqual(activeSubscriptionProducts([...products, { id: 'manual-id', title: 'Malformed ACTIVE ID', status: 'ACTIVE' }]), [products[0]]);
  assert.equal(validateSubscriptionConfig(config, products), null);
  for (const productId of [products[1].id, products[2].id, 'gid://shopify/Product/999', 'manual-id']) {
    assert.match(validateSubscriptionConfig({ ...config, productId }, products)!, /real ACTIVE product/);
  }
  assert.match(validateSubscriptionConfig({ ...config, discountPercent: 0.001 }, products)!, /two decimal places/);
  assert.match(validateSubscriptionConfig({ ...config, priceMinor: '02500' }, products)!, /canonical USD cents/);
  assert.match(validateSubscriptionConfig({ ...config, whopPlanId: 'not-allowed' } as SubscriptionConfig, products)!, /Unsupported/);
  assert.match(validateSubscriptionDraft({ ...draft, discountPercent: '10.123' }, products).error!, /two decimal places/);
  assert.match(validateSubscriptionDraft({ ...draft, title: '<invalid>' }, products).error!, /plain-text/);
  const legacy = draftFromSubscriptionOffer({ item: { ...item, config: { ...config, trialDays: 14 } }, preview: null, issues: ['Legacy trial is unsupported.'] });
  assert.equal(legacy.trialDays, 14);
  assert.match(validateSubscriptionDraft(legacy, products).error!, /Explicitly remove/);
  const edited = validateSubscriptionDraft({ ...legacy, trialDays: 0 }, products);
  assert.equal(edited.error, null);
  assert.equal(edited.config!.trialDays, 0);
  assert.equal(item.config.trialDays, 0); // Shared fixture/resource objects remain untouched.
});

test('SSR renders Mulch setup steps, fixed links, precise preview and honest draft-only account/terms messaging', () => {
  const html = render();
  for (const text of ['1. Product', '2. Price', '3. Cadence', '4. Review', 'Account status', 'Every 7 days', 'Every 30 days', 'Every 90 days',
    'Save offer', 'Not linked yet', 'Live enrollment remains off', 'tax is added at checkout', 'not the total including tax', 'Shipping is separate and unconfigured',
    'inventory or fulfillment proof', 'cancel future renewals', 'Contact the merchant about refunds', 'reads the database only', 'not a fresh provider check']) {
    assert.ok(html.includes(text), text);
  }
  assert.match(html, /href="\/dashboard\/settings\/shopify"/);
  assert.match(html, /href="\/dashboard\/settings\/payments"/);
  assert.match(html, /<option value="gid:\/\/shopify\/Product\/101"[^>]*>Fixture ACTIVE product<\/option>/);
  assert.doesNotMatch(html, /<option[^>]*>Fixture (draft|archived) product/);
  assert.match(html, /First charge[^]*?\$22\.50/);
  assert.doesNotMatch(html, /<button[^>]*>[^<]*(Delete|Activate|Enroll|Refund|Pause)|name="(?:whopPlanId|apiKey)"|type="number"/);
  const ssr = renderToStaticMarkup(<SubscriptionSetup storeId={setup.storeId} csrf="FIXTURE_CSRF" api={neverApi} onChanged={() => {}} />);
  assert.match(ssr, /Loading saved subscriber setup/);
  assert.doesNotMatch(ssr, /<form/);
});

test('SSR exposes legacy issues, explicit trial removal, unavailable products and conflict reload instead of blind retry', () => {
  const legacyOffer = { item: { ...item, config: { ...config, trialDays: 14 } }, preview: null, issues: ['Unsupported 14-day trial.', 'Legacy price needs review.'] };
  const html = render({ setup: { ...setup, offers: [legacyOffer], shopify: { ...setup.shopify, truncated: true } }, draft: draftFromSubscriptionOffer(legacyOffer), selected: { id: item.id, version: item.version } });
  assert.match(html, /Unsupported 14-day trial/);
  assert.match(html, /Legacy price needs review/);
  assert.match(html, /has not been silently removed/);
  assert.match(html, /Explicitly remove the legacy trial and use 0 trial days/);
  assert.match(html, /type="checkbox"/);
  assert.match(html, /disabled=""[^>]*>Save offer/);
  assert.match(html, /product list is incomplete/);
  const conflicted = render({ conflict: true });
  assert.match(conflicted, /Reload saved setup/);
  assert.match(conflicted, /discard your edits/);
  assert.match(conflicted, /disabled=""[^>]*>Save offer/);
  assert.match(conflicted, /disabled=""[^>]*>Edit offer/);
  const reloadRequired = render({ reloadRequired: true });
  assert.match(reloadRequired, /avoid a duplicate or stale write/);
  assert.match(reloadRequired, /disabled=""[^>]*>Save offer/);
  assert.match(render({ busy: true }), /disabled=""[^>]*>Saving offer…/);
  assert.match(render({ setup: { ...setup, products: [] } }), /No ACTIVE products are available/);
});

test('injected API uses only store-scoped GET, POST and optimistic PUT with CSRF and no provider fields', async () => {
  const calls: { path: string; options: unknown }[] = [];
  const api: Requester = async <T,>(path: string, options?: unknown) => {
    calls.push({ path, options });
    return (options ? { item } : setup) as T;
  };
  const scope = scopeFor(api);
  let changes = 0;
  await loadSubscriberSetup(api, scope.storeId);
  assert.equal(await saveSubscriberSetupGuarded({ scope, current: () => scope, draft, products, selected: null, onChanged: () => { changes++; } }), setup);
  const selected = { id: 'fixture/offer', version: 3 };
  assert.equal(await saveSubscriberSetupGuarded({ scope, current: () => scope, draft, products, selected, onChanged: async () => { changes++; } }), setup);
  assert.deepEqual(calls, [
    { path: '/api/stores/fixture-store/subscriptions/setup', options: undefined },
    { path: '/api/stores/fixture-store/subscriptions/setup', options: { method: 'POST', csrf: 'FIXTURE_CSRF', body: { title: draft.title, config } } },
    { path: '/api/stores/fixture-store/subscriptions/setup', options: undefined },
    { path: '/api/stores/fixture-store/subscriptions/setup/fixture%2Foffer', options: { method: 'PUT', csrf: 'FIXTURE_CSRF', body: { title: draft.title, config, version: 3 } } },
    { path: '/api/stores/fixture-store/subscriptions/setup', options: undefined },
  ]);
  assert.equal(changes, 2);
});

test('store/API/session/generation changes discard stale loads, saves, post-save DB reloads and asynchronous parent callbacks', async () => {
  const api = neverApi;
  const base = scopeFor(api);
  assert.equal(isCurrentSubscriberSetupOperation(base, { ...base }), true);
  const changes: Partial<SubscriberSetupScope>[] = [{ storeId: 'another-store' }, { api: async () => { throw new Error('not called'); } }, { csrf: 'NEW_CSRF' }, { generation: 2 }];
  for (const change of changes) assert.equal(isCurrentSubscriberSetupOperation(base, { ...base, ...change }), false);
  for (const stage of ['write', 'reload', 'callback'] as const) {
    for (const change of changes) {
      const write = deferred<unknown>();
      const reload = deferred<SubscriberSetupDTO>();
      const callback = deferred<void>();
      const calls: string[] = [];
      const requester: Requester = async <T,>(path: string, options?: unknown) => {
        calls.push(options ? 'write' : 'reload');
        return (await (options ? write.promise : reload.promise)) as T;
      };
      const captured = scopeFor(requester);
      let current = captured;
      let callbackCalls = 0;
      const saving = saveSubscriberSetupGuarded({ scope: captured, current: () => current, draft, products, selected: null,
        onChanged: async () => { callbackCalls++; return callback.promise; },
      });
      if (stage !== 'write') {
        write.resolve({ item });
        await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
      }
      if (stage === 'callback') {
        reload.resolve(setup);
        // Flush promise continuations, without any browser or real network.
        for (let i = 0; i < 8; i++) await Promise.resolve();
        assert.equal(callbackCalls, 1);
      }
      current = { ...captured, ...change };
      write.resolve({ item }); reload.resolve(setup); callback.resolve();
      assert.equal(await saving, null, `${stage}: ${Object.keys(change)[0]}`);
      if (stage === 'write') assert.deepEqual(calls, ['write']);
      if (stage !== 'callback') assert.equal(callbackCalls, 0);
    }
  }
  const response = deferred<SubscriberSetupDTO>();
  const loadApi: Requester = async <T,>() => (await response.promise) as T;
  const loadScope = scopeFor(loadApi);
  let liveScope = loadScope;
  let applied: SubscriberSetupDTO | null = null;
  const loading = loadSubscriberSetup(loadApi, loadScope.storeId).then(data => {
    if (isCurrentSubscriberSetupOperation(loadScope, liveScope)) applied = data;
  });
  liveScope = { ...loadScope, generation: 2 }; response.resolve(setup); await loading;
  assert.equal(applied, null);
});

test('409 never retries or refreshes blindly; mismatched store/live gates fail closed and source avoids native APIs', async () => {
  let calls = 0, changes = 0;
  const api: Requester = async () => { calls++; throw new ApiError(409, 'version_conflict', 'Changed elsewhere'); };
  const scope = scopeFor(api);
  await assert.rejects(saveSubscriberSetupGuarded({ scope, current: () => scope, draft, products, selected: { id: item.id, version: 3 }, onChanged: () => { changes++; } }), error => error instanceof ApiError && error.status === 409);
  assert.equal(calls, 1); assert.equal(changes, 0);
  for (const failure of [new ApiError(0, 'server_unavailable', 'Lost response'), new ApiError(201, 'invalid_response', 'Unreadable response'),
    new ApiError(503, 'request_failed', 'Uncertain server result'), new Error('Unknown request failure')]) {
    let writes = 0;
    const requester: Requester = async () => { writes++; throw failure; };
    const captured = scopeFor(requester);
    await assert.rejects(saveSubscriberSetupGuarded({ scope: captured, current: () => captured, draft, products, selected: null,
      onChanged: () => { throw new Error('No callback after an uncertain write'); },
    }), error => error instanceof SubscriberSetupReloadRequiredError && /outcome is uncertain/.test(error.message));
    assert.equal(writes, 1);
  }
  const rejected = new ApiError(400, 'invalid_input', 'Definitive validation rejection');
  const rejectApi: Requester = async () => { throw rejected; };
  const rejectedScope = scopeFor(rejectApi);
  await assert.rejects(saveSubscriberSetupGuarded({ scope: rejectedScope, current: () => rejectedScope, draft, products, selected: null,
    onChanged: () => {},
  }), error => error === rejected);
  for (const failedStage of ['reload', 'callback'] as const) {
    let writes = 0;
    const requester: Requester = async <T,>(path: string, options?: unknown) => {
      if (options) { writes++; return { item } as T; }
      if (failedStage === 'reload') throw new Error('Synthetic DB read failure');
      return setup as T;
    };
    const captured = scopeFor(requester);
    await assert.rejects(saveSubscriberSetupGuarded({ scope: captured, current: () => captured, draft, products, selected: null,
      onChanged: () => { throw new Error('Synthetic dashboard refresh failure'); },
    }), error => error instanceof SubscriberSetupReloadRequiredError && /offer was saved/.test(error.message));
    assert.equal(writes, 1);
  }
  for (const invalid of [{ ...setup, storeId: 'wrong-store' }, { ...setup, liveEnrollment: true }, { ...setup, whop: { ...setup.whop, readyForSubscriptions: true } }]) {
    const requester: Requester = async <T,>() => invalid as T;
    await assert.rejects(loadSubscriberSetup(requester, setup.storeId), /draft-only recipe/);
  }
  const source = await readFile(new URL('../src/pages/SubscriptionSetup.tsx', import.meta.url), 'utf8');
  assert.match(source, /binding.current = \{ storeId, csrf, api \}/);
  assert.match(source, /if \(!data \|\| !current\(scope\)\) return/);
  assert.match(source, /setConflict\(err instanceof ApiError && err.status === 409\)/);
  assert.doesNotMatch(source, /window\.|document\.|localStorage|sessionStorage|fetch\(|XMLHttpRequest|\.confirm\(|method: 'DELETE'/);
});
