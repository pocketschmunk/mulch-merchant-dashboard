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
const status = (overrides: Partial<ShopifyStatus> = {}): ShopifyStatus => ({ configured: true, connected: true,
  status: 'connected', shopDomain, apiVersion: '2026-10', scopes: [...app.scopes], merchantApp: { ...app }, orderWindowDays: 60,
  sync: { state: 'idle', lastSyncedAt: null, products: 0, orders: 0 }, ...overrides });
const pages = shopifyWizardPages(app), steps = shopifyWalkthroughSteps(app);
const groups = [
  ['confirm-store', 'dedicated-app', 'app-version', 'app-urls', 'release-app'],
  ['app-credentials', 'connect-shopify'], ['customer-data-access', 'sync-snapshots'],
  ['fee-policy', 'connect-payments', 'refresh-payments'], ['review-store'],
  ['download-connector', 'duplicate-theme', 'copy-connector-files', 'replace-checkout-controls', 'remove-alternate-checkouts', 'preview-handoff'],
  ['authorized-payment-tests', 'publish-after-approval'],
];
const primaryIds = ['configure-app', 'connect-shopify', 'sync-snapshots', 'connect-payments', 'review-store', 'install-storefront', 'publish-after-approval'];
const text = (html: string) => html.replace(/<[^>]*>/g, '').replaceAll('&#x27;', "'").replaceAll('&amp;', '&').replaceAll('&gt;', '>').replaceAll('&lt;', '<');
function render(index: number, current: ShopifyStatus | null = status(), controls: ShopifyWizardControls = {}) {
  const currentApp = current?.merchantApp ?? null;
  return renderToStaticMarkup(<ShopifyWalkthroughDialog app={currentApp} status={current} shopDomain={shopDomain}
    steps={shopifyWalkthroughSteps(currentApp)} pages={shopifyWizardPages(currentApp)} index={index}
    onClose={() => {}} onStep={() => {}} onAction={() => {}} {...controls} />);
}
function memoryStorage() {
  const values = new Map<string, string>();
  return { values, getItem(key: string) { return values.get(key) ?? null; }, setItem(key: string, value: string) { values.set(key, value); } };
}
const key = walkthroughStorageKey('wizard-store-a', shopDomain);

test('seven stable primary pages group every untouched legacy instruction exactly once', () => {
  assert.equal(steps.length, 21);
  assert.equal(pages.length, 7);
  assert.deepEqual(pages.map(page => page.id), primaryIds);
  assert.deepEqual(pages.map(page => page.tasks.map(task => task.id)), groups);
  assert.equal(new Set(pages.map(page => page.stage)).size, 7);
  const tasks = pages.flatMap(page => page.tasks);
  assert.equal(tasks.length, steps.length);
  for (const old of steps) assert.deepEqual(tasks.find(task => task.id === old.id), old);
  for (const page of pages) {
    assert.ok(page.title && page.paragraphs.length > 0 && page.paragraphs.length <= 3);
    assert.deepEqual(page.fields ?? [], [...new Set(page.tasks.flatMap(task => task.fields ?? []))]);
  }
  assert.doesNotMatch(JSON.stringify(pages), /https?:\/\/|clientSecret|encryptedSecret|completedTasks/);
});

test('new and saved app primary configuration keeps the same merchant-owned dedicated app', () => {
  assert.match(pages[0].paragraphs.join(' '), /select Create app → Start from Dev Dashboard and name it Mulch Dashboard Sync.*belongs to this store’s organization/);
  const saved = shopifyWizardPages({ ...app, saved: true, clientId: 'PUBLIC_ID_NOT_IN_GUIDE' });
  assert.match(saved[0].paragraphs.join(' '), /Open the saved Mulch Dashboard Sync app/);
  assert.doesNotMatch(saved[0].paragraphs.join(' '), /Create app/);
  assert.match(saved[1].paragraphs.join(' '), /leave BOTH credential fields blank/);
  assert.match(saved[1].paragraphs.join(' '), /reuses the saved app/);
  assert.match(saved[1].tip ?? '', /not your Mulch sign-in/);
  assert.doesNotMatch(JSON.stringify(saved), /PUBLIC_ID_NOT_IN_GUIDE/);
});

