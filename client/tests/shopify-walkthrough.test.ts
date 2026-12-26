import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ShopifyStatus } from '../src/types';
import { ShopifyPanel } from '../src/pages/Shopify';
import { ShopifyWalkthroughDialog } from '../src/components/ShopifySetupWalkthrough';
import {
  SHOPIFY_WALKTHROUGH_HASH, shopifyWalkthroughSteps, walkthroughStorageKey,
  readWalkthroughProgress, writeWalkthroughProgress, walkthroughVerified,
} from '../src/lib/shopify-walkthrough';

// Synthetic data and in-memory storage only: no provider, API, browser or credentials.
const app: NonNullable<ShopifyStatus['merchantApp']> = {
  enabled: true, ready: true, saved: false,
  applicationUrl: 'https://walkthrough.example.test',
  callbackUrl: 'https://walkthrough.example.test/synthetic-callback',
  scopes: ['read_products', 'read_orders'],
};
const steps = shopifyWalkthroughSteps(app);
const byId = (id: string, current = steps) => {
  const step = current.find(item => item.id === id);
  assert.ok(step, `Missing step ${id}`);
  return step;
};
const text = (current = steps) => current.map(step => [step.title, ...step.paragraphs, step.tip ?? ''].join('\n')).join('\n');
const status = (overrides: Partial<ShopifyStatus> = {}): ShopifyStatus => ({
  configured: true, connected: true, status: 'connected', shopDomain: 'walkthrough-fixture.myshopify.com',
  apiVersion: '2026-10', scopes: [...app.scopes], merchantApp: { ...app }, orderWindowDays: 60,
  sync: { state: 'completed', lastSyncedAt: '2026-12-10T12:00:00Z', products: 2, orders: 0, truncated: false },
  ...overrides,
});
function memoryStorage() {
  const values = new Map<string, string>();
  return {
    values,
    getItem(key: string) { return values.get(key) ?? null; },
    setItem(key: string, value: string) { values.set(key, value); },
  };
}
const key = walkthroughStorageKey('synthetic-store-a', 'walkthrough-fixture.myshopify.com');

