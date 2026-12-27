import * as React from 'react';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Requester } from '../src/lib/api';
import { storePath } from '../src/lib/api';
import { canConnectShopify, canSyncShopify, isCurrentShopifyOperation, shopifyAuthorizationCredentials, shopifyCredentialPair, startShopifyAuthorization } from '../src/lib/shopify';
import type { ShopifyAppCredentials, ShopifyOperationScope, ShopifyView } from '../src/lib/shopify';
import { ShopifyPanel } from '../src/pages/Shopify';
import type { ShopifyStatus } from '../src/types';
import { ShopifyWalkthroughDialog } from '../src/components/ShopifySetupWalkthrough';
import { shopifyWalkthroughSteps } from '../src/lib/shopify-walkthrough';

// Synthetic fixtures only. No browser, network, provider, storage or account access.
const store = { id: 'merchant-app-fixture', shopDomain: 'merchant-app-fixture.myshopify.com' };
const origin = 'https://mulch-fixture.onrender.com';
const app: NonNullable<ShopifyStatus['merchantApp']> = {
  enabled: true, ready: true, saved: false, applicationUrl: origin,
  callbackUrl: `${origin}/api/shopify/callback`, scopes: ['read_products', 'read_orders'],
};
const status: ShopifyStatus = {
  configured: true, connected: false, status: 'unconnected', shopDomain: store.shopDomain,
  apiVersion: '2026-10', scopes: ['read_products', 'read_orders'], orderWindowDays: 60,
  merchantApp: app, sync: { state: 'idle', lastSyncedAt: null, products: 0, orders: 0 },
};
const blank: ShopifyAppCredentials = { clientId: '', clientSecret: '' };
const pair: ShopifyAppCredentials = { clientId: 'fixture-public-client', clientSecret: 'SYNTHETIC_SECRET_NOT_A_REAL_KEY' };
const render = (current: ShopifyStatus, fields: ShopifyAppCredentials = blank, credentialsOpen = true) => {
  const view: ShopifyView = { status: current, products: null, orders: null, productsError: '', ordersError: '' };
  return renderToStaticMarkup(<ShopifyPanel shopDomain={store.shopDomain} view={view} credentialsOpen={credentialsOpen} {...fields} />);
};
const renderGuide = (current: ShopifyStatus) => {
  const steps = shopifyWalkthroughSteps(current.merchantApp ?? null);
  return steps.map((_, index) => renderToStaticMarkup(<ShopifyWalkthroughDialog app={current.merchantApp ?? null} status={current} shopDomain={store.shopDomain} steps={steps} index={index} onClose={() => {}} onStep={() => {}} onAction={() => {}} />)).join('');
};
const renderWithDefaultCredentialsEditor = (current: ShopifyStatus, fields: ShopifyAppCredentials = blank) => {
  const view: ShopifyView = { status: current, products: null, orders: null, productsError: '', ordersError: '' };
  return renderToStaticMarkup(<ShopifyPanel shopDomain={store.shopDomain} view={view} {...fields} />);
};
const saved = { ...status, merchantApp: { ...app, saved: true, clientId: 'SAVED_PUBLIC_CLIENT_ID' } };
function oauthUrl(domain = store.shopDomain): string {
  return `https://${domain}/admin/oauth/authorize?${new URLSearchParams({
    client_id: pair.clientId, state: 'fixture-one-use-state', redirect_uri: app.callbackUrl, scope: 'read_products,read_orders',
  })}`;
}
function recordingApi(calls: { path: string; options: unknown }[]): Requester {
  return async <T,>(path: string, options?: unknown): Promise<T> => {
    calls.push({ path, options });
    return { url: oauthUrl(), state: 'authorization_pending' } as T;
  };
}

test('merchant guide follows the store-created, released, nonembedded app model with only current read scopes', () => {
  const html = renderGuide(status);
  for (const text of ['Dev Dashboard', 'Create app → Start from Dev Dashboard', 'Mulch Dashboard Sync', 'Create a version',
    'Embedded app OFF', 'read_products', 'read_orders', '2026-10', 'Release', 'Approve Shopify OAuth', 'in this tab']) {
    assert.ok(html.includes(text), text);
  }
  assert.match(html, /confirm it belongs to this store’s organization/);
  assert.match(html, /does not automatically install storefront scripts, write production orders or activate customer payments/);
  assert.match(html, /Existing working connections without read_all_orders remain valid/);
  assert.doesNotMatch(html, /write_orders|read_customers|write_products|target="_blank"/);
});

