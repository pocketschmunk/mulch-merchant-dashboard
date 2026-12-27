import * as React from 'react';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { renderToStaticMarkup } from 'react-dom/server';
import { ShopifyMerchantAppGuide, ShopifyPanel } from '../src/pages/Shopify';
import { ShopifyWalkthroughDialog } from '../src/components/ShopifySetupWalkthrough';
import { StorefrontConnectorInstall } from '../src/pages/StorefrontConnector';
import { shopifyWalkthroughSteps, shopifyWizardPages } from '../src/lib/shopify-walkthrough';
import { SHOPIFY_WALKTHROUGH_SCREENSHOTS } from '../src/lib/shopify-walkthrough-images';
import { checkoutLoaderScriptTag } from '../src/lib/storefront-connector';
import type { ShopifyStatus } from '../src/types';

const origin = 'https://onboarding-fixture.example.test';
const storeId = '123e4567-e89b-42d3-a456-426614174000';
const app: NonNullable<ShopifyStatus['merchantApp']> = { enabled: true, ready: true, saved: false,
  applicationUrl: origin, callbackUrl: `${origin}/api/shopify/callback`, scopes: ['read_products', 'read_orders'] };
const status: ShopifyStatus = { configured: true, connected: false, status: 'unconnected', shopDomain: 'onboarding-fixture.myshopify.com',
  apiVersion: '2026-10', scopes: [...app.scopes], orderWindowDays: 60, merchantApp: app,
  sync: { state: 'idle', lastSyncedAt: null, products: 0, orders: 0 } };
const panel = (current = status) => renderToStaticMarkup(<ShopifyPanel shopDomain={current.shopDomain}
  view={{ status: current, products: null, orders: null, productsError: '', ordersError: '' }} />);
const dialog = (stepId: string, current = status) => {
  const steps = shopifyWalkthroughSteps(current.merchantApp ?? null), index = steps.findIndex(step => step.id === stepId);
  assert.ok(index >= 0, stepId);
  return renderToStaticMarkup(<ShopifyWalkthroughDialog app={current.merchantApp ?? null} status={current} shopDomain={current.shopDomain}
    storeId={storeId} steps={steps} index={index} onClose={() => {}} onStep={() => {}} onAction={() => {}} />);
};
const textOf = (html: string) => html.replace(/<[^>]*>/g, '');

test('the existing instructions anchor opens a popup instead of rendering the old onboarding list', () => {
  const html = panel();
  assert.match(html, /Welcome — let’s set up your store/);
  assert.match(html, /href="#shopify-app-setup" aria-haspopup="dialog">Begin setup/);
  assert.match(html, /href="#shopify-app-setup" aria-haspopup="dialog">Get instructions/);
  assert.match(html, /id="shopify-app-setup"/);
  assert.doesNotMatch(html, /<ol>|<dialog|Create app → Start from Dev Dashboard/);
  assert.match(html, /<form id="shopify-connection"/);
  assert.match(html, /disabled=""[^>]*>Connect Shopify/);
  assert.match(html, /disabled=""[^>]*>Sync now/);
  assert.match(html, /Configure your app, connect Shopify and add the checkout script in the first stage/);
  assert.doesNotMatch(html, /href="\/dashboard\/settings\/payments"|Open Payments settings/);
});

test('the modal renders one action at a time with accessible structure and reading progress', () => {
  const first = dialog('confirm-store');
  assert.match(first, /<dialog[^>]*aria-modal="true"[^>]*aria-labelledby="shopify-walkthrough-title"/);
  assert.match(first, /Step 1 of 21/);
  assert.match(first, /aria-label="Walkthrough reading progress"/);
  assert.match(first, /disabled=""[^>]*>Back/);
  assert.match(first, />Next<\/button>/);
  assert.match(first, /aria-label="Close setup walkthrough"/);
  assert.doesNotMatch(first, /Copy the App URL|Copy the two connector files|<ol>/);
  const last = dialog('publish-after-approval');
  assert.match(last, /Step 21 of 21/);
  assert.match(last, />Close walkthrough<\/button>/);
  assert.doesNotMatch(last, />Next<\/button>|Setup complete|Payments active/);
});