test('exports the existing setup hash and twenty-one single-page steps in six ordered stages', () => {
  assert.equal(SHOPIFY_WALKTHROUGH_HASH, '#shopify-app-setup');
  assert.equal(steps.length, 21);
  assert.equal(new Set(steps.map(step => step.id)).size, steps.length);
  assert.deepEqual([...new Set(steps.map(step => step.stage))], ['Store', 'App', 'Connection', 'Payments', 'Storefront', 'Review']);
  const stages = ['Store', 'App', 'Connection', 'Payments', 'Storefront', 'Review'];
  assert.ok(steps.every((step, index) => index === 0 || stages.indexOf(step.stage) >= stages.indexOf(steps[index - 1].stage)));
  for (const step of steps) {
    assert.match(step.id, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    assert.ok(step.title && step.paragraphs.length && step.paragraphs.every(paragraph => paragraph.length > 0));
  }
});

test('retains all eleven old onboarding meanings in order', () => {
  const groups = [
    ['confirm-store', /same store in Shopify Admin/],
    ['dedicated-app', /Mulch Dashboard Sync/],
    ['connect-shopify', /Approve Shopify OAuth.*same store.*this tab/],
    ['sync-snapshots', /Sync now.*connection is verified/],
    ['fee-policy', /Record fee-policy consent/],
    ['connect-payments', /identity, business and bank details in Whop/],
    ['review-store', /supported products and variants, tax and shipping/],
    ['download-connector', /single-line hosted checkout script below/],
    ['preview-handoff', /without submitting a payment/],
    ['authorized-payment-tests', /reconcile the payment, fees and Shopify order records/],
    ['publish-after-approval', /store review and payment activation are explicitly approved/],
  ] as const;
  let previous = -1;
  for (const [id, meaning] of groups) {
    const index = steps.findIndex(step => step.id === id);
    assert.ok(index > previous, id);
    assert.match(text([byId(id)]), meaning);
    previous = index;
  }
});

test('dedicated app is same-organization and leaves checkout, sandbox and shared apps alone', () => {
  const copy = text([byId('dedicated-app')]);
  for (const phrase of ['Create app → Start from Dev Dashboard', 'store’s organization',
    'Do not reuse a checkout, sandbox or shared app', 'credentials from another store',
    'Leave existing checkout and sandbox apps unchanged']) assert.ok(copy.includes(phrase), phrase);
  assert.match(text([byId('app-version')]), /Create a version.*Embedded app OFF/);
});

test('URL fields are exact server-provided values and release has required scopes only with API 2026-10', () => {
  assert.deepEqual(byId('app-urls').fields, ['applicationUrl', 'callbackUrl']);
  assert.match(text([byId('app-urls')]), /exactly.*corresponding fields/);
  assert.match(text([byId('app-urls')]), /not your shop domain/);
  assert.deepEqual(byId('release-app').fields, ['scopes']);
  assert.match(text([byId('release-app')]), /displayed scopes only, with no optional scopes/);
  assert.match(text([byId('release-app')]), /Shopify API 2026-10, then select Release/);
  assert.ok(!JSON.stringify(steps).includes(app.applicationUrl));
  assert.ok(!JSON.stringify(steps).includes(app.callbackUrl));
});

test('new and saved merchant apps request customer-data access between release and credentials', () => {
  for (const saved of [false, true]) {
    const current = shopifyWalkthroughSteps({ ...app, saved });
    const index = current.findIndex(step => step.id === 'customer-data-access');
    assert.equal(current.length, 21);
    assert.equal(current.filter(step => step.id === 'customer-data-access').length, 1);
    assert.ok(index > 0);
    assert.equal(current[index - 1].id, 'release-app');
    assert.equal(current[index + 1].id, 'app-credentials');
    assert.equal(current[index].stage, 'App');
    assert.equal(current[index].screenshot?.label, 'Shopify customer-data access');
    const copy = text([current[index]]);
    assert.match(copy, /Settings\s*(?:→|>)\s*Customer data use|Settings\s*(?:→|>)\s*Access requests\s*(?:→|>)\s*Protected customer data access\s*(?:→|>)\s*Manage/);
    assert.match(copy, /Level 1\s*:\s*Customer data/);
    assert.match(copy, /Request access/);
    assert.match(copy, /Selected.{0,80}(?:not|does not).{0,40}approv/i);
    assert.match(copy, /wait.{0,160}grant/i);
    if (saved) assert.match(copy, /same.{0,80}(?:saved|dedicated) app|saved.{0,80}same app/i);
  }
  assert.ok(!shopifyWalkthroughSteps(null).some(step => step.id === 'customer-data-access'));
});

test('order-data approval keeps snapshot access minimal without new scopes or replacement credentials', () => {
  for (const saved of [false, true]) {
    const current = shopifyWalkthroughSteps({ ...app, saved });
    const step = byId('customer-data-access', current);
    const copy = text([step]);
    for (const label of ['Level 2', 'First and last name', 'Email', 'Phone number', 'Address']) {
      assert.ok(copy.includes(label), label);
    }
    assert.match(copy, /Phone number\s*\(default and billing\)/);
    assert.match(copy, /Address\s*\(shipping and billing\)/);
    assert.match(copy, /(?:not needed|not required|do not request).{0,180}(?:snapshot|product|order)|(?:snapshot|product|order).{0,180}(?:not needed|not required|do not request)/i);
    assert.match(copy, /(?:separately|separate).{0,80}review.{0,80}feature|feature.{0,80}(?:separately|separate).{0,80}review/i);
    assert.match(copy, /not.{0,40}(?:new|additional).{0,20}API scope/i);
    assert.match(copy, /keep.{0,40}same.{0,30}app|(?:do not|no need to|does not require).{0,50}(?:recreate|re-create|replacement|replace|new app)/i);
    assert.match(copy, /keep.{0,80}same.{0,80}credentials|(?:do not|no need to|does not require).{0,100}(?:replace|replacement|new).{0,30}credentials/i);
    assert.equal(step.fields, undefined);
    assert.deepEqual(byId('release-app', current).fields, ['scopes']);
    assert.doesNotMatch(copy, /read_customers|write_customers|read_all_orders/);
  }
  assert.deepEqual(app.scopes, ['read_products', 'read_orders']);
});

test('customer-data instructions and reading progress never claim automatic server approval', () => {
  for (const saved of [false, true]) {
    const current = shopifyWalkthroughSteps({ ...app, saved });
    const step = byId('customer-data-access', current);
    assert.equal(step.verification, undefined);
    assert.equal(walkthroughVerified(step, null), false);
    assert.equal(walkthroughVerified(step, status()), false);
    const storage = memoryStorage();
    assert.equal(writeWalkthroughProgress(storage, key, step.id, true, current), true);
    assert.deepEqual(readWalkthroughProgress(storage, key, current), { version: 1, stepId: step.id, open: true });
    assert.equal(walkthroughVerified(step, status()), false);
    const html = renderToStaticMarkup(createElement(ShopifyWalkthroughDialog, {
      app: { ...app, saved }, status: status(), shopDomain: status().shopDomain,
      steps: current, index: current.findIndex(item => item.id === step.id),
      onClose() {}, onStep() {}, onAction() {},
    }));
    assert.match(html, /Shopify customer-data access/);
    assert.match(html, /Screenshot coming soon/);
    assert.doesNotMatch(html, /Server confirms|Not verified by current server status|<img|data:image/);
  }
});

test('the import step and sync screen remind merchants to obtain granted customer-data access', () => {
  for (const saved of [false, true]) {
    const current = shopifyWalkthroughSteps({ ...app, saved });
    const copy = text([byId('sync-snapshots', current)]);
    assert.match(copy, /customer.data/i);
    assert.match(copy, /(?:grant|approv)/i);
    assert.match(copy, /Sync now/);
    assert.match(copy, /Products and orders publish together/i);
    assert.match(copy, /failed order import.{0,100}both snapshot counts.{0,40}zero/i);
    assert.match(copy, /do not create a new app or replace working credentials/i);
    const currentStatus = status({ merchantApp: { ...app, saved } });
    const html = renderToStaticMarkup(createElement(ShopifyPanel, {
      shopDomain: currentStatus.shopDomain,
      view: { status: currentStatus, products: null, orders: null, productsError: '', ordersError: '' },
    }));
    const visible = html.replace(/<[^>]*>/g, ' ');
    assert.match(visible, /customer.data/i);
    assert.match(visible, /wait for approval|wait.{0,80}grant/i);
    assert.match(visible, /Selected.{0,80}(?:not|does not).{0,40}approv/i);
    assert.match(visible, /Sync now/);
  }
});

test('paid-order app describes write_orders implication without enabling payments', () => {
  const paid = shopifyWalkthroughSteps({ ...app, scopes: ['read_products', 'read_orders', 'write_orders'] });
  assert.match(text(paid), /write_orders includes read_orders/);
  assert.match(text(paid), /using Shopify inventory policy and leaving fulfillment to Shopify/);
  assert.match(text(paid), /does not activate customer payments or prove an order has been recorded/);
  assert.doesNotMatch(text(steps), /write_orders/);
});

test('new credentials require actual distinct values from Settings > Credentials and same-tab OAuth', () => {
  assert.match(text([byId('app-credentials')]), /Settings > Credentials/);
  assert.match(text([byId('app-credentials')]), /actual Client ID and Client Secret/);
  assert.match(text([byId('app-credentials')]), /Client Secret must be different from the Client ID/);
  assert.match(text([byId('app-credentials')]), /Enter app credentials/);
  assert.match(text([byId('app-credentials')]), /Enter BOTH values/);
  assert.equal(byId('app-credentials').action, 'connection');
  assert.match(text([byId('connect-shopify')]), /same store in this tab/);
  assert.match(text([byId('connect-shopify')]), /return.*alone does not confirm connection/);
});

test('saved app updates the same app and omits BOTH fields to reuse without making a replacement', () => {
  const saved = shopifyWalkthroughSteps({ ...app, saved: true, clientId: 'SYNTHETIC_PUBLIC_ID_NOT_FOR_GUIDE' });
  assert.equal(saved.length, 21);
  assert.match(text(saved), /Update this store’s saved Shopify app/);
  assert.match(text(saved), /Update that same app; do not create a replacement app/);
  assert.match(text(saved), /leaving BOTH the Client ID and Client Secret fields blank/);
  assert.match(text(saved), /Both fields are omitted to reuse the saved app; do not create a new app/);
  assert.match(text(saved), /saved Client Secret is never returned or refilled/);
  assert.match(text(saved), /Only if an owner has approved replacing credentials/);
  assert.doesNotMatch(text(saved), /Create app → Start from Dev Dashboard/);
  assert.doesNotMatch(JSON.stringify(saved), /SYNTHETIC_PUBLIC_ID_NOT_FOR_GUIDE/);
});

test('legacy mode skips all merchant-specific app and credential pages but keeps the downstream guide', () => {
  const legacy = shopifyWalkthroughSteps(null);
  assert.equal(legacy.length, 15);
  assert.ok(legacy.every(step => step.stage !== 'App'));
  assert.doesNotMatch(text(legacy), /Dev Dashboard|Settings > Credentials|Enter app credentials|Create app|Mulch Dashboard Sync/);
  assert.deepEqual(legacy.filter(step => step.fields).map(step => step.fields), [['checkoutScript']]);
  assert.equal(byId('connect-shopify', legacy).verification, 'connection');
  assert.equal(byId('sync-snapshots', legacy).verification, 'sync');
  assert.deepEqual(legacy.slice(3).map(step => step.id), steps.slice(9).map(step => step.id));
  assert.deepEqual(legacy.slice(3), steps.slice(9));
  assert.match(text([byId('download-connector', legacy)]), /single-line hosted checkout script/);
  assert.doesNotMatch(text([byId('download-connector', legacy)]), /app credentials|extensions\/mulch-checkout|ZIP|INSTALL\.md/);
  assert.match(text([byId('remove-alternate-checkouts', legacy)]), /hides accelerated and native Shopify checkout controls/);
  assert.doesNotMatch(text([byId('remove-alternate-checkouts', legacy)]), /App embeds|Cart checkout guard|INSTALL\.md/);
  assert.doesNotMatch(JSON.stringify(legacy), /https?:\/\/|\/api\//);
});

test('payments preserves consent, actual country, hosted verification and same-account continuation', () => {
  const copy = text(steps.filter(step => step.stage === 'Payments'));
  for (const phrase of ['Record fee-policy consent', 'Consent does not activate payments', 'actual registered country',
    'Connect payments', 'identity, business and bank details in Whop’s hosted setup', 'Refresh verification',
    'Continue verification', 'same store account, not create another one', 'Returning alone does not prove approval',
    'not store-review approval or payment activation']) assert.ok(copy.includes(phrase), phrase);
  assert.match(copy, /Connect payments, or use Continue verification to resume the same store account/);
  assert.match(copy, /Whop in this same tab using that Mulch link/);
  assert.match(copy, /mobile phone rather than the desktop browser for identity document and selfie verification/);
  assert.match(copy, /If Whop provides its own QR code or phone handoff/);
  assert.match(copy, /verification on your phone, return to the original Mulch browser\/tab and click Refresh verification/);
  assert.match(copy, /for this store truthfully\. Enter sensitive details only at Whop, not in Mulch or this guide/);
  assert.ok(steps.filter(step => step.stage === 'Payments').every(step => step.action === 'payments' && !step.verification));
});

test('hosted single-line script installation uses theme.liquid before </head> with no ZIP, CLI or multi-file embed', () => {
  const copy = text(steps.filter(step => step.stage === 'Storefront'));
  for (const phrase of ['single-line hosted checkout script', 'own store ID and shop domain',
    'duplicate your current theme', 'Keep the duplicate unpublished', 'Edit code',
    'Layout → theme.liquid', 'right before </head>', 'No extra asset or snippet files are needed']) assert.ok(copy.includes(phrase), phrase);
  assert.doesNotMatch(copy, /INSTALL\.md|ZIP|assets\/mulch-shopper-checkout|snippets\/mulch-shopper-checkout|shopify app deploy|Node\.js|cart_form_id/);
  assert.deepEqual(byId('download-connector').fields, ['checkoutScript']);
  assert.equal(steps.filter(step => step.fields?.includes('checkoutScript')).length, 1);
});

test('checkout controls cover cart page, drawer and notification without cart template edits or fallback', () => {
  const copy = text([byId('replace-checkout-controls'), byId('remove-alternate-checkouts')]);
  assert.match(copy, /cart page, cart drawer and cart notification/);
  assert.match(copy, /without editing individual cart templates or form IDs/);
  assert.match(copy, /hides accelerated and native Shopify checkout controls/i);
  assert.match(copy, /no Shop Pay or native Shopify checkout fallback/);
  assert.doesNotMatch(JSON.stringify(steps), /cart_form_id|asset_url|script_tag/);
});

test('screenshot metadata is descriptive only and cannot serve as payment or connection evidence', () => {
  assert.ok(steps.some(step => step.screenshot));
  for (const step of steps) {
    if (step.screenshot) {
      assert.deepEqual(Object.keys(step.screenshot).sort(), ['caption', 'label']);
      assert.ok(step.screenshot.label && step.screenshot.caption);
      assert.doesNotMatch(JSON.stringify(step.screenshot), /https?:\/\/|layout\/theme\.liquid|<script/);
    }
    if (step.verification) assert.ok(['connection', 'sync'].includes(step.verification));
  }
  assert.deepEqual(steps.filter(step => step.verification).map(step => step.id), ['connect-shopify', 'sync-snapshots']);
});

test('preview submits no payment and testing and publication require separate explicit approvals', () => {
  assert.match(text([byId('preview-handoff')]), /without submitting a payment/);
  assert.match(text([byId('preview-handoff')]), /does not prove payment or order completion/);
  assert.match(text([byId('authorized-payment-tests')]), /Only after explicit authorization/);
  assert.match(text([byId('publish-after-approval')]), /controlled tests and reconciliation have been reviewed/);
  assert.match(text([byId('publish-after-approval')]), /do not publish a theme or automatically activate customer payments/);
  assert.match(text(steps), /does not activate payments or override disabled controls/);
});

test('storage keys are deterministic, bounded, versioned and isolate both store ID and domain', () => {
  assert.match(key, /shopify-walkthrough:v1:/);
  assert.equal(key, walkthroughStorageKey('synthetic-store-a', 'walkthrough-fixture.myshopify.com'));
  assert.notEqual(key, walkthroughStorageKey('synthetic-store-b', 'walkthrough-fixture.myshopify.com'));
  assert.notEqual(key, walkthroughStorageKey('synthetic-store-a', 'other-fixture.myshopify.com'));
  for (const [id, domain] of [
    ['', 'walkthrough-fixture.myshopify.com'], ['x'.repeat(129), 'walkthrough-fixture.myshopify.com'],
    ['id:secret', 'walkthrough-fixture.myshopify.com'], ['id', 'https://walkthrough-fixture.myshopify.com'],
    ['id', 'walkthrough-fixture.myshopify.com?nonce=synthetic'], ['id', 'Walkthrough.myshopify.com'],
    ['id', `${'x'.repeat(64)}.myshopify.com`], ['id', 'example.test'],
    ['id\n', 'walkthrough-fixture.myshopify.com'], ['id', 'walkthrough-fixture.myshopify.com\n'],
  ]) assert.equal(walkthroughStorageKey(id, domain), '', `${JSON.stringify([id, domain])}`);
  assert.ok(walkthroughStorageKey('x'.repeat(128), `${'x'.repeat(63)}.myshopify.com`).length < 256);
});

test('storage round-trip persists exactly version, stepId and open; no app objects or secret fields', () => {
  const storage = memoryStorage();
  assert.equal(writeWalkthroughProgress(storage, key, 'confirm-store', true, steps), true);
  assert.deepEqual(JSON.parse(storage.values.get(key)!), { version: 1, stepId: 'confirm-store', open: true });
  assert.deepEqual(readWalkthroughProgress(storage, key, steps), { version: 1, stepId: 'confirm-store', open: true });
  assert.equal(writeWalkthroughProgress(storage, key, 'sync-snapshots', false, steps), true);
  assert.deepEqual(readWalkthroughProgress(storage, key, steps), { version: 1, stepId: 'sync-snapshots', open: false });
  assert.doesNotMatch(storage.values.get(key)!, /credentials|callback|nonce|url|app|completed|verified/i);
});

test('inserting customer-data access preserves every existing saved position by step ID', () => {
  for (const saved of [false, true]) {
    const current = shopifyWalkthroughSteps({ ...app, saved });
    const previous = current.filter(step => step.id !== 'customer-data-access');
    assert.equal(previous.length, 20);
    assert.equal(current.findIndex(step => step.id === 'app-credentials'), previous.findIndex(step => step.id === 'app-credentials') + 1);
    for (const step of previous) {
      for (const open of [false, true]) {
        const storage = memoryStorage();
        assert.equal(writeWalkthroughProgress(storage, key, step.id, open, previous), true);
        assert.deepEqual(readWalkthroughProgress(storage, key, current), { version: 1, stepId: step.id, open });
      }
    }
  }
});

test('a saved position for another store or domain is not restored', () => {
  const storage = memoryStorage();
  assert.equal(writeWalkthroughProgress(storage, key, 'confirm-store', true, steps), true);
  assert.equal(readWalkthroughProgress(storage, walkthroughStorageKey('synthetic-store-b', 'walkthrough-fixture.myshopify.com'), steps), null);
  assert.equal(readWalkthroughProgress(storage, walkthroughStorageKey('synthetic-store-a', 'other-fixture.myshopify.com'), steps), null);
  assert.equal(storage.values.size, 1);
});

test('missing, null and blocked storage fail safely', () => {
  assert.equal(readWalkthroughProgress(null, key, steps), null);
  assert.equal(writeWalkthroughProgress(null, key, 'confirm-store', true, steps), false);
  assert.equal(readWalkthroughProgress(memoryStorage(), key, steps), null);
  const blocked = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('quota'); } };
  assert.equal(readWalkthroughProgress(blocked, key, steps), null);
  assert.equal(writeWalkthroughProgress(blocked, key, 'confirm-store', true, steps), false);
});