test('onboarding requires the selected store’s dedicated app without reusing checkout or sandbox credentials', () => {
  const html = render(status) + renderGuide(status);
  for (const text of ['Confirm your selected store', 'Do not reuse a checkout, sandbox or shared app',
    'Leave existing checkout and sandbox apps unchanged', 'credentials from another store',
    'Approve Shopify OAuth for this same store', 'no optional scopes', 'not your Mulch email']) {
    assert.ok(html.includes(text), text);
  }
  assert.ok(!html.includes('mulch-integration-test.myshopify.com'), 'The guide is not pinned to the operator’s test store');
});

test('server-reported incompatible app scopes offer fresh authorization without altering an existing sandbox app', () => {
  const current = { ...status, status: 'reauthorization_required', sync: { ...status.sync, state: 'error', message: 'Shopify must grant exactly read_products and read_orders.' } };
  const html = render(current);
  assert.match(html, /This app does not match the required read-only permissions/);
  assert.match(html, /Update this same dedicated app with the displayed requested scopes and reconnect using its saved credentials/);
  assert.match(html, /Do not remove permissions from an existing checkout or sandbox app/);
  assert.doesNotMatch(render(status), /This app does not match the required read-only permissions/);
  assert.equal(canConnectShopify(current, store.shopDomain, blank), false);
  assert.equal(canConnectShopify(current, store.shopDomain, pair), true);
});

test('guide offers exact server-provided application/callback values and a read-only bound domain', () => {
  const html = render(status) + renderGuide(status);
  assert.match(html, /<input[^>]*readOnly=""[^>]*value="https:\/\/mulch-fixture\.onrender\.com"/);
  assert.match(html, /<input[^>]*readOnly=""[^>]*value="https:\/\/mulch-fixture\.onrender\.com\/api\/shopify\/callback"/);
  assert.match(html, /<input[^>]*readOnly=""[^>]*value="merchant-app-fixture\.myshopify\.com"/);
  assert.doesNotMatch(html, /Select and copy exactly|not login credentials/);
  assert.match(html, /Initial unused-store typo recovery is a separate action/);
  const alternate = renderGuide({ ...status, merchantApp: { ...app, applicationUrl: 'https://trusted-fixture.example.test', callbackUrl: 'https://trusted-fixture.example.test/api/shopify/callback' } });
  assert.ok(alternate.includes('value="https://trusted-fixture.example.test"'));
  assert.ok(alternate.includes('value="https://trusted-fixture.example.test/api/shopify/callback"'));
  assert.ok(!alternate.includes(origin), 'Do not construct URLs from an assumed host');
});

test('credentials use a password field and POST-only native form fallback, with both required initially', () => {
  const html = render(status);
  assert.match(html, /<form(?=[^>]*method="post")(?=[^>]*autoComplete="off")[^>]*>/);
  assert.match(html, /<input(?=[^>]*name="mulch-shopify-app-public-id")(?=[^>]*required="")(?=[^>]*value="")[^>]*>/);
  assert.match(html, /<input(?=[^>]*name="mulch-shopify-app-private-key")(?=[^>]*type="password")(?=[^>]*autoComplete="new-password")(?=[^>]*data-1p-ignore="true")(?=[^>]*data-lpignore="true")(?=[^>]*data-bwignore="true")(?=[^>]*required="")(?=[^>]*value="")[^>]*>/);
  assert.match(html, /<input(?=[^>]*name="mulch-shopify-app-public-id")(?=[^>]*autoComplete="off")(?=[^>]*data-1p-ignore="true")(?=[^>]*data-lpignore="true")(?=[^>]*data-bwignore="true")[^>]*>/);
  assert.match(html, /first connection requires both/);
  assert.match(html, /disabled=""[^>]*>Connect Shopify/);
  assert.equal(canConnectShopify(status, store.shopDomain, blank), false);
  assert.equal(canConnectShopify(status, store.shopDomain, pair), true);
  assert.doesNotMatch(render(status, pair), /disabled=""[^>]*>Connect Shopify/);
});

