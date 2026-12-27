import * as React from 'react';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { renderToStaticMarkup } from 'react-dom/server';
import { ShopifySetupWalkthrough, ShopifyWalkthroughDialog } from '../src/components/ShopifySetupWalkthrough';
import type { ShopifyWizardControls } from '../src/components/ShopifySetupWalkthrough';
import { shopifyWalkthroughSteps, shopifyWizardPages, shopifyWizardPageIndex, shopifyWizardOpenRequested, shopifyWizardResumeIndex, shopifyWizardStepId, walkthroughVerified, walkthroughStorageKey, readWalkthroughProgress, writeWalkthroughProgress } from '../src/lib/shopify-walkthrough';
import type { ShopifyStatus } from '../src/types';

// Fixture-only model and SSR checks. No browser, provider, API or real credentials are used.
const app: NonNullable<ShopifyStatus['merchantApp']> = { enabled: true, ready: true, saved: false,
  applicationUrl: 'https://wizard.example.test', callbackUrl: 'https://wizard.example.test/api/shopify/callback', scopes: ['read_products', 'read_orders'] };
const shopDomain = 'wizard-fixture.myshopify.com';
const storeId = '123e4567-e89b-42d3-a456-426614174000';
const status = (overrides: Partial<ShopifyStatus> = {}): ShopifyStatus => ({ configured: true, connected: true,
  status: 'connected', shopDomain, apiVersion: '2026-10', scopes: [...app.scopes], merchantApp: { ...app }, orderWindowDays: 60,
  sync: { state: 'idle', lastSyncedAt: null, products: 0, orders: 0 }, ...overrides });
const pages = shopifyWizardPages(app), steps = shopifyWalkthroughSteps(app);
const groups = [
  ['confirm-store', 'dedicated-app', 'app-version', 'app-urls', 'release-app', 'customer-data-access', 'app-credentials', 'connect-shopify',
    'download-connector', 'duplicate-theme', 'copy-connector-files', 'replace-checkout-controls', 'remove-alternate-checkouts', 'preview-handoff'],
  ['sync-snapshots'], ['fee-policy', 'connect-payments', 'refresh-payments'], ['review-store'],
  ['authorized-payment-tests', 'publish-after-approval'],
];
const primaryIds = ['configure-app', 'sync-snapshots', 'connect-payments', 'review-store', 'publish-after-approval'];
const text = (html: string) => html.replace(/<[^>]*>/g, '').replaceAll('&#x27;', "'").replaceAll('&amp;', '&').replaceAll('&gt;', '>').replaceAll('&lt;', '<');
function render(index: number, current: ShopifyStatus | null = status(), controls: ShopifyWizardControls = {}) {
  const currentApp = current?.merchantApp ?? null;
  return renderToStaticMarkup(<ShopifyWalkthroughDialog app={currentApp} status={current} shopDomain={shopDomain}
    storeId={storeId} steps={shopifyWalkthroughSteps(currentApp)} pages={shopifyWizardPages(currentApp)} index={index}
    onClose={() => {}} onStep={() => {}} onAction={() => {}} {...controls} />);
}
function withoutDetails(html: string) {
  let result = '', cursor = 0, depth = 0;
  for (const match of html.matchAll(/<\/?details\b[^>]*>/g)) {
    if (depth === 0) result += html.slice(cursor, match.index);
    depth += match[0].startsWith('</') ? -1 : 1;
    cursor = match.index! + match[0].length;
  }
  if (depth === 0) result += html.slice(cursor);
  return result;
}
function taskReferences(html: string) {
  const index = html.search(/<details\b[^>]*class="[^"]*walkthrough-task-references/);
  assert.ok(index >= 0, 'legacy task references are present and collapsed');
  return html.slice(index);
}
function memoryStorage() {
  const values = new Map<string, string>();
  return { values, getItem(key: string) { return values.get(key) ?? null; }, setItem(key: string, value: string) { values.set(key, value); } };
}
const key = walkthroughStorageKey('wizard-store-a', shopDomain);
const primaryCopy = (index: number) => [...(pages[index].steps ?? []), ...(pages[index].sections ?? []).flatMap(section => section.steps)].join(' ');