test('legacy and saved merchants get the same instruction entry without invented app configuration', () => {
  const { merchantApp: _app, ...legacy } = status;
  assert.match(panel(legacy), /href="#shopify-app-setup" aria-haspopup="dialog">Begin setup/);
  assert.match(dialog('connect-shopify', legacy), /does not require creating a merchant app/);
  assert.match(dialog('dedicated-app', { ...status, merchantApp: { ...app, saved: true } }), /Update this store’s saved Shopify app/);
  const text = textOf(dialog('app-credentials', { ...status, merchantApp: { ...app, saved: true } }));
  assert.match(text, /leaving BOTH the Client ID and Client Secret fields blank/);
  assert.match(text, /saved Client Secret is never returned or refilled/);
  assert.match(text, /Client Secret must be different from the Client ID/);
  assert.doesNotMatch(panel({ ...status, connected: true, status: 'connected' }), />Begin setup</);
  assert.match(panel({ ...status, connected: true, status: 'connected' }), />Get instructions</);
});

test('configuration pages copy the exact server-provided URLs and required scopes', () => {
  const html = dialog('app-urls');
  assert.ok(html.includes(`value="${origin}"`));
  assert.ok(html.includes(`value="${app.callbackUrl}"`));
  assert.match(html, />Copy App URL</);
  assert.match(html, />Copy Callback \/ redirect URL</);
  assert.match(dialog('app-version'), /Embedded app OFF/);
  for (const scopes of [['read_products', 'read_orders'], ['read_products', 'read_orders', 'read_all_orders'],
    ['read_products', 'read_orders', 'write_orders', 'read_all_orders']]) {
    const page = dialog('release-app', { ...status, merchantApp: { ...app, scopes } });
    assert.ok(page.includes(`value="${scopes.join(', ')}"`));
    assert.match(page, /no optional scopes/);
    assert.match(page, /Shopify API 2026-10/);
    if (scopes.includes('write_orders')) assert.match(page, /write_orders includes read_orders/);
    else assert.doesNotMatch(page, /write_orders/);
  }
});

test('order-data approval is a distinct instruction, not a claimed server verification', () => {
  const html = dialog('customer-data-access', { ...status, connected: true, status: 'connected' });
  for (const phrase of ['Request Shopify order-data access', 'Dev Dashboard → Apps → same app → Settings → Access requests → Protected customer data access → Manage', 'select Customer data',
    'Request access', 'Selected is not approval', 'Name, Address and Email, not Phone', 'wait until access is granted']) assert.ok(textOf(html).includes(phrase), phrase);
  assert.match(html, /Screenshot coming soon/);
  assert.doesNotMatch(html, /Server confirms Shopify connection|Server confirms read-only sync|data:image/);
  assert.match(panel(), /Before importing orders, this same Shopify app also needs approved Customer data access/);
  assert.doesNotMatch(html + panel(), /Level 2 fields are not needed|Leave the Level 2 fields/);
});

