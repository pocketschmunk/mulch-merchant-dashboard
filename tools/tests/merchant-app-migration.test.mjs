import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { applyMerchantShopifyAppsSchema } from '../migrate-merchant-shopify-apps.mjs';

const env = { DATABASE_URL: 'postgresql://disposable.invalid/mulch_fixture', APPLY_MULCH_MERCHANT_SHOPIFY_APPS_SCHEMA: 'yes' };
const schema = 'BEGIN; CREATE TABLE IF NOT EXISTS fixture_merchant_apps (id integer); INSERT INTO mulch_schema_migrations(version) VALUES(4) ON CONFLICT DO NOTHING; COMMIT;';
function fixture({ prerequisite = true, installed = true, structures = true, failure = false } = {}) {
  const calls = [];
  let ended = false;
  const pool = {
    async query(sql, parameters) {
      calls.push({ sql, parameters });
      if (failure) throw new Error('untrusted database detail with confidential connection information');
      if (sql === schema) return { rows: [] };
      if (sql.includes('version=3')) return { rows: [{ ready: prerequisite }] };
      if (sql.includes('version=4')) return { rows: [{ ready: installed }] };
      if (sql.includes('unnest')) return { rows: [{ name: 'public.fixture_merchant_apps', ready: structures }] };
      throw new Error('Unexpected fixture SQL');
    },
    async end() { ended = true; },
  };
  return { calls, poolFactory: async () => pool, readSchema: async () => schema, ended: () => ended };
}

test('explicit approval and target are required before a pool is created', async () => {
  let calls = 0;
  const poolFactory = async () => { calls++; throw new Error('must not connect'); };
  for (const value of [{}, { DATABASE_URL: env.DATABASE_URL }, { APPLY_MULCH_MERCHANT_SHOPIFY_APPS_SCHEMA: 'yes' }, { ...env, APPLY_MULCH_MERCHANT_SHOPIFY_APPS_SCHEMA: 'true' }]) {
    await assert.rejects(applyMerchantShopifyAppsSchema({ env: value, poolFactory }), /are required/);
  }
  assert.equal(calls, 0);
});

test('a database without the existing Shopify schema cannot be mutated', async () => {
  const f = fixture({ prerequisite: false });
  await assert.rejects(applyMerchantShopifyAppsSchema({ env, ...f }), /No schema was applied/);
  assert.equal(f.calls.length, 1);
  assert.equal(f.ended(), true);
});

test('only the supplied additive schema is applied and its tables and version are verified', async () => {
  const f = fixture();
  assert.deepEqual(await applyMerchantShopifyAppsSchema({ env, ...f }), { installed: true, version: 4, tables: 1 });
  assert.equal(f.calls.filter(call => call.sql === schema).length, 1);
  assert.deepEqual(f.calls.at(-1).parameters, [['public.fixture_merchant_apps']]);
  assert.equal(f.ended(), true);
});

test('an empty schema is rejected before any schema mutation', async () => {
  const f = fixture();
  await assert.rejects(applyMerchantShopifyAppsSchema({ env, ...f, readSchema: async () => '-- empty' }), /No schema was applied/);
  assert.equal(f.calls.length, 1);
});

test('uncertain version or table verification requires reconciliation', async () => {
  for (const options of [{ installed: false }, { structures: false }]) {
    const f = fixture(options);
    await assert.rejects(applyMerchantShopifyAppsSchema({ env, ...f }), /Reconcile the database result/);
    assert.equal(f.ended(), true);
  }
});

test('database error details and connection values are not exposed', async () => {
  const f = fixture({ failure: true });
  await assert.rejects(applyMerchantShopifyAppsSchema({ env, ...f }), error => {
    assert.doesNotMatch(error.message, /confidential|disposable\.invalid|untrusted/);
    assert.match(error.message, /could not be confirmed/);
    return true;
  });
  assert.equal(f.ended(), true);
});

test('normal application startup remains migration-free', async () => {
  const startup = await readFile(new URL('../../server/src/start.js', import.meta.url), 'utf8');
  assert.doesNotMatch(startup, /migrate-merchant-shopify-apps|004_merchant_shopify_apps|applyMerchantShopifyAppsSchema/);
});