test('credential fields are unmounted by default for first and saved connections, while the explicit editor exposes autofill-safe hints', () => {
  const first = renderWithDefaultCredentialsEditor(status);
  const existing = renderWithDefaultCredentialsEditor(saved);
  for (const html of [first, existing]) {
    assert.doesNotMatch(html, /name="mulch-shopify-app-public-id"|name="mulch-shopify-app-private-key"/);
  }
  assert.match(first, /Enter app credentials/);
  assert.match(existing, /Replace app credentials/);
  const opened = render(status, blank, true);
  assert.match(opened, /name="mulch-shopify-app-public-id"/);
  assert.match(opened, /name="mulch-shopify-app-private-key"/);
  assert.match(opened, /Cancel credential entry/);
  assert.match(opened, /autoComplete="off"/);
  assert.match(opened, /autoComplete="new-password"/);
  assert.match(opened, /data-1p-ignore="true"/);
  assert.match(opened, /data-lpignore="true"/);
  assert.match(opened, /data-bwignore="true"/);
});

test('saved blank reconnect remains enabled without mounting credential fields', () => {
  const connected = { ...saved, connected: true, status: 'connected' };
  const html = render(connected, blank, false);
  assert.doesNotMatch(html, /name="mulch-shopify-app-public-id"|name="mulch-shopify-app-private-key"/);
  assert.match(html, /Reconnect Shopify/);
  assert.doesNotMatch(html, /disabled=""[^>]*>Reconnect Shopify/);
  assert.equal(canConnectShopify(connected, store.shopDomain, blank), true);
});

test('only explicit enabled=true selects merchant-app mode; absent/disabled status keeps the legacy TEST connector', () => {
  const { merchantApp: _app, ...legacy } = status;
  for (const current of [legacy, { ...status, merchantApp: { ...app, enabled: false, ready: false } }]) {
    const html = render(current);
    assert.doesNotMatch(html, /Create this store’s Shopify app|name="mulch-shopify-app-public-id"|name="mulch-shopify-app-private-key"|migration readiness/);
    assert.doesNotMatch(html, /disabled=""[^>]*>Connect Shopify/);
    assert.equal(canConnectShopify(current, store.shopDomain, blank), true);
    assert.equal(shopifyAuthorizationCredentials(current, store.shopDomain, pair), undefined);
  }
});

test('missing infrastructure/migration readiness blocks connect, credential entry and sync even if configured=true', () => {
  const unavailable = { ...status, connected: true, status: 'connected', merchantApp: { ...app, ready: false } };
  const html = render(unavailable, pair);
  assert.match(html, /server has not confirmed required credential infrastructure and database migration readiness/);
  assert.match(html, /Credentials cannot be submitted/);
  assert.match(html, /<input(?=[^>]*name="mulch-shopify-app-private-key")(?=[^>]*disabled="")[^>]*>/);
  assert.match(html, /disabled=""[^>]*>Reconnect Shopify/);
  assert.match(html, /disabled=""[^>]*>Sync now/);
  assert.equal(canConnectShopify(unavailable, store.shopDomain, pair), false);
  assert.equal(canSyncShopify(unavailable), false);
  assert.throws(() => shopifyAuthorizationCredentials(unavailable, store.shopDomain, pair), /infrastructure and database migration readiness/);
});

test('saved public client ID is display-only, blank reconnect reuses it, and replacement needs both fields', () => {
  const html = render(saved);
  assert.match(html, /Saved app Client ID \(public\)/);
  assert.match(html, /SAVED_PUBLIC_CLIENT_ID/);
  assert.match(html, /name="mulch-shopify-app-public-id"[^>]*value=""/);
  assert.match(html, /name="mulch-shopify-app-private-key"[^>]*value=""/);
  assert.doesNotMatch(html, /value="SAVED_PUBLIC_CLIENT_ID"|disabled=""[^>]*>Connect Shopify/);
  assert.match(html, /leaving both credential fields blank/);
  assert.match(html, /To replace credentials, enter both fields/);
  assert.equal(shopifyAuthorizationCredentials(saved, store.shopDomain, blank), undefined);
  assert.deepEqual(shopifyAuthorizationCredentials(saved, store.shopDomain, pair), pair);
  assert.equal(canConnectShopify(saved, store.shopDomain, { clientId: saved.merchantApp.clientId, clientSecret: '' }), false);
});

test('connected exact read-only scopes are valid and do not show stale authorization or failed-sync warnings', () => {
  const current = {
    ...status,
    connected: true,
    status: 'connected' as const,
    scopes: ['read_products', 'read_orders'],
    sync: { ...status.sync, state: 'error' as const, message: 'Shopify must grant exactly read_products and read_orders.' },
  };
  const html = render(current, blank, false);
  assert.match(html, /Awaiting sync/);
  assert.match(html, /Read-only authorization is valid/);
  assert.doesNotMatch(html, /This app does not match the required read-only permissions|Shopify must grant exactly read_products and read_orders\.|Sync failed/);
});

