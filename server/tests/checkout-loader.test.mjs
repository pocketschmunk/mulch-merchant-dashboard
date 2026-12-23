import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createApp } from '../src/app.js';
import { buildCheckoutLoader, parseCheckoutLoaderQuery, renderCheckoutLoader } from '../src/checkout-loader.js';

const STORE_ID = '123e4567-e89b-42d3-a456-426614174000';
const SHOP_DOMAIN = 'fixture-store.myshopify.com';
const APP_ORIGIN = 'https://mulch-fixture.example.test';

function dummyApp(env = { APP_ORIGIN }) {
  const pool = { async query() { return { rows: [] }; }, async connect() { throw new Error('unused'); } };
  const auth = {
    configured: true,
    async session() { return null; },
    async handle() { return false; },
    async verifyCsrf() { return false; },
  };
  const entitlements = {
    async access() { return { hasAccess: false }; },
    async refresh() { return { hasAccess: false }; },
  };
  return createApp({ pool, env, auth, entitlements });
}

test('parseCheckoutLoaderQuery validates exact store UUID, canonical shop domain and bare HTTPS origin', () => {
  const parsed = parseCheckoutLoaderQuery(new URL(`https://ignored.invalid/checkout-loader.js?store=${STORE_ID}&shop=${SHOP_DOMAIN}`), APP_ORIGIN);
  assert.deepEqual(parsed, { storeId: STORE_ID, shopDomain: SHOP_DOMAIN, appOrigin: APP_ORIGIN });

  // Parameter order does not matter
  const swapped = parseCheckoutLoaderQuery(new URL(`https://ignored.invalid/checkout-loader.js?shop=${SHOP_DOMAIN}&store=${STORE_ID}`), APP_ORIGIN);
  assert.deepEqual(swapped, parsed);

  for (const query of [
    '',
    `?store=${STORE_ID}`,
    `?shop=${SHOP_DOMAIN}`,
    `?store=${STORE_ID}&shop=${SHOP_DOMAIN}&extra=1`,
    `?store=${STORE_ID}&store=${STORE_ID}&shop=${SHOP_DOMAIN}`,
    `?store=${STORE_ID.toUpperCase()}&shop=${SHOP_DOMAIN}`,
    `?store=not-a-uuid&shop=${SHOP_DOMAIN}`,
    `?store=${STORE_ID}&shop=evil.example.com`,
    `?store=${STORE_ID}&shop=UPPER.myshopify.com`,
    `?store=${STORE_ID}&shop=https://${SHOP_DOMAIN}`,
  ]) {
    assert.throws(() => parseCheckoutLoaderQuery(new URL(`https://ignored.invalid/checkout-loader.js${query}`), APP_ORIGIN),
      error => error.status === 400 && error.code === 'invalid_input', query);
  }

  for (const badOrigin of ['', 'http://insecure.example.test', 'https://example.test/path', 'https://user:pass@example.test']) {
    assert.throws(() => parseCheckoutLoaderQuery(new URL(`https://ignored.invalid/checkout-loader.js?store=${STORE_ID}&shop=${SHOP_DOMAIN}`), badOrigin),
      error => error.status === 503 && error.code === 'loader_unavailable', badOrigin);
  }
});

test('renderCheckoutLoader generates valid JS with store/shop binding, CSS guard and itemsFromCart parity', async () => {
  const js = renderCheckoutLoader({ storeId: STORE_ID, shopDomain: SHOP_DOMAIN, appOrigin: APP_ORIGIN });
  assert.doesNotThrow(() => new Function(js));
  assert.ok(js.includes(`const storeId = ${JSON.stringify(STORE_ID)};`));
  assert.ok(js.includes(`const shopDomain = ${JSON.stringify(SHOP_DOMAIN)};`));
  assert.ok(js.includes(`const origin = ${JSON.stringify(APP_ORIGIN)};`));
  assert.ok(js.includes('Checkout with Mulch'));
  assert.ok(js.includes('shopify-accelerated-checkout'));
  assert.ok(js.includes('/checkout/store/${storeId}#cart=${fragment}'));

  // Verify itemsFromCart parity with the reviewed storefront connector
  const embedJs = await readFile(new URL('../../shopify-custom-app/extensions/mulch-checkout/assets/mulch-checkout-embed.js', import.meta.url), 'utf8');
  const extractItemsFromCart = source => {
    const match = source.match(/function itemsFromCart\(cart\) \{[\s\S]*?\n  \}/);
    assert.ok(match, 'itemsFromCart must exist');
    return match[0].replace(/\s*\/\/[^\n]*/g, '').replace(/\s+/g, ' ').trim();
  };
  assert.equal(extractItemsFromCart(js), extractItemsFromCart(embedJs));
});

test('GET and HEAD /checkout-loader.js serve cross-origin JS and reject invalid requests', async () => {
  const server = dummyApp();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    const ok = await fetch(`${base}/checkout-loader.js?store=${STORE_ID}&shop=${SHOP_DOMAIN}`);
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('content-type'), 'text/javascript; charset=utf-8');
    assert.equal(ok.headers.get('cross-origin-resource-policy'), 'cross-origin');
    assert.equal(ok.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(ok.headers.get('cache-control'), 'public, max-age=300');
    const body = await ok.text();
    assert.equal(body, buildCheckoutLoader(new URL(`${base}/checkout-loader.js?store=${STORE_ID}&shop=${SHOP_DOMAIN}`), APP_ORIGIN).body.toString('utf8'));

    const head = await fetch(`${base}/checkout-loader.js?store=${STORE_ID}&shop=${SHOP_DOMAIN}`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');
    assert.equal(Number(head.headers.get('content-length')), Buffer.byteLength(body));

    const bad = await fetch(`${base}/checkout-loader.js?store=bad&shop=${SHOP_DOMAIN}`);
    assert.equal(bad.status, 400);

    const post = await fetch(`${base}/checkout-loader.js?store=${STORE_ID}&shop=${SHOP_DOMAIN}`, { method: 'POST' });
    assert.equal(post.status, 404);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