test('invalid keys, step IDs and nonboolean open values never cause a storage operation', () => {
  const storage = { getItem() { assert.fail('must not read'); }, setItem() { assert.fail('must not write'); } };
  for (const badKey of ['', 'unversioned', `${key}:foreign`, key.replace(':v1:', ':v2:')]) {
    assert.equal(readWalkthroughProgress(storage, badKey, steps), null);
    assert.equal(writeWalkthroughProgress(storage, badKey, 'confirm-store', true, steps), false);
  }
  for (const stepId of ['unknown-step', '', 'x'.repeat(97), 'connect-shopify?nonce=synthetic']) {
    assert.equal(writeWalkthroughProgress(storage, key, stepId, true, steps), false);
  }
  assert.equal(writeWalkthroughProgress(storage, key, 'confirm-store', 'true' as unknown as boolean, steps), false);
});

test('malformed, oversized, duplicate-key, wrong-version and wrongly typed progress is rejected', () => {
  const storage = memoryStorage();
  for (const raw of [
    '', '{', 'null', '[]', 'true', '"text"', ' '.repeat(513),
    '{"version":1,"stepId":"confirm-store"}',
    '{"version":2,"stepId":"confirm-store","open":true}',
    '{"version":"1","stepId":"confirm-store","open":true}',
    '{"version":1,"stepId":1,"open":true}',
    '{"version":1,"stepId":"confirm-store","open":"true"}',
    '{"version":1,"stepId":"unknown-step","open":true}',
    '{"version":1,"version":1,"stepId":"confirm-store","open":true}',
    '{"version":1,"ver\\u0073ion":1,"stepId":"confirm-store","open":true}',
  ]) {
    storage.values.set(key, raw);
    assert.equal(readWalkthroughProgress(storage, key, steps), null, raw.slice(0, 100));
  }
});

