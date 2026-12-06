import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { applyShopperSchema } from '../../tools/migrate-shopper-checkout.mjs';

test('shopper schema installer requires explicit consent and existing prerequisites, logs no credentials', async () => {
  let connected = false;
  await assert.rejects(applyShopperSchema({ env: { DATABASE_URL: 'PRIVATE_SYNTHETIC' }, poolFactory() { connected = true; } }), /explicit APPLY_MULCH_SHOPPER_SCHEMA/);
  assert.equal(connected, false);
  let ended = false;
  await assert.rejects(applyShopperSchema({ env: { DATABASE_URL: 'PRIVATE_SYNTHETIC', APPLY_MULCH_SHOPPER_SCHEMA: 'yes' }, poolFactory: async () => ({ query: async () => ({ rows: [{ ready: false }] }), end: async () => { ended = true; } }) }), error => /No schema was applied/.test(error.message) && !error.message.includes('PRIVATE_'));
  assert.equal(ended, true);
});
test('explicit installer verifies additive tables/version and normal startup stays migration free', async () => {
  const queries = []; let ended = false;
  const result = await applyShopperSchema({ env: { DATABASE_URL: 'PRIVATE_SYNTHETIC', APPLY_MULCH_SHOPPER_SCHEMA: 'yes' },
    readSchema: async () => 'CREATE TABLE a(id uuid); CREATE TABLE b(id uuid); CREATE TABLE c(id uuid);', poolFactory: async () => ({
      query: async (sql, values) => { queries.push(sql); return sql.startsWith('SELECT name,') ? { rows: values[0].map(name => ({ name, ready: true })) } : { rows: [{ ready: true }] }; },
      end: async () => { ended = true; }
    }) });
  assert.deepEqual(result, { installed: true, version: 6, tables: 3 }); assert.equal(ended, true); assert.equal(queries.length, 4);
  const startup = await readFile(new URL('../src/start.js', import.meta.url), 'utf8'); assert.doesNotMatch(startup, /migrate|APPLY_MULCH_SHOPPER/);
  const wrapper = await readFile(new URL('../../tools/start-with-shopper-migration.mjs', import.meta.url), 'utf8');
  assert.match(wrapper, /srv-dc3mffl9el5s738v1960/); assert.match(wrapper, /RENDER_SERVICE_ID/);
});