test('null-app legacy connection skips merchant instructions without inventing app URLs or credentials', () => {
  const legacy = shopifyWizardPages(null), legacySteps = shopifyWalkthroughSteps(null);
  assert.equal(legacy.length, 7);
  assert.deepEqual(legacy[0].tasks.map(task => task.id), ['confirm-store']);
  assert.deepEqual(legacy[1].tasks.map(task => task.id), ['connect-shopify']);
  assert.deepEqual(legacy[2].tasks.map(task => task.id), ['sync-snapshots']);
  assert.equal(legacy.flatMap(page => page.tasks).length, 15);
  assert.deepEqual(legacy.flatMap(page => page.tasks).map(task => task.id).sort(), legacySteps.map(task => task.id).sort());
  assert.doesNotMatch(legacy.slice(0, 3).flatMap(page => [page.title, ...page.paragraphs, ...page.tasks.flatMap(task => task.paragraphs)]).join(' '), /Dev Dashboard|Settings > Credentials|Create a version/);
  assert.doesNotMatch(legacy[2].paragraphs.join(' '), /Level 1/);
  assert.deepEqual(legacy[0].fields, undefined);
  assert.equal(shopifyWizardResumeIndex(legacy, status({ merchantApp: undefined }), shopDomain), 2);
  const html = render(1, status({ merchantApp: undefined }), { connectionContent: <form id="shopify-connection"><button>Connect Shopify</button></form> });
  assert.match(html, /<form id="shopify-connection"/);
  assert.doesNotMatch(html, /Copy App URL|Copy Callback|Client Secret/);
});

test('all legacy progress IDs restore to the correct primary page and can be saved precisely', () => {
  for (let index = 0; index < pages.length; index++) {
    for (const oldId of groups[index]) {
      const storage = memoryStorage();
      assert.equal(writeWalkthroughProgress(storage, key, oldId, true, steps), true);
      const restored = readWalkthroughProgress(storage, key, steps);
      assert.equal(shopifyWizardPageIndex(pages, restored?.stepId), index);
      assert.equal(shopifyWizardResumeIndex(pages, null, shopDomain, restored), index);
      assert.equal(shopifyWizardStepId(pages, index, oldId), oldId);
    }
    assert.equal(shopifyWizardPageIndex(pages, primaryIds[index]), index);
    const oldId = shopifyWizardStepId(pages, index);
    assert.ok(oldId && steps.some(step => step.id === oldId));
    const storage = memoryStorage();
    assert.equal(writeWalkthroughProgress(storage, key, oldId, false, steps), true);
    assert.deepEqual(Object.keys(JSON.parse(storage.values.get(key)!)).sort(), ['open', 'stepId', 'version']);
  }
  assert.equal(shopifyWizardStepId(pages, 0), 'confirm-store');
  assert.equal(shopifyWizardStepId(pages, 5), 'download-connector');
  assert.equal(shopifyWizardStepId(pages, 3, 'app-urls'), 'connect-payments');
  assert.equal(shopifyWizardPageIndex(pages, 'unknown'), -1);
  for (const value of [-1, 7, NaN, Infinity, 0.5]) assert.equal(shopifyWizardStepId(pages, value), null);
  assert.equal(shopifyWizardPageIndex(pages, null), -1);
});