test('five stable primary pages group all 21 legacy task IDs exactly once', () => {
  assert.equal(steps.length, 21);
  assert.equal(pages.length, 5);
  assert.deepEqual(pages.map(page => page.id), primaryIds);
  assert.deepEqual(pages.map(page => page.tasks.map(task => task.id)), groups);
  assert.equal(new Set(pages.map(page => page.stage)).size, 5);
  const tasks = pages.flatMap(page => page.tasks);
  assert.equal(tasks.length, steps.length);
  assert.equal(new Set(tasks.map(task => task.id)).size, 21);
  for (const old of steps) assert.deepEqual(tasks.find(task => task.id === old.id), old);
  for (const [index, page] of pages.entries()) {
    assert.ok(page.title && page.paragraphs.length === 0);
    assert.equal(page.tip, undefined);
    assert.equal(page.fields, undefined, 'copy fields belong to the configuration section, not the page');
    if (index > 0) assert.ok(page.steps && page.steps.length > 0 && page.steps.length <= 8);
    assert.doesNotMatch(primaryCopy(index), /\bfor you\b|\bwe\b|\bI\b|Mulch never|This guide|Reading this|does not prove|does not deploy|is not (?:approval|payment|verification)|no automatic/i, page.id);
  }
  assert.doesNotMatch(JSON.stringify(pages), /https?:\/\/|clientSecret|encryptedSecret|completedTasks/);
});