test('foreign-store metadata and every extra sensitive or completion field are rejected', () => {
  const storage = memoryStorage();
  for (const field of ['storeId', 'shopDomain', 'completed', 'verified', 'credentials', 'clientSecret', 'callback', 'nonce', 'url', 'app', '__proto__']) {
    storage.values.set(key, `{"version":1,"stepId":"confirm-store","open":true,"${field}":"synthetic"}`);
    assert.equal(readWalkthroughProgress(storage, key, steps), null, field);
  }
});

test('legacy branch cannot restore a removed merchant-app page', () => {
  const storage = memoryStorage();
  for (const stepId of ['app-credentials', 'customer-data-access']) {
    assert.equal(writeWalkthroughProgress(storage, key, stepId, true, steps), true);
    assert.equal(readWalkthroughProgress(storage, key, shopifyWalkthroughSteps(null)), null);
  }
});

test('restoring progress including the final page never verifies a missing or unconnected status', () => {
  const storage = memoryStorage();
  assert.equal(writeWalkthroughProgress(storage, key, 'publish-after-approval', true, steps), true);
  assert.ok(readWalkthroughProgress(storage, key, steps));
  assert.equal(walkthroughVerified(byId('connect-shopify'), null), false);
  assert.equal(walkthroughVerified(byId('connect-shopify'), status({ connected: false })), false);
  assert.equal(walkthroughVerified(byId('publish-after-approval'), status()), false);
});

