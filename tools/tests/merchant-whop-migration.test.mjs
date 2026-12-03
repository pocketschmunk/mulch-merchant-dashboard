import test from 'node:test';
import assert from 'node:assert/strict';
import { applyMerchantWhopSchema } from '../migrate-merchant-whop.mjs';

const env = { DATABASE_URL: 'postgres://unit-fixture.invalid/not-a-real-database', APPLY_MULCH_MERCHANT_WHOP_SCHEMA: 'yes' };
const sql = 'BEGIN; CREATE TABLE IF NOT EXISTS fixture_binding(id uuid); CREATE TABLE fixture_links(id uuid); INSERT INTO mulch_schema_migrations(version) VALUES(5); COMMIT;';
function fixture({ prerequisite = true, installed = true, structures = true, throwAt = -1 } = {}) {
  const calls = []; let ended = false;
  const pool = {
    async query(text, values) {
      calls.push({ text, values });
      if (calls.length === throwAt) throw new Error('SYNTHETIC_PRIVATE_CONNECTION_DETAILS');
      if (calls.length === 1) return { rows: [{ ready: prerequisite }] };
      if (calls.length === 2) return { rows: [] };
      if (calls.length === 3) return { rows: [{ ready: installed }] };
      return { rows: ['public.fixture_binding', 'public.fixture_links'].map(name => ({ name, ready: structures })) };
    },
    async end() { ended = true; },
  };
  return { calls, pool, get ended() { return ended; } };
}

test('without both explicit consent and a database no connection is opened', async () => {
  for (const candidate of [{}, { DATABASE_URL: env.DATABASE_URL }, { APPLY_MULCH_MERCHANT_WHOP_SCHEMA: 'yes' }]) {
    let opened = false;
    await assert.rejects(applyMerchantWhopSchema({ env: candidate, poolFactory() { opened = true; } }), /approved existing dashboard/);
    assert.equal(opened, false);
  }
});

test('missing schema3 prerequisites refuse before reading or applying new schema', async () => {
  const f = fixture({ prerequisite: false }); let read = false;
  await assert.rejects(applyMerchantWhopSchema({ env, poolFactory: () => f.pool, readSchema: async () => { read = true; return sql; } }), /version 3/);
  assert.equal(read, false); assert.equal(f.calls.length, 1); assert.equal(f.ended, true);
});

test('only trusted source schema5 is installed then its exact table existence is checked', async () => {
  const f = fixture();
  assert.deepEqual(await applyMerchantWhopSchema({ env, poolFactory: () => f.pool, readSchema: async () => sql }), { installed: true, version: 5, tables: 2 });
  assert.equal(f.calls[1].text, sql);
  assert.deepEqual(f.calls[3].values, [['public.fixture_binding', 'public.fixture_links']]);
  assert.equal(f.ended, true);
});

test('uncertain native PostgreSQL error is sanitized and requires reconciliation, not a replay', async () => {
  const f = fixture({ throwAt: 2 });
  await assert.rejects(applyMerchantWhopSchema({ env, poolFactory: () => f.pool, readSchema: async () => sql }), error => {
    assert.match(error.message, /Reconcile/); assert.doesNotMatch(error.message, /SYNTHETIC_PRIVATE|postgres:/); return true;
  });
  assert.equal(f.calls.length, 2); assert.equal(f.ended, true);
});

test('failed post-install verification never claims successful installation', async () => {
  for (const options of [{ installed: false }, { structures: false }]) {
    const f = fixture(options);
    await assert.rejects(applyMerchantWhopSchema({ env, poolFactory: () => f.pool, readSchema: async () => sql }), /verification did not complete/);
    assert.equal(f.ended, true);
  }
});