test('no progress or saved credentials are needed to resume a verified connection at sync', () => {
  assert.equal(shopifyWizardResumeIndex(pages, null, shopDomain), 0);
  assert.equal(shopifyWizardResumeIndex(pages, status({ connected: false, status: 'unconnected' }), shopDomain), 0);
  assert.equal(shopifyWizardResumeIndex(pages, status(), shopDomain), 2);
  assert.equal(shopifyWizardResumeIndex(pages, status(), 'different-store.myshopify.com'), 0);
  const complete = status({ sync: { state: 'completed', lastSyncedAt: '2026-12-22T00:00:00Z', products: 0, orders: 0, truncated: false } });
  assert.equal(shopifyWizardResumeIndex(pages, complete, shopDomain), 3);
  for (const state of ['partial', 'failed', 'running', 'idle']) {
    assert.equal(shopifyWizardResumeIndex(pages, status({ sync: { ...complete.sync, state } }), shopDomain), 2);
  }
  assert.equal(shopifyWizardResumeIndex(pages, status({ sync: { ...complete.sync, truncated: true } }), shopDomain), 2);
  assert.equal(shopifyWizardResumeIndex(pages, status({ sync: { ...complete.sync, lastSyncedAt: null } }), shopDomain), 2);
});

test('OAuth return and stored downstream reading position cannot forge connection, sync or approval', () => {
  const storage = memoryStorage();
  writeWalkthroughProgress(storage, key, 'publish-after-approval', true, steps);
  const restored = readWalkthroughProgress(storage, key, steps)!;
  const unconnected = status({ configured: false, connected: false, status: 'authorization_pending', scopes: [] });
  assert.equal(shopifyWizardResumeIndex(pages, unconnected, shopDomain, restored), 6);
  assert.equal(walkthroughVerified(pages[1], unconnected), false);
  assert.equal(walkthroughVerified(pages[2], unconnected), false);
  assert.equal(walkthroughVerified(pages[6], status()), false);
  assert.doesNotMatch(render(6, unconnected), /Server confirms|Setup complete|Payments active|type="checkbox"/);
  assert.match(text(render(6, unconnected)), /Keep the copy unpublished until Mulch confirms approval/);
  assert.doesNotMatch(text(render(6, unconnected)), /Connected to Shopify|Products and orders imported|Not done yet/);
  assert.equal(shopifyWizardResumeIndex(pages, status(), shopDomain, { version: 1, stepId: 'app-urls', open: true }), 2);
});

test('malformed, extra-field and foreign-store progress remains rejected by unchanged v1 storage', () => {
  const storage = memoryStorage();
  for (const raw of [
    '{"version":1,"stepId":"configure-app","open":true}',
    '{"version":1,"stepId":"install-storefront","open":true}',
    '{"version":1,"stepId":"sync-snapshots","open":true,"completed":true}',
    '{"version":1,"stepId":"sync-snapshots","open":true,"clientSecret":"NOT_ALLOWED"}',
    '{"version":1,"stepId":"sync-snapshots","open":true,"url":"https://example.test"}',
    '{"version":1,"version":1,"stepId":"sync-snapshots","open":true}',
    ' '.repeat(513),
  ]) {
    storage.values.set(key, raw);
    assert.equal(readWalkthroughProgress(storage, key, steps), null);
  }
  writeWalkthroughProgress(storage, key, 'app-urls', true, steps);
  assert.equal(readWalkthroughProgress(storage, walkthroughStorageKey('wizard-store-b', shopDomain), steps), null);
  assert.equal(readWalkthroughProgress(storage, key, shopifyWalkthroughSteps(null)), null);
});

test('primary dialog has seven reading stages and collapses all original content without completion checks', () => {
  for (let index = 0; index < pages.length; index++) {
    const html = render(index), references = html.slice(html.indexOf('<details'));
    assert.match(html, new RegExp(`Page ${index + 1} of 7`));
    assert.match(html, /<progress max="7"/);
    assert.match(references, /^<details class="walkthrough-task-references"><summary>/);
    assert.doesNotMatch(html, /<details[^>]* open|type="checkbox"|Setup complete|<img/);
    for (const task of pages[index].tasks) {
      assert.match(references, new RegExp(`data-walkthrough-task="${task.id}"`));
      for (const paragraph of task.paragraphs) assert.ok(text(references).includes(paragraph), `${task.id}: ${paragraph}`);
      if (task.tip) assert.ok(text(references).includes(task.tip), task.id);
      if (task.screenshot) {
        assert.ok(text(references).includes(task.screenshot.caption));
        assert.match(references, /Screenshot coming soon/);
      }
    }
  }
});