test('technical pages without supplied images retain intentional screenshot placeholders', () => {
  for (const id of ['dedicated-app', 'app-version', 'app-urls', 'customer-data-access', 'duplicate-theme', 'copy-connector-files']) {
    const html = dialog(id);
    assert.match(html, /Screenshot coming soon/);
    assert.match(html, /role="img" aria-label="Screenshot placeholder:/);
    assert.doesNotMatch(html, /<img|src="undefined"|data:image/);
  }
  assert.deepEqual(Object.keys(SHOPIFY_WALKTHROUGH_SCREENSHOTS), ['replace-checkout-controls']);
});

test('a later supplied screenshot supports enlargement and unsafe external image paths are never used', () => {
  try {
    SHOPIFY_WALKTHROUGH_SCREENSHOTS['copy-connector-files'] = { src: '/onboarding/shopify/copy-connector-files.png', alt: 'Redacted theme editor example' };
    const html = dialog('copy-connector-files');
    assert.match(html, /src="\/onboarding\/shopify\/copy-connector-files.png"/);
    assert.match(html, /aria-label="Enlarge screenshot"/);
    SHOPIFY_WALKTHROUGH_SCREENSHOTS['copy-connector-files'] = { src: 'https://untrusted.example.test/image.png', alt: 'Unsafe path' };
    assert.doesNotMatch(dialog('copy-connector-files'), /<img|untrusted\.example/);
  } finally { delete SHOPIFY_WALKTHROUGH_SCREENSHOTS['copy-connector-files']; }
});

test('the supplied code-only placement image exists and the detail step explains Enter and the correct store script', async () => {
  const image = SHOPIFY_WALKTHROUGH_SCREENSHOTS['replace-checkout-controls'];
  assert.equal(image.src, '/onboarding/shopify/checkout-script-placement.webp');
  const bytes = await readFile(new URL(`../public${image.src}`, import.meta.url));
  assert.equal(bytes.subarray(0, 4).toString(), 'RIFF');
  assert.equal(bytes.subarray(8, 12).toString(), 'WEBP');
  assert.ok(bytes.length > 1000);
  const html = dialog('replace-checkout-controls');
  assert.ok(html.includes(`src="${image.src}"`));
  assert.match(html, /aria-label="Enlarge screenshot"/);
  assert.match(textOf(html), /press Enter to create a new line/);
  assert.match(textOf(html), /Keep the existing code unchanged/);
  assert.match(textOf(html), /script copied for your own store, not the URL pictured here/);
  assert.doesNotMatch(html, /Screenshot coming soon|Screenshot placeholder:/);
  const installer = renderToStaticMarkup(<StorefrontConnectorInstall storeId={storeId} shopDomain={status.shopDomain} appOrigin={origin} />);
  assert.match(textOf(installer), /press Enter to create a new line/);
  assert.match(textOf(installer), /Keep the existing code unchanged/);
});

test('the primary wizard shows the placement screenshot directly beside script instructions, not only in references', () => {
  const pages = shopifyWizardPages(app);
  for (const connected of [false, true]) {
    const current = { ...status, connected, status: connected ? 'connected' : 'unconnected' };
    const html = renderToStaticMarkup(<ShopifyWalkthroughDialog app={app} status={current} shopDomain={current.shopDomain}
      storeId={storeId} steps={shopifyWalkthroughSteps(app)} pages={pages} index={0}
      onClose={() => {}} onStep={() => {}} onAction={() => {}} />);
    const image = SHOPIFY_WALKTHROUGH_SCREENSHOTS['replace-checkout-controls'];
    const sectionStart = html.indexOf('data-wizard-section="storefront-connector"');
    const imageAt = html.indexOf(`<img src="${image.src}"`, sectionStart);
    const referencesAt = html.indexOf('<details');
    assert.ok(sectionStart >= 0 && imageAt > sectionStart && imageAt < referencesAt);
    assert.equal(html.split(`<img src="${image.src}"`).length - 1, 1);
    assert.match(textOf(html.slice(sectionStart, referencesAt)), /press Enter to create a new line/);
    assert.match(textOf(html.slice(sectionStart, referencesAt)), /script copied for your own store, not the URL pictured here/);
    assert.ok(textOf(html).replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&').replaceAll('&quot;', '"').includes(checkoutLoaderScriptTag(origin, storeId, status.shopDomain)));
    assert.equal(html.slice(sectionStart, referencesAt).includes('<fieldset disabled=""'), !connected);
  }
});

test('theme installation uses the single-line hosted checkout script in theme.liquid with no manual file embed', () => {
  const scriptStep = dialog('download-connector');
  const expectedTag = checkoutLoaderScriptTag(origin, storeId, status.shopDomain);
  assert.match(scriptStep, /<pre><code>/);
  assert.ok(textOf(scriptStep).replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&').replaceAll('&quot;', '"').includes(expectedTag));
  assert.match(scriptStep, /Copy Checkout script/);
  const layout = textOf(dialog('copy-connector-files'));
  assert.match(layout, /Layout → theme\.liquid/);
  assert.match(layout, /No extra asset or snippet files are needed/);
  assert.match(layout, /unpublished duplicate/);
  const paste = textOf(dialog('replace-checkout-controls'));
  assert.match(paste, /right before &lt;\/head&gt;/);
  assert.match(paste, /press Enter to create a new line/);
  assert.match(paste, /cart page, cart drawer and cart notification/);
  assert.doesNotMatch(scriptStep + layout + paste, /assets\/mulch-shopper-checkout|snippets\/mulch-shopper-checkout|INSTALL\.md|cart_form_id/);
});

test('connection and import verification stay based on current server evidence, not reading progress', () => {
  assert.match(dialog('connect-shopify'), /Not verified by current server status/);
  const connected = { ...status, connected: true, status: 'connected' };
  assert.match(dialog('connect-shopify', connected), /Server confirms Shopify connection/);
  assert.match(dialog('sync-snapshots', connected), /Not verified by current server status/);
  assert.match(dialog('sync-snapshots', { ...connected, sync: { ...status.sync, state: 'completed', lastSyncedAt: '2026-12-16T00:00:00Z' } }), /Server confirms read-only sync/);
  assert.match(dialog('sync-snapshots', { ...connected, sync: { ...status.sync, state: 'partial', lastSyncedAt: '2026-12-16T00:00:00Z' } }), /Not verified by current server status/);
});

test('the complete content retains separate fee consent, hosted verification, review and authorized launch', () => {
  const content = shopifyWalkthroughSteps(app).flatMap(step => [step.title, ...step.paragraphs, step.tip ?? '']).join(' ');
  for (const phrase of ['Record fee-policy consent', 'actual registered country', 'Connect payments', 'identity, business and bank details in Whop',
    'Refresh verification', 'Continue verification', 'same store account, not create another one', 'products and variants, tax and shipping',
    'single-line hosted checkout script', 'Layout → theme.liquid', 'no Shop Pay or native Shopify checkout fallback', 'without submitting a payment',
    'Only after explicit authorization', 'reconcile the payment, fees and Shopify order records', 'store review and payment activation are explicitly approved']) assert.ok(content.includes(phrase), phrase);
});

test('credential data never enters the dialog, its progress or screenshot registry', async () => {
  const contaminated = { ...status, merchantApp: { ...app, clientSecret: 'SYNTHETIC_SECRET_MUST_NOT_RENDER', encryptedSecret: 'SYNTHETIC_CIPHERTEXT' } };
  assert.doesNotMatch(dialog('app-credentials', contaminated), /SYNTHETIC_SECRET_MUST_NOT_RENDER|SYNTHETIC_CIPHERTEXT|type="password"/);
  const source = await readFile(new URL('../src/components/ShopifySetupWalkthrough.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /app\.clientSecret|JSON\.stringify\(app|localStorage|fetch\(|startShopifyAuthorization|onConnect\(/);
  assert.match(source, /showModal/);
  assert.match(source, /onCancel=/);
  assert.match(source, /previousFocus\?\.isConnected/);
});

test('deleted copy stays absent and snapshot accounting disclaimer remains fine print', () => {
  const html = panel();
  for (const removed of ['The same onboarding works for test and production stores.', 'Each merchant creates their own app in their store’s organization.',
    'Authorization does not enable native Shopify checkout.', 'Continue in this tab to this store’s Shopify authorization screen.', 'No unattended snapshot-import worker runs.']) assert.ok(!html.includes(removed));
  const disclaimer = 'These snapshots do not contribute to Mulch-verified collected revenue, paid-order counts or fees. Shopify-reported sales appear separately on Home and Analytics. No order writes, payment activation or fulfillment verification are performed by this snapshot import.';
  assert.ok(html.includes(`<p class="fine-print">${disclaimer}</p>`));
  assert.doesNotMatch(renderToStaticMarkup(<ShopifyMerchantAppGuide app={app} />), /<ol>/);
});
