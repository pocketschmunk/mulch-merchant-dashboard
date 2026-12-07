import test from 'node:test';
import assert from 'node:assert/strict';
import { applyShopperOrderSchema } from '../../tools/migrate-shopper-orders.mjs';
const env = { DATABASE_URL: 'postgresql://synthetic-only.invalid/test', APPLY_MULCH_ORDER_SCHEMA: 'yes' };

test('order schemas require explicit consent before creating any database connection', async () => {
  for (const input of [{}, { DATABASE_URL: env.DATABASE_URL }]) {
    await assert.rejects(() => applyShopperOrderSchema({ env: input, poolFactory() { assert.fail('No connection without consent'); } }), /explicit APPLY_MULCH_ORDER_SCHEMA/);
  }
});

test('missing schema6 prevents DDL and closes the existing connection', async () => {
  let queries = 0, closed = 0;
  await assert.rejects(() => applyShopperOrderSchema({ env, poolFactory: () => ({
    async query() { queries++; return { rows: [{ ready: false }] }; }, async end() { closed++; }
  }) }), /schema6/);
  assert.equal(queries, 1); assert.equal(closed, 1);
});

test('only additive schemas7 and8 are applied in order and each is verified before proceeding', async () => {
  const files = [], ddl = [];
  const result = await applyShopperOrderSchema({ env, readSchema: file => { files.push(file); return `CREATE TABLE IF NOT EXISTS synthetic_${files.length}(id text);`; },
    poolFactory: () => ({ async query(sql, values = []) {
      if (sql.startsWith('CREATE TABLE')) { ddl.push(sql); return { rows: [] }; }
      if (sql.startsWith('SELECT name')) return { rows: values[0].map(name => ({ name, ready: true })) };
      return { rows: [{ ready: true }] };
    }, async end() {} }) });
  assert.deepEqual(files, ['007_shopper_orders.sql', '008_shopper_completion.sql']);
  assert.deepEqual(result, { installed: true, versions: [7, 8], tables: 2 }); assert.equal(ddl.length, 2);
});

test('ambiguous DDL result is never automatically retried or followed by another migration', async () => {
  let writes = 0;
  await assert.rejects(() => applyShopperOrderSchema({ env, readSchema: () => 'CREATE TABLE synthetic_order(id text);',
    poolFactory: () => ({ async query(sql) { if (sql.startsWith('CREATE TABLE')) { writes++; throw new Error('PRIVATE_DATABASE_FAILURE'); } return { rows: [{ ready: true }] }; }, async end() {} })
  }), error => /Reconcile before retrying/.test(error.message) && !error.message.includes('PRIVATE_DATABASE_FAILURE'));
  assert.equal(writes, 1);
});