test('a real server connection is display-verifiable with no saved progress', () => {
  assert.equal(readWalkthroughProgress(memoryStorage(), key, steps), null);
  assert.equal(walkthroughVerified(byId('connect-shopify'), status()), true);
  assert.equal(walkthroughVerified(byId('sync-snapshots'), status()), true);
});

test('connection requires actual configured and connected booleans, connected status and a valid exact domain', () => {
  const connection = byId('connect-shopify');
  for (const current of [
    status({ configured: false }), status({ connected: false }),
    status({ configured: 'true' as unknown as boolean }), status({ connected: 1 as unknown as boolean }),
    ...['authorization_pending', 'revoked', 'uninstalled', 'redacted', 'reauthorization_required', 'Connected'].map(value => status({ status: value })),
    ...['', 'example.test', 'https://walkthrough-fixture.myshopify.com', 'Walkthrough.myshopify.com', 'walkthrough-fixture.myshopify.com\n'].map(shopDomain => status({ shopDomain })),
    status({ merchantApp: { ...app, ready: false } }),
  ]) assert.equal(walkthroughVerified(connection, current), false, JSON.stringify(current));
});

test('granted scopes are exact, unordered and cannot be duplicates, malformed, subsets or extras', () => {
  const connection = byId('connect-shopify');
  assert.equal(walkthroughVerified(connection, status({ scopes: ['read_orders', 'read_products'] })), true);
  for (const scopes of [[], ['read_products'], ['read_products', 'read_orders', 'read_orders'],
    ['read_products', 'read_orders', 'write_products'], ['read_products', 'read_orders', 'write_orders'],
    ['read_products', ' read_orders'], ['read_products', 'read_orders,write_orders'],
    ['read_products', null as unknown as string], 'read_products,read_orders' as unknown as string[]]) {
    assert.equal(walkthroughVerified(connection, status({ scopes })), false, JSON.stringify(scopes));
  }
});