test('configuration places exact URL and scope copies inline rather than requiring more pages', () => {
  const html = render(0), primary = html.slice(0, html.indexOf('<details'));
  assert.match(primary, /value="https:\/\/wizard.example.test"/);
  assert.match(primary, /value="https:\/\/wizard.example.test\/api\/shopify\/callback"/);
  assert.match(primary, /value="read_products, read_orders"/);
  assert.match(primary, /Copy App URL/);
  assert.match(primary, /Copy Callback \/ redirect URL/);
  assert.match(primary, /Copy Required access scopes/);
  assert.match(text(primary), /Embedded app OFF/);
  assert.match(text(primary), /Shopify API 2026-10/);
  assert.match(text(primary), /select Release/);
});

test('connection form is rendered once and only on the connection page, keeping the dialog action inline', () => {
  const controls = { connectionContent: <form id="shopify-connection"><input name="fixture-public-id" /><button>Connect Shopify</button></form>,
    paymentsContent: <div id="payment-slot">Payment setup controls</div>, reviewContent: <div id="review-slot">Review controls</div>,
    storefrontContent: <div id="storefront-slot">Manual installation controls</div> };
  for (let index = 0; index < pages.length; index++) {
    const html = render(index, status(), controls);
    assert.equal((html.match(/id="shopify-connection"/g) ?? []).length, index === 1 ? 1 : 0);
    assert.equal(html.includes('id="payment-slot"'), index === 3);
    assert.equal(html.includes('id="review-slot"'), index === 4);
    assert.equal(html.includes('id="storefront-slot"'), index === 5);
    if (index === 5) assert.ok(html.indexOf('id="storefront-slot"') > html.indexOf('<details'));
    if (index === 1) assert.doesNotMatch(html, />Open connection form<|Open sync controls/);
    if (index === 3 || index === 4) assert.doesNotMatch(html, />Open Payments settings</);
  }
  assert.match(render(3), />Open Payments settings</);
  assert.match(render(4), />Open Payments settings</);
});

test('wizard sync calls only supplied controls and stays disabled without actual current valid authorization', () => {
  const controls = { onRefresh() {}, onSync() {} };
  const good = render(2, status(), controls);
  assert.match(good, /class="button"[^>]*>Refresh status</);
  assert.match(good, /data-shopify-sync="true">Sync now</);
  assert.match(good, /Current server sync evidence/);
  assert.match(good, /Never synced/);
  assert.doesNotMatch(good, /Open sync controls|<form/);
  for (const current of [null,
    status({ configured: false }), status({ connected: false }), status({ status: 'revoked' }),
    status({ status: 'authorization_pending' }), status({ status: 'uninstalled' }), status({ status: 'redacted' }),
    status({ shopDomain: 'other-store.myshopify.com' }), status({ merchantApp: { ...app, ready: false } }),
    status({ scopes: ['read_products'] }), status({ scopes: [...app.scopes, 'read_orders'] }),
    status({ scopes: [...app.scopes, 'write_products'] }),
    status({ sync: { ...status().sync, state: 'running' } }),
  ]) assert.match(render(2, current, controls), /data-shopify-sync="true" disabled="">Sync now</);
  assert.match(render(2, status(), { ...controls, busy: true }), /data-shopify-sync="true" disabled="">Sync now</);
  assert.match(render(2), /data-shopify-sync="true" disabled="">Sync now</);
  assert.match(render(2, status({ shopDomain: 'other-store.myshopify.com' }), controls), />Not done yet</);
  assert.match(render(2, status(), controls), />Not done yet</);
  assert.match(render(2, status({ sync: { ...status().sync, state: 'completed', lastSyncedAt: '2026-12-22T00:00:00Z' } }), controls), />Products and orders imported</);
});