test('connected malformed scopes keep the mismatch warning, while unrelated sync errors remain visible', () => {
  const malformed = {
    ...status,
    connected: true,
    status: 'connected' as const,
    scopes: ['read_products'],
    sync: { ...status.sync, state: 'error' as const, message: 'Shopify must grant exactly read_products and read_orders.' },
  };
  const mismatchHtml = render(malformed, blank, false);
  assert.match(mismatchHtml, /This app does not match the required read-only permissions/);
  assert.match(mismatchHtml, /Shopify must grant exactly read_products and read_orders\./);
  const unrelatedHtml = render({
    ...malformed,
    scopes: ['read_products', 'read_orders'],
    sync: { ...malformed.sync, message: 'Unexpected sync failure.' },
  }, blank, false);
  assert.match(unrelatedHtml, /Unexpected sync failure\./);
});

test('credential pair validation rejects every half-pair and allows blank reuse only when saved', () => {
  for (const fields of [blank, { clientId: ' ', clientSecret: ' ' }, { ...pair, clientSecret: '' }, { ...pair, clientId: '' }]) {
    assert.throws(() => shopifyCredentialPair(fields), /both/);
  }
  for (const fields of [{ ...pair, clientSecret: '' }, { ...pair, clientSecret: ' ' }, { ...pair, clientId: '' }]) {
    assert.throws(() => shopifyCredentialPair(fields, true), /both/);
    assert.equal(canConnectShopify(saved, store.shopDomain, fields), false);
  }
  assert.equal(shopifyCredentialPair(blank, true), undefined);
  assert.equal(shopifyCredentialPair({ clientId: ' ', clientSecret: ' ' }, true), undefined);
  assert.deepEqual(shopifyCredentialPair({ clientId: ` ${pair.clientId} `, clientSecret: pair.clientSecret }), pair);
  assert.equal(canConnectShopify(saved, store.shopDomain, blank, true), false);
  assert.equal(canConnectShopify({ ...saved, status: 'redacted' }, store.shopDomain, blank), false);
});

test('duplicated Client ID in the secret field blocks submission with a visible corrective warning', async () => {
  const fields = { clientId: pair.clientId, clientSecret: pair.clientId };
  assert.throws(() => shopifyCredentialPair(fields), /Client Secret must be different from the Client ID/);
  assert.throws(() => shopifyCredentialPair({ ...fields, clientId: ` ${fields.clientId} ` }), /must be different/);
  assert.equal(canConnectShopify(status, store.shopDomain, fields), false);
  assert.equal(canConnectShopify(saved, store.shopDomain, fields), false);
  const calls: { path: string; options: unknown }[] = [];
  await assert.rejects(startShopifyAuthorization(recordingApi(calls), store, 'fixture-csrf', origin, fields), /must be different/);
  assert.equal(calls.length, 0);
  const html = render(status, fields);
  assert.match(html, /Client Secret must be different from the Client ID/);
  assert.match(html, /aria-invalid="true"/);
  assert.match(html, /disabled=""[^>]*>Connect Shopify/);
  assert.doesNotMatch(render(status, pair), /Client Secret must be different from the Client ID/);
});

test('typed credentials travel only in the bound-store CSRF POST body; four-argument and blank reuse callers are unchanged', async () => {
  const path = storePath(store.id, 'connections/shopify');
  for (const credentials of [pair, undefined, blank]) {
    const calls: { path: string; options: unknown }[] = [];
    const url = await startShopifyAuthorization(recordingApi(calls), store, 'fixture-csrf', origin, credentials);
    assert.deepEqual(calls, [{ path, options: { method: 'POST', csrf: 'fixture-csrf', body: { shopDomain: store.shopDomain, ...(credentials === pair ? pair : {}) } } }]);
    assert.ok(!calls[0].path.includes(pair.clientId) && !calls[0].path.includes(pair.clientSecret));
    assert.ok(!url.includes(pair.clientSecret), 'The public OAuth client_id is expected; a Client Secret is never a URL field');
    assert.equal(url, oauthUrl());
  }
  const calls: { path: string; options: unknown }[] = [];
  for (const credentials of [{ ...pair, clientSecret: '' }, { ...pair, clientId: '' }]) {
    await assert.rejects(startShopifyAuthorization(recordingApi(calls), store, 'fixture-csrf', origin, credentials), /both/);
  }
  assert.equal(calls.length, 0, 'Partial credentials must not start a request');
});