test('paid scope comparison recognizes write_orders implies read_orders but rejects arbitrary permissions', () => {
  const connection = byId('connect-shopify');
  for (const requested of [['read_products', 'read_orders', 'write_orders'], ['read_products', 'write_orders']]) {
    for (const granted of [['write_orders', 'read_products'], ['read_orders', 'write_orders', 'read_products']]) {
      assert.equal(walkthroughVerified(connection, status({ merchantApp: { ...app, scopes: requested }, scopes: granted, orderWriteRequested: true })), true);
    }
  }
  const paidApp = { ...app, scopes: ['read_products', 'read_orders', 'write_orders'] };
  for (const scopes of [['read_products', 'read_orders'], ['read_products', 'write_orders', 'write_orders'],
    ['read_products', 'write_orders', 'write_products'], ['read_products', 'read_orders', 'write_orders', 'read_customers']]) {
    assert.equal(walkthroughVerified(connection, status({ merchantApp: paidApp, orderWriteRequested: true, scopes })), false);
  }
  assert.equal(walkthroughVerified(connection, status({ orderWriteRequested: true })), false, 'contradictory requested scopes must not verify');
});

test('malformed required merchant scopes cannot verify even if granted scopes look valid', () => {
  for (const scopes of [[], ['read_products'], ['read_products', 'read_orders', 'read_orders'],
    ['read_products', 'read_orders', 'write_products'], ['read_products', 'write_orders', 'write_customers']]) {
    assert.equal(walkthroughVerified(byId('connect-shopify'), status({ merchantApp: { ...app, scopes } })), false);
  }
});

