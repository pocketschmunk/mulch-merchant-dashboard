import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { privacyConfiguration, privacyShop } from '../shopify-privacy.mjs';
import { encryptPrivacyExport, decryptPrivacyExport } from '../../server/src/shopify-privacy.js';
import { TEST_SHOP } from '../../server/src/shopify-security.js';

const enabled = { SHOPIFY_MERCHANT_APPS_ENABLED: 'yes', SHOPIFY_ALLOWED_SHOPS: 'paid-owned' };
const shop = 'privacy-fixture.myshopify.com';

test('default and partial opt-in preserve the exact TEST-only privacy scope', () => {
  for (const env of [{}, { SHOPIFY_MERCHANT_APPS_ENABLED: 'yes' }, { SHOPIFY_ALLOWED_SHOPS: 'paid-owned' }]) {
    assert.equal(privacyShop(TEST_SHOP, env), TEST_SHOP);
    assert.throws(() => privacyShop(shop, env));
  }
});

test('both explicit flags permit only canonical merchant domains', () => {
  assert.equal(privacyShop(shop, enabled), shop);
  for (const value of [shop.toUpperCase(), ` ${shop}`, `https://${shop}`, `${shop}.evil.test`, 'other.example.test', 'x.myshopify.com/path']) assert.throws(() => privacyShop(value, enabled));
});

test('merchant exports remain AES-authenticated to the exact shop, store and request', () => {
  const key = randomBytes(32); const config = privacyConfiguration(enabled);
  const binding = { shop_domain: shop, shop_id: 'gid://shopify/Shop/123', store_id: randomUUID(), request_id: '100' };
  const value = { source: 'shopify-read-only', shopDomain: shop, shopId: binding.shop_id, storeId: binding.store_id, requestId: '100', snapshotId: null, snapshotState: 'never', truncated: false, orders: [] };
  const ciphertext = encryptPrivacyExport(key, value, binding, config);
  assert.deepEqual(decryptPrivacyExport(key, ciphertext, binding, config), value);
  assert.throws(() => decryptPrivacyExport(key, ciphertext, binding));
  assert.throws(() => decryptPrivacyExport(key, ciphertext, { ...binding, store_id: randomUUID() }, config));
});

test('CLI decryption and locking use the same explicit actual-domain scope without an HTTP/public route', async () => {
  const source = await readFile(new URL('../shopify-privacy.mjs', import.meta.url), 'utf8');
  assert.match(source, /decryptPrivacyExport\(key, row.export_ciphertext, row, privacyConfiguration\(process.env\)\)/);
  assert.match(source, /mulch-shopify:\$\{shop\}/);
  assert.match(source, /open\(options.get\('--output'\), 'wx', 0o600\)/);
  assert.doesNotMatch(source, /fetch\(|sendMail|createServer|shopify:\$\{TEST_SHOP\}/);
});