test('sync accepts equivalent paid-order grants, not arbitrary extra scopes', () => {
  const paid = { ...app, scopes: ['read_products', 'read_orders', 'write_orders'] };
  const current = status({ merchantApp: paid, orderWriteRequested: true, scopes: ['read_products', 'write_orders'] });
  assert.match(render(2, current, { onSync() {} }), /data-shopify-sync="true">Sync now</);
  assert.match(render(2, { ...current, scopes: ['read_products', 'read_orders'] }, { onSync() {} }), /data-shopify-sync="true" disabled="">Sync now</);
});

test('protected customer data and hosted private identity remain distinct explicit approvals', () => {
  const syncText = text(render(2));
  for (const phrase of ['Level 1: Customer data', 'Settings → Customer data use', 'Selected is not approval',
    'Level 2 fields (name, email, phone, address) are not needed', 'Products and orders publish together',
    'do not create a new app or replace working credentials']) assert.ok(syncText.includes(phrase), phrase);
  const paymentText = text(render(3));
  for (const phrase of ['Record fee-policy consent', 'actual registered country', 'Whop’s hosted setup',
    'identity, business and bank details', 'Continue verification', 'same store account, not create another one',
    'Keep customer payments disabled']) assert.ok(paymentText.includes(phrase), phrase);
  assert.doesNotMatch(render(3), /type="password"|Server confirms|type="checkbox"/);
});

test('storefront embed page keeps every embed instruction, the Themes shortcut and the preview check together', () => {
  const html = render(5), primary = html.slice(0, html.indexOf('<details')), copy = text(primary);
  assert.match(copy, /Add the Mulch checkout embed to your store/);
  assert.match(copy, /Follow each page in order\. Your place is saved in this browser tab/);
  assert.match(copy, /“Cart checkout guard” \(from the “Mulch cart checkout” extension\)/);
  assert.match(html, /<ol class="walkthrough-checklist"><li>Mulch adds the embed to your Mulch Dashboard Sync app for you/);
  assert.match(html, /<a href="mailto:main@mulchcheckout.com">main@mulchcheckout.com<\/a>/);
  for (const phrase of ['email main@mulchcheckout.com and ask us to add the “Mulch cart checkout” embed to your app',
    'open Online Store → Themes. On your live theme, click ⋯ → Duplicate to make a copy',
    'On the copy, click ⋯ → Edit',
    'Theme settings \(paintbrush icon, bottom left\) → App embeds → turn on “Cart checkout guard” → Save \(top right\)',
    'Click Preview on the copy, add a product to the cart and click the Mulch checkout button',
    'No “Cart checkout guard” in App embeds? Reload the editor and check you are editing the copy, not the live theme',
    'manual connector ZIP route below']) assert.ok(copy.includes(phrase), phrase);
  assert.match(html, new RegExp(`<a class="button primary" href="https://${shopDomain}/admin/online_store/themes" target="_blank" rel="noopener noreferrer">Open Online Store → Themes</a>`));
  assert.match(html, /<button type="button" class="button">Open Shopify Admin<\/button>/);
  assert.doesNotMatch(primary, /activateAppId|after deployment|does not deploy or install/);
  assert.match(html, /<summary>Manual connector ZIP route \(no embed needed\) \(6\)<\/summary>/);
  assert.doesNotMatch(primary, /<pre>|Download this store’s connector ZIP/);
  assert.match(text(html), /ZIP is not a full theme and cannot be uploaded as one/);
  assert.match(text(html), /assets\/mulch-shopper-checkout.js/);
  assert.match(text(html), /snippets\/mulch-shopper-checkout.liquid/);
  assert.match(html, /<pre><code>/);
  assert.match(text(html), /without submitting a payment/);
  const publish = text(render(6));
  assert.match(publish, /Mulch runs a controlled test payment with you/);
  assert.match(publish, /Online Store → Themes → ⋯ on the copy → Publish/);
  assert.doesNotMatch(publish, /Reading this final page/);
});