test('legacy server evidence uses the explicit orderWriteRequested fallback, not a URL or progress flag', () => {
  const connection = byId('connect-shopify', shopifyWalkthroughSteps(null));
  assert.equal(walkthroughVerified(connection, status({ merchantApp: undefined })), true);
  assert.equal(walkthroughVerified(connection, status({ merchantApp: undefined, orderWriteRequested: true, scopes: ['read_products', 'write_orders'] })), true);
  assert.equal(walkthroughVerified(connection, status({ merchantApp: undefined, orderWriteRequested: false, scopes: ['read_products', 'write_orders'] })), false);
});

test('sync accepts only synced or the actual completed server state with timestamp and complete coverage', () => {
  const syncStep = byId('sync-snapshots');
  for (const state of ['synced', 'completed']) {
    assert.equal(walkthroughVerified(syncStep, status({ sync: { state, lastSyncedAt: '2026-12-10T12:00:00Z', products: 0, orders: 0 } })), true);
  }
  for (const state of ['complete', 'success', 'idle', 'never', 'partial', 'running', 'syncing', 'pending', 'failed', 'error']) {
    const current = status(); current.sync.state = state;
    assert.equal(walkthroughVerified(syncStep, current), false, state);
  }
  for (const lastSyncedAt of [null, '', 'not-a-timestamp', 'x'.repeat(65)]) {
    const current = status(); current.sync.lastSyncedAt = lastSyncedAt;
    assert.equal(walkthroughVerified(syncStep, current), false);
  }
  for (const truncated of [true, 'false' as unknown as boolean]) {
    const current = status(); current.sync.truncated = truncated;
    assert.equal(walkthroughVerified(syncStep, current), false);
  }
});

test('a successful historical sync cannot verify a revoked or unconfigured connection', () => {
  for (const current of [status({ configured: false }), status({ connected: false }), status({ status: 'revoked' }), status({ scopes: [] })]) {
    assert.equal(walkthroughVerified(byId('sync-snapshots'), current), false);
  }
});

test('no content-only step is server-verified and returned arrays are independent', () => {
  for (const step of steps.filter(item => !item.verification)) assert.equal(walkthroughVerified(step, status()), false, step.id);
  const first = shopifyWalkthroughSteps(app);
  first[0].paragraphs.push('synthetic local mutation');
  assert.ok(!text(shopifyWalkthroughSteps(app)).includes('synthetic local mutation'));
});