test('first page orders app configuration and early protected-data request, connection, then single-line checkout script', () => {
  assert.deepEqual(pages[0].steps, []);
  assert.deepEqual(pages[0].sections?.map(section => section.id), ['app-configuration', 'shopify-connection', 'storefront-connector']);
  const [configuration, connection, storefront] = pages[0].sections!;
  assert.deepEqual(configuration.fields, ['applicationUrl', 'callbackUrl', 'scopes']);
  assert.equal(connection.fields, undefined);
  assert.deepEqual(storefront.fields, ['checkoutScript']);
  assert.match(configuration.steps.join(' '), /Dev Dashboard → Apps → same app → Settings → Access requests → Protected customer data access → Manage/);
  assert.match(configuration.steps.join(' '), /select Customer data.*Select Request access once/);
  assert.match(configuration.steps.join(' '), /Full paid-order writeback separately needs approved Customer data, Name, Address and Email, not Phone/);
  assert.match(connection.steps.join(' '), /same app.*Settings → Credentials.*distinct Client ID and Client Secret/);
  assert.match(connection.steps.join(' '), /Shopify access for this store in this same tab.*Refresh status below/);
  const instructions = storefront.steps.join(' ');
  assert.match(storefront.steps[0], /Copy the checkout script below/);
  for (const phrase of ['Copy the checkout script below', 'duplicate your live theme', 'Keep the copy unpublished',
    'Edit code → Layout → theme.liquid', 'right before </head>', 'select Save',
    'Do not enter payment details or submit a payment']) assert.ok(instructions.includes(phrase), phrase);
  assert.doesNotMatch(instructions, /ZIP|Node\.js|shopify app|CLI|extensions\/|Client Secret|App Store|automatically|assets\/|snippets\/|render ['"]|Cart checkout guard/);
});

test('new and saved app setup retains the same dedicated merchant app and never serializes public ID or secret values', () => {
  assert.match(primaryCopy(0), /select Create app → Start from Dev Dashboard\. Name it Mulch Dashboard Sync/);
  const saved = shopifyWizardPages({ ...app, saved: true, clientId: 'PUBLIC_ID_NOT_IN_GUIDE' });
  const configuration = saved[0].sections![0].steps.join(' '), connection = saved[0].sections![1].steps.join(' ');
  assert.match(configuration, /Open the same Mulch Dashboard Sync app in Dev Dashboard/);
  assert.doesNotMatch(configuration, /Create app/);
  assert.match(connection, /Connect Shopify or Reconnect Shopify below.*Leave both credential fields blank to reuse the saved app/);
  assert.doesNotMatch(connection, /copy the.*Client Secret/i);
  assert.doesNotMatch(JSON.stringify(saved), /PUBLIC_ID_NOT_IN_GUIDE|clientSecret/);
});

test('null-app legacy mode keeps five pages and all 15 tasks without a Dev Dashboard section or invented credentials', () => {
  const legacy = shopifyWizardPages(null), legacySteps = shopifyWalkthroughSteps(null);
  assert.deepEqual(legacy.map(page => page.id), primaryIds);
  assert.deepEqual(legacy[0].sections?.map(section => section.id), ['shopify-connection', 'storefront-connector']);
  assert.deepEqual(legacy[0].tasks.map(task => task.id), ['confirm-store', 'connect-shopify', 'download-connector', 'duplicate-theme',
    'copy-connector-files', 'replace-checkout-controls', 'remove-alternate-checkouts', 'preview-handoff']);
  assert.deepEqual(legacy[1].tasks.map(task => task.id), ['sync-snapshots']);
  const tasks = legacy.flatMap(page => page.tasks);
  assert.equal(tasks.length, 15);
  assert.equal(new Set(tasks.map(task => task.id)).size, 15);
  assert.deepEqual(tasks.map(task => task.id).sort(), legacySteps.map(task => task.id).sort());
  assert.doesNotMatch(JSON.stringify(legacy.slice(0, 2)), /Dev Dashboard|Settings → Credentials|Settings > Credentials|Create a version|Level 1|YOUR_CLIENT_ID|shopify app deploy/);
  assert.equal(legacy[0].sections![0].fields, undefined);
  assert.deepEqual(legacy[0].sections![1].fields, ['checkoutScript']);
  const html = render(0, status({ merchantApp: undefined }), { connectionContent: <form id="shopify-connection"><button>Connect Shopify</button></form> });
  assert.match(html, /<form id="shopify-connection"/);
  assert.doesNotMatch(html, /Copy App URL|Copy Callback|Client Secret|Dev Dashboard/);
});

test('every legacy task ID restores exactly to its new page, including old configure/connect/install positions', () => {
  for (let index = 0; index < pages.length; index++) {
    for (const oldId of groups[index]) {
      const storage = memoryStorage();
      assert.equal(writeWalkthroughProgress(storage, key, oldId, true, steps), true);
      const restored = readWalkthroughProgress(storage, key, steps);
      assert.equal(shopifyWizardPageIndex(pages, restored?.stepId), index);
      for (const current of [null, status(), status({ sync: { ...status().sync, state: 'completed', lastSyncedAt: '2026-12-22T00:00:00Z' } })]) {
        assert.equal(shopifyWizardResumeIndex(pages, current, shopDomain, restored), index);
      }
      assert.equal(shopifyWizardStepId(pages, index, oldId), oldId);
    }
    assert.equal(shopifyWizardPageIndex(pages, primaryIds[index]), index);
    const oldId = shopifyWizardStepId(pages, index);
    assert.ok(oldId && steps.some(step => step.id === oldId));
    const storage = memoryStorage();
    assert.equal(writeWalkthroughProgress(storage, key, oldId, false, steps), true);
    assert.deepEqual(Object.keys(JSON.parse(storage.values.get(key)!)).sort(), ['open', 'stepId', 'version']);
  }
  assert.equal(shopifyWizardPageIndex(pages, 'connect-shopify'), 0);
  assert.equal(shopifyWizardPageIndex(pages, 'install-storefront'), 0);
  assert.equal(shopifyWizardStepId(pages, 0), 'confirm-store');
  assert.equal(shopifyWizardStepId(pages, 2, 'app-urls'), 'connect-payments');
  assert.equal(shopifyWizardPageIndex(pages, 'unknown'), -1);
  for (const value of [-1, 5, NaN, Infinity, 0.5]) assert.equal(shopifyWizardStepId(pages, value), null);
  assert.equal(shopifyWizardPageIndex(pages, null), -1);
});

test('a merchant app never auto-skips initial storefront setup solely from connection or sync evidence', () => {
  const complete = status({ sync: { state: 'completed', lastSyncedAt: '2026-12-22T00:00:00Z', products: 0, orders: 0, truncated: false } });
  for (const current of [null, status(), complete, status({ merchantApp: { ...app, saved: true } }),
    status({ configured: false, connected: false, status: 'authorization_pending', scopes: [] })]) {
    assert.equal(shopifyWizardResumeIndex(pages, current, shopDomain), 0);
  }
  assert.equal(shopifyWizardResumeIndex(pages, complete, 'different-store.myshopify.com'), 0);
  assert.equal(walkthroughVerified(pages[0], complete), true, 'connection evidence is connection only, not embed installation');
  assert.equal(walkthroughVerified(pages[1], complete), true);
  for (const stepId of groups[0]) {
    assert.equal(shopifyWizardResumeIndex(pages, complete, shopDomain, { version: 1, stepId, open: true }), 0);
  }
});

test('null-app mode may safely skip verified connection and sync only when no exact reading position is stored', () => {
  const legacy = shopifyWizardPages(null), current = status({ merchantApp: undefined });
  const complete = { ...current, sync: { ...current.sync, state: 'completed', lastSyncedAt: '2026-12-22T00:00:00Z' } };
  assert.equal(shopifyWizardResumeIndex(legacy, null, shopDomain), 0);
  assert.equal(shopifyWizardResumeIndex(legacy, current, shopDomain), 1);
  assert.equal(shopifyWizardResumeIndex(legacy, complete, shopDomain), 2);
  assert.equal(shopifyWizardResumeIndex(legacy, complete, 'different-store.myshopify.com'), 0);
  for (const state of ['partial', 'failed', 'running', 'idle']) {
    assert.equal(shopifyWizardResumeIndex(legacy, { ...complete, sync: { ...complete.sync, state } }, shopDomain), 1);
  }
  assert.equal(shopifyWizardResumeIndex(legacy, { ...complete, sync: { ...complete.sync, truncated: true } }, shopDomain), 1);
  assert.equal(shopifyWizardResumeIndex(legacy, { ...complete, sync: { ...complete.sync, lastSyncedAt: null } }, shopDomain), 1);
  assert.equal(shopifyWizardResumeIndex(legacy, complete, shopDomain, { version: 1, stepId: 'connect-shopify', open: true }), 0);
});

test('OAuth return, reading position, download and links cannot forge installation, sync, payment or launch approval', () => {
  const storage = memoryStorage();
  writeWalkthroughProgress(storage, key, 'publish-after-approval', true, steps);
  const restored = readWalkthroughProgress(storage, key, steps)!;
  const unconnected = status({ configured: false, connected: false, status: 'authorization_pending', scopes: [] });
  assert.equal(shopifyWizardResumeIndex(pages, unconnected, shopDomain, restored), 4);
  assert.equal(walkthroughVerified(pages[0], unconnected), false);
  assert.equal(walkthroughVerified(pages[1], unconnected), false);
  for (const page of pages.slice(2)) assert.equal(walkthroughVerified(page, status()), false);
  assert.doesNotMatch(render(4, unconnected), /Server confirms|Setup complete|Payments active|type="checkbox"/);
  assert.match(text(render(4, unconnected)), /After Mulch approves, publish the copy/);
  assert.doesNotMatch(withoutDetails(render(4, unconnected)), />Connected<|>Imported<|>Not connected<|>Not imported</);
  assert.doesNotMatch(primaryCopy(4), /Turn on customer payments|Open Payments|Return to Payments/);
});

test('malformed, extra-field and foreign-store progress remains rejected by unchanged strict v1 storage', () => {
  const storage = memoryStorage();
  for (const raw of [
    '{"version":1,"stepId":"configure-app","open":true}',
    '{"version":1,"stepId":"install-storefront","open":true}',
    '{"version":1,"stepId":"sync-snapshots","open":true,"completed":true}',
    '{"version":1,"stepId":"sync-snapshots","open":true,"clientSecret":"NOT_ALLOWED"}',
    '{"version":1,"stepId":"sync-snapshots","open":true,"url":"https://example.test"}',
    '{"version":1,"version":1,"stepId":"sync-snapshots","open":true}',
    '{"version":1,"stepId":"sync-snapshots","stepId":"sync-snapshots","open":true}',
    '{"version":1,"stepId":"sync-snapshots","open":"true"}',
    '{"version":2,"stepId":"sync-snapshots","open":true}',
    ' '.repeat(513),
  ]) {
    storage.values.set(key, raw);
    assert.equal(readWalkthroughProgress(storage, key, steps), null);
  }
  writeWalkthroughProgress(storage, key, 'app-urls', true, steps);
  assert.equal(readWalkthroughProgress(storage, walkthroughStorageKey('wizard-store-b', shopDomain), steps), null);
  assert.equal(readWalkthroughProgress(storage, key, shopifyWalkthroughSteps(null)), null);
  assert.equal(writeWalkthroughProgress(storage, key, 'configure-app', true, steps), false);
  assert.equal(writeWalkthroughProgress(storage, key, 'install-storefront', true, steps), false);
});

test('primary dialog has five reading stages and collapsed contextual references without completion checks', () => {
  for (let index = 0; index < pages.length; index++) {
    const html = render(index), references = taskReferences(html);
    assert.match(html, new RegExp(`Page ${index + 1} of 5`));
    assert.match(html, /<progress max="5"/);
    assert.doesNotMatch(html, /<details[^>]* open|type="checkbox"|Setup complete/);
    if (index === 0) assert.match(withoutDetails(html), /<img src="\/onboarding\/shopify\/checkout-script-placement\.webp"/);
    else assert.doesNotMatch(html, /<img/);
    for (const task of pages[index].tasks) {
      assert.match(references, new RegExp(`data-walkthrough-task="${task.id}"`));
      for (const paragraph of task.paragraphs) assert.ok(text(references).includes(paragraph), `${task.id}: ${paragraph}`);
      if (task.tip) assert.ok(text(references).includes(task.tip), task.id);
      if (task.screenshot) {
        if (task.id === 'replace-checkout-controls') {
          assert.ok(text(withoutDetails(html)).includes(task.screenshot.caption));
          assert.doesNotMatch(references, /checkout-script-placement\.webp/);
        } else {
          assert.ok(text(references).includes(task.screenshot.caption));
          assert.match(references, /Screenshot coming soon/);
        }
      }
    }
  }
});

test('initial stage renders configuration copies and early request before connection and storefront instructions', () => {
  const primary = withoutDetails(render(0)), copy = text(primary);
  assert.match(primary, /value="https:\/\/wizard.example.test"/);
  assert.match(primary, /value="https:\/\/wizard.example.test\/api\/shopify\/callback"/);
  assert.match(primary, /value="read_products, read_orders"/);
  for (const label of ['Copy App URL', 'Copy Callback / redirect URL', 'Copy Required access scopes']) {
    assert.equal(copy.split(label).length - 1, 1, label);
  }
  assert.equal(copy.split('Copy Checkout script').length - 1, 1);
  for (const phrase of ['Embedded app OFF', 'Shopify API 2026-10', 'select Release', 'select Customer data',
    'Request access', 'Name, Address and Email, not Phone', 'Refresh status below', 'Copy the checkout script below']) assert.ok(copy.includes(phrase), phrase);
  assert.ok(copy.indexOf('Request access') < copy.indexOf('Settings → Credentials'));
  assert.ok(copy.indexOf('Refresh status below') < copy.indexOf('Copy the checkout script below'));
  assert.match(primary, /checkout-loader\.js\?store=123e4567-e89b-42d3-a456-426614174000&amp;shop=wizard-fixture\.myshopify\.com/);
  assert.doesNotMatch(primary, /Liquid render code|connector ZIP|assets\/mulch-shopper-checkout|snippets\/mulch-shopper-checkout|shopify app deploy/);
});

test('connection, checkout script, payments and review controls render only in their intended stage', () => {
  const controls: ShopifyWizardControls = {
    connectionContent: <form id="shopify-connection"><input name="fixture-public-id" /><button>Connect Shopify</button></form>,
    paymentsContent: <div id="payment-slot">Payment setup controls</div>, reviewContent: <div id="review-slot">Review controls</div>,
    onRefresh() {},
  };
  for (let index = 0; index < pages.length; index++) {
    const html = render(index, status(), controls), primary = withoutDetails(html);
    assert.equal((html.match(/id="shopify-connection"/g) ?? []).length, index === 0 ? 1 : 0);
    assert.equal((primary.match(/Copy Checkout script/g) ?? []).length, index === 0 ? 1 : 0);
    assert.equal(html.includes('id="payment-slot"'), index === 2);
    assert.equal(html.includes('id="review-slot"'), index === 3);
    assert.doesNotMatch(html, />Open connection form<|Open sync controls|>Open Payments settings<|Manual theme installation alternative/);
    if (index === 0) {
      const [configuration, connection, storefront] = pages[0].sections!;
      const connectionHeading = html.indexOf(`>${connection.title}<`), storefrontHeading = html.indexOf(`>${storefront.title}<`);
      assert.ok(html.indexOf(`>${configuration.title}<`) < connectionHeading);
      assert.ok(connectionHeading < html.indexOf('id="shopify-connection"'));
      assert.ok(html.indexOf('id="shopify-connection"') < storefrontHeading);
      assert.ok(html.indexOf('>Refresh status<') < storefrontHeading);
      assert.ok(storefrontHeading < html.indexOf('Copy Checkout script'));
      assert.match(primary, /Copy Checkout script/);
    } else if (index !== 1) assert.doesNotMatch(html, />Refresh status</);
  }
  for (const index of [2, 3, 4]) assert.doesNotMatch(render(index), />Open Payments settings</);
});

test('checkout script copy is primary but unavailable before valid authorization or while busy', () => {
  const connected = status({ merchantApp: { ...app, saved: true } });
  const gate = (current: ShopifyStatus, busy = false) => {
    const primary = withoutDetails(render(0, current, { busy }));
    const match = primary.match(/<fieldset\b[^>]*>.*?Copy Checkout script.*?<\/fieldset>/);
    assert.ok(match, 'checkout script copy remains in the primary storefront section');
    return match[0];
  };
  assert.doesNotMatch(gate(connected), /^<fieldset[^>]*disabled/);
  for (const current of [status({ merchantApp: { ...app, saved: true, ready: false } }),
    { ...connected, configured: false }, { ...connected, connected: false }, { ...connected, status: 'revoked' },
    { ...connected, shopDomain: 'other-store.myshopify.com' }, { ...connected, scopes: ['read_products'] }]) {
    assert.match(gate(current), /^<fieldset[^>]*disabled=""/);
  }
  assert.match(gate(connected, true), /^<fieldset[^>]*disabled=""/);
  const html = render(0, connected);
  assert.doesNotMatch(withoutDetails(html), /Installed|Setup complete|Payments active|type="checkbox"/);
  assert.equal(shopifyWizardResumeIndex(pages, connected, shopDomain), 0);
});

test('sync uses supplied controls and stays disabled without actual current valid authorization', () => {
  const controls = { onRefresh() {}, onSync() {} }, good = render(1, status(), controls);
  assert.match(good, /data-shopify-sync="true">Sync now</);
  assert.match(good, /Current server sync evidence/);
  assert.match(good, /Never synced/);
  assert.doesNotMatch(good, /Open sync controls|<form/);
  for (const current of [null,
    status({ configured: false }), status({ connected: false }), status({ status: 'revoked' }),
    status({ status: 'authorization_pending' }), status({ status: 'uninstalled' }), status({ status: 'redacted' }),
    status({ shopDomain: 'other-store.myshopify.com' }), status({ merchantApp: { ...app, ready: false } }),
    status({ scopes: ['read_products'] }), status({ scopes: [...app.scopes, 'read_orders'] }),
    status({ scopes: [...app.scopes, 'write_products'] }), status({ sync: { ...status().sync, state: 'running' } }),
  ]) assert.match(render(1, current, controls), /data-shopify-sync="true" disabled="">Sync now</);
  assert.match(render(1, status(), { ...controls, busy: true }), /data-shopify-sync="true" disabled="">Sync now</);
  assert.match(render(1), /data-shopify-sync="true" disabled="">Sync now</);
  assert.match(render(1, status({ shopDomain: 'other-store.myshopify.com' }), controls), />Not imported</);
  assert.match(render(1, status(), controls), />Not imported</);
  assert.match(render(1, status({ sync: { ...status().sync, state: 'completed', lastSyncedAt: '2026-12-22T00:00:00Z' } }), controls), />Imported</);
});

test('sync accepts equivalent paid-order grants but rejects arbitrary additional scopes', () => {
  const paid = { ...app, scopes: ['read_products', 'read_orders', 'write_orders'] };
  const current = status({ merchantApp: paid, orderWriteRequested: true, scopes: ['read_products', 'write_orders'] });
  assert.match(render(1, current, { onSync() {} }), /data-shopify-sync="true">Sync now</);
  assert.match(render(1, { ...current, scopes: ['read_products', 'read_orders'] }, { onSync() {} }), /data-shopify-sync="true" disabled="">Sync now</);
});

test('primary and contextual copy avoid dashboard bouncing and keep separate approvals explicit', () => {
  const allPrimary = pages.map((_, index) => primaryCopy(index)).join(' ');
  const allReferences = steps.flatMap(step => [step.title, ...step.paragraphs, step.tip ?? '', step.screenshot?.caption ?? '']).join(' ');
  for (const copy of [allPrimary, allReferences]) {
    assert.doesNotMatch(copy, /Open Payments|Return to (?:Mulch )?Payments|In Payments|settings in Payments|Shopify settings page|return to Request Shopify order-data access/i);
  }
  const syncText = text(render(1));
  for (const phrase of ['Wait for Shopify to grant the Customer data access requested during initial setup',
    'select Sync now below', 'Products and orders publish together']) assert.ok(syncText.includes(phrase), phrase);
  assert.doesNotMatch(syncText, /Dev Dashboard|Settings → Customer data use|Request access|Download.*ZIP/);
  const paymentText = text(render(2));
  for (const phrase of ['fee policy below', 'Record fee-policy consent', 'actual registered country below', 'Whop’s hosted setup in this same tab',
    'identity, business and bank details', 'Refresh verification below', 'Continue verification below for the same account',
    'Keep customer payments disabled']) assert.ok(paymentText.includes(phrase), phrase);
  assert.doesNotMatch(render(2), /type="password"|Server confirms|type="checkbox"/);
  const primaryPaymentText = text(withoutDetails(render(2)));
  assert.match(primaryPaymentText, /Connect payments, or use Continue verification to resume the same store account/);
  assert.match(primaryPaymentText, /Whop’s hosted setup in this same tab from that Mulch link/);
  assert.match(primaryPaymentText, /mobile phone rather than the desktop browser for identity document and selfie verification/);
  assert.match(primaryPaymentText, /If Whop provides its own QR code or phone handoff/);
  assert.match(primaryPaymentText, /verification on your phone, return to the original Mulch browser\/tab and click Refresh verification below/);
  assert.match(primaryPaymentText, /business and bank details truthfully at Whop, not in Mulch/);
  assert.match(primaryCopy(3), /shipping settings and store-review controls below/);
  assert.match(primaryCopy(4), /Ask Mulch to authorize and run controlled payment testing/);
  assert.match(primaryCopy(4), /store-review and payment-activation approval/);
  assert.doesNotMatch(primaryCopy(4), /Turn on.*payments|Enable.*payments|Open Payments/);
  assert.match(allReferences, /Copying the script does not edit a theme, publish a theme or activate payments/);
  assert.match(allReferences, /No extra asset or snippet files are needed/);
});

test('storefront section offers themes list shortcut, single-line checkout script, unpublished duplicate and no-payment preview', () => {
  const html = render(0), primary = withoutDetails(html), copy = text(primary);
  assert.match(html, new RegExp(`href="https://${shopDomain}/admin/online_store/themes"`));
  assert.match(html, />Open Online Store → Themes</);
  assert.doesNotMatch(html, /\/themes\/current\/editor/);
  for (const phrase of ['Copy the checkout script below', 'duplicate your live theme', 'Keep the copy unpublished',
    'Edit code → Layout → theme.liquid', 'right before </head>', 'select Save',
    'Do not enter payment details or submit a payment']) assert.ok(copy.includes(phrase), phrase);
  assert.match(primary, /<pre><code>/);
  assert.doesNotMatch(primary, /Liquid render code|connector ZIP|assets\/|snippets\/|shopify app deploy|Manual theme installation/);
  assert.doesNotMatch(copy, /Setup complete|Installed|Publish the copy|Turn on customer payments/);
});

test('themes shortcut is only offered for a valid selected shop domain', () => {
  const current = status(), currentApp = current.merchantApp!;
  const html = (domain: string) => renderToStaticMarkup(<ShopifyWalkthroughDialog app={currentApp} status={{ ...current, shopDomain: domain }} shopDomain={domain}
    steps={shopifyWalkthroughSteps(currentApp)} pages={shopifyWizardPages(currentApp)} index={0} onClose={() => {}} onStep={() => {}} onAction={() => {}} />);
  for (const domain of ['evil.example.com', 'shop.myshopify.com.evil.test', 'javascript:alert(1)', 'SHOP.myshopify.com', ' shop.myshopify.com']) {
    assert.doesNotMatch(html(domain), />Open Online Store → Themes<|>Open (?:this store’s )?Shopify Admin</);
  }
  assert.match(html('good-store.myshopify.com'), /https:\/\/good-store\.myshopify\.com\/admin\/online_store\/themes/);
});

test('dialog defaults to safe legacy detail mode even when new control slots are supplied', () => {
  const html = renderToStaticMarkup(<ShopifyWalkthroughDialog app={app} status={status()} shopDomain={shopDomain}
    steps={steps} index={0} onClose={() => {}} onStep={() => {}} onAction={() => {}}
    connectionContent={<form id="must-not-render" />} embedContent={<div id="embed-must-not-render" />} />);
  assert.match(html, /Step 1 of 21/);
  assert.doesNotMatch(html, /<details|must-not-render|Page 1 of 5/);
  for (const index of [-100, NaN, Infinity, 0.5]) assert.match(render(index), /Page 1 of 5/);
  assert.match(render(100), /Page 5 of 5/);
  assert.match(render(4), />Close walkthrough</);
  assert.doesNotMatch(render(4), />Next</);
  const wizard = renderToStaticMarkup(<ShopifyWalkthroughDialog app={app} status={status()} shopDomain={shopDomain}
    steps={steps} wizard index={0} onClose={() => {}} onStep={() => {}} onAction={() => {}} />);
  assert.match(wizard, /Page 1 of 5/);
});

test('setup does not auto-open before explicit hash, valid stored open position or requested initial opening', () => {
  const html = renderToStaticMarkup(<ShopifySetupWalkthrough app={app} status={status()} shopDomain={shopDomain} storeId="wizard-store-a" />);
  assert.match(html, /<h3>Shopify setup<\/h3><p class="fine-print">5 pages<\/p>/);
  assert.match(html, /href="#shopify-app-setup" aria-haspopup="dialog">Get instructions/);
  assert.doesNotMatch(html, /<dialog|<form/);
});

test('initial auto-open never overrides valid explicitly closed reading progress', () => {
  assert.equal(shopifyWizardOpenRequested(null, false), false);
  assert.equal(shopifyWizardOpenRequested(null, false, true), true);
  const storage = memoryStorage();
  for (const stepId of ['confirm-store', 'app-urls', 'connect-shopify', 'download-connector', 'preview-handoff', 'sync-snapshots', 'publish-after-approval']) {
    writeWalkthroughProgress(storage, key, stepId, false, steps);
    const closed = readWalkthroughProgress(storage, key, steps)!;
    assert.equal(shopifyWizardOpenRequested(closed, false, true), false);
    assert.equal(shopifyWizardOpenRequested(closed, false, false), false);
    assert.equal(shopifyWizardOpenRequested(closed, true, false), true);
    assert.equal(shopifyWizardOpenRequested({ ...closed, open: true }, false, false), true);
  }
  assert.equal(shopifyWizardOpenRequested(null, true, false), true);
});

test('wizard preserves focus, Escape, bounded navigation and stale clipboard guards without automatic writes', async () => {
  const source = await readFile(new URL('../src/components/ShopifySetupWalkthrough.tsx', import.meta.url), 'utf8');
  assert.match(source, /showModal/);
  assert.match(source, /previousFocus\?\.isConnected/);
  assert.match(source, /onCancel=/);
  assert.match(source, /event.key === 'Escape'/);
  assert.match(source, /event.key !== 'Tab'/);
  assert.match(source, /select:not\(:disabled\), textarea:not\(:disabled\), summary/);
  assert.match(source, /version === copyVersion.current/);
  assert.match(source, /previousCopyScope.current !== copyScope/);
  assert.match(source, /shopifyWizardOpenRequested\(restore, window.location.hash === SHOPIFY_WALKTHROUGH_HASH, now.autoOpen\)/);
  assert.match(source, /Number.isInteger\(index\) \|\| index < 0 \|\| index >= pages.length/);
  assert.match(source, /\}, \[context, key\]\)/);
  assert.doesNotMatch(source, /app\.clientSecret|JSON\.stringify\(app|localStorage|fetch\(|startShopifyAuthorization|onConnect\(/);
});