test('a mismatched server binding fails closed before preparing credentials or starting a request', () => {
  const foreign = { ...status, shopDomain: 'foreign-fixture.myshopify.com' };
  assert.equal(canConnectShopify(foreign, store.shopDomain, pair), false);
  assert.throws(() => shopifyAuthorizationCredentials(foreign, store.shopDomain, pair), /selected store/);
});

test('authorization captures its original domain even if the caller mutates a store while the request is pending', async () => {
  const selected = { ...store };
  let finish!: (value: unknown) => void;
  const response = new Promise<unknown>(resolve => { finish = resolve; });
  const calls: { path: string; options: unknown }[] = [];
  const api: Requester = async <T,>(path: string, options?: unknown): Promise<T> => { calls.push({ path, options }); return await response as T; };
  const request = startShopifyAuthorization(api, selected, 'fixture-csrf', origin, pair);
  selected.id = 'different-store'; selected.shopDomain = 'different-store.myshopify.com';
  finish({ url: oauthUrl(selected.shopDomain), state: 'authorization_pending' });
  await assert.rejects(request, /No redirect was opened/);
  assert.equal(calls[0].path, storePath(store.id, 'connections/shopify'));
  assert.deepEqual((calls[0].options as { body: unknown }).body, { shopDomain: store.shopDomain, ...pair });
});

test('late OAuth response cannot pass the same store/session operation guard after replacement, supersession or unmount', async () => {
  const captured: ShopifyOperationScope = { version: 1, active: true, pending: true };
  let current = captured;
  const version = captured.version;
  const isCurrent = () => isCurrentShopifyOperation(current, captured, version);
  assert.equal(isCurrent(), true);
  let finish!: (value: unknown) => void;
  const response = new Promise<unknown>(resolve => { finish = resolve; });
  const api: Requester = async <T,>(): Promise<T> => await response as T;
  const request = startShopifyAuthorization(api, store, 'fixture-csrf', origin, pair);
  current = { version: 1, active: true, pending: false }; // New store/session identity, even with an equal version.
  finish({ url: oauthUrl(), state: 'authorization_pending' });
  assert.equal(await request, oauthUrl());
  assert.equal(isCurrent(), false, 'A validated old URL still must not redirect the new store');
  current = captured; captured.version++;
  assert.equal(isCurrent(), false, 'A superseded request must not update UI or redirect');
  captured.version = version; captured.active = false;
  assert.equal(isCurrent(), false, 'An unmounted screen must not redirect');
});

test('server-supplied secrets are never rendered/refilled, and source clears request-only draft state without storage', async () => {
  const contaminated = { ...saved, merchantApp: { ...saved.merchantApp, clientSecret: 'SERVER_SECRET_MUST_NOT_REFILL', encryptedSecret: 'SERVER_CIPHERTEXT' } };
  const html = render(contaminated);
  assert.doesNotMatch(html, /SERVER_SECRET_MUST_NOT_REFILL|SERVER_CIPHERTEXT/);
  assert.match(html, /name="mulch-shopify-app-private-key"[^>]*value=""/);
  const screen = await readFile(new URL('../src/pages/Shopify.tsx', import.meta.url), 'utf8');
  const helper = await readFile(new URL('../src/lib/shopify.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(screen + helper, /localStorage|sessionStorage|console\.|VITE_.*(?:SECRET|TOKEN)/);
  assert.doesNotMatch(screen, /app\.clientSecret|merchantApp\.clientSecret/);
  assert.match(screen, /const submitted = \{ \.\.\.fields \};[\s\S]*?setDraft\(null\);[\s\S]*?await startShopifyAuthorization/);
  assert.match(screen, /captured\.active = true; setDraft\(null\)/);
  assert.match(screen, /return \(\) => \{ captured\.active = false;[\s\S]*?setDraft\(null\)/);
  assert.match(screen, /draft\?\.scope === scope\.current \? draft\.fields : \{ clientId: '', clientSecret: '' \}/);
  assert.match(screen, /if \(!isCurrent\(\)\) return;[\s\S]*?window\.location\.assign\(url\)/);
  assert.match(screen, /submitted\.clientId = ''; submitted\.clientSecret = ''/);
});