test('themes shortcut is only offered for a valid selected shop domain', () => {
  const current = status();
  const currentApp = current.merchantApp!;
  const html = (domain: string) => renderToStaticMarkup(<ShopifyWalkthroughDialog app={currentApp} status={{ ...current, shopDomain: domain }} shopDomain={domain}
    steps={shopifyWalkthroughSteps(currentApp)} pages={shopifyWizardPages(currentApp)} index={5} onClose={() => {}} onStep={() => {}} onAction={() => {}} />);
  for (const domain of ['evil.example.com', 'shop.myshopify.com.evil.test', 'javascript:alert(1)', 'SHOP.myshopify.com', ' shop.myshopify.com']) {
    assert.doesNotMatch(html(domain), /Open Online Store → Themes|Open Shopify Admin/);
  }
  assert.match(html('good-store.myshopify.com'), /https:\/\/good-store\.myshopify\.com\/admin\/online_store\/themes/);
});

test('dialog defaults to old detail mode even when slots are provided, with bounded indices', () => {
  const html = renderToStaticMarkup(<ShopifyWalkthroughDialog app={app} status={status()} shopDomain={shopDomain}
    steps={steps} index={0} onClose={() => {}} onStep={() => {}} onAction={() => {}}
    connectionContent={<form id="must-not-render" />} />);
  assert.match(html, /Step 1 of 21/);
  assert.doesNotMatch(html, /<details|must-not-render|Page 1 of 7/);
  for (const index of [-100, NaN, Infinity, 0.5]) assert.match(render(index), /Page 1 of 7/);
  assert.match(render(100), /Page 7 of 7/);
  assert.match(render(6), />Close walkthrough</);
  assert.doesNotMatch(render(6), />Next</);
  const wizard = renderToStaticMarkup(<ShopifyWalkthroughDialog app={app} status={status()} shopDomain={shopDomain}
    steps={steps} wizard index={0} onClose={() => {}} onStep={() => {}} onAction={() => {}} />);
  assert.match(wizard, /Page 1 of 7/);
});

test('setup does not auto-open before an explicit hash or valid stored open position', () => {
  const html = renderToStaticMarkup(<ShopifySetupWalkthrough app={app} status={status()} shopDomain={shopDomain} storeId="wizard-store-a" />);
  assert.match(html, /Seven pages/);
  assert.match(html, /href="#shopify-app-setup" aria-haspopup="dialog">Get instructions/);
  assert.doesNotMatch(html, /<dialog|<form/);
});

test('initial auto-open never overrides valid explicit closed progress', () => {
  assert.equal(shopifyWizardOpenRequested(null, false), false);
  assert.equal(shopifyWizardOpenRequested(null, false, true), true);
  const storage = memoryStorage();
  for (const stepId of ['confirm-store', 'app-urls', 'sync-snapshots', 'publish-after-approval']) {
    writeWalkthroughProgress(storage, key, stepId, false, steps);
    const closed = readWalkthroughProgress(storage, key, steps)!;
    assert.equal(shopifyWizardOpenRequested(closed, false, true), false);
    assert.equal(shopifyWizardOpenRequested(closed, false, false), false);
    assert.equal(shopifyWizardOpenRequested(closed, true, false), true);
    assert.equal(shopifyWizardOpenRequested({ ...closed, open: true }, false, false), true);
  }
  assert.equal(shopifyWizardOpenRequested(null, true, false), true);
});

test('wizard preserves focus, Escape, bounded navigation and stale clipboard guards without adding automatic writes', async () => {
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
