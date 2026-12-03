import test from 'node:test';
import assert from 'node:assert/strict';
import { startWithMerchantOnboardingMigrations } from '../start-with-merchant-onboarding-migrations.mjs';

const env = { APPLY_MULCH_MERCHANT_ONBOARDING_RELEASE: 'yes', DATABASE_URL: 'synthetic-unit-only' };
const report = () => {};

test('no explicit deployment approval means no schema or startup action', async () => {
  const calls = []; const unexpected = async () => { calls.push('unexpected'); };
  await assert.rejects(startWithMerchantOnboardingMigrations({ env: {}, applyShopify: unexpected, applyWhop: unexpected, start: unexpected, report }), /Explicit/);
  assert.deepEqual(calls, []);
});

test('only reviewed schema4 then schema5 run; normal startup follows both confirmed installs', async () => {
  const calls = [];
  await startWithMerchantOnboardingMigrations({ env,
    applyShopify: async ({ env: approved }) => { assert.equal(approved.APPLY_MULCH_MERCHANT_SHOPIFY_APPS_SCHEMA, 'yes'); calls.push(4); return { installed: true, version: 4 }; },
    applyWhop: async ({ env: approved }) => { assert.equal(approved.APPLY_MULCH_MERCHANT_WHOP_SCHEMA, 'yes'); calls.push(5); return { installed: true, version: 5 }; },
    start: async () => { calls.push('start'); }, report,
  });
  assert.deepEqual(calls, [4, 5, 'start']); assert.equal(env.APPLY_MULCH_MERCHANT_SHOPIFY_APPS_SCHEMA, undefined);
});

test('failed or uncertain schema4 never invokes schema5 or starts the app', async () => {
  for (const applyShopify of [async () => { throw new Error('SYNTHETIC_FAILURE'); }, async () => ({ installed: false, version: 4 })]) {
    const calls = [];
    await assert.rejects(startWithMerchantOnboardingMigrations({ env, applyShopify,
      applyWhop: async () => { calls.push(5); }, start: async () => { calls.push('start'); }, report }));
    assert.deepEqual(calls, []);
  }
});

test('failed schema5 never starts or automatically repeats a migration', async () => {
  const calls = [];
  await assert.rejects(startWithMerchantOnboardingMigrations({ env,
    applyShopify: async () => { calls.push(4); return { installed: true, version: 4 }; },
    applyWhop: async () => { calls.push(5); throw new Error('SYNTHETIC_FAILURE'); },
    start: async () => { calls.push('start'); }, report }));
  assert.deepEqual(calls, [4, 5]);
});
