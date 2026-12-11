import test from 'node:test';
import assert from 'node:assert/strict';
import { applyProductRuntimeSchemas, RUNTIME_SCHEMAS } from '../migrate-product-runtimes.mjs';
const env = { RENDER_SERVICE_ID: 'srv-dc3mffl9el5s738v1960', APP_ORIGIN: 'https://mulch-merchant-dashboard.onrender.com', DATABASE_URL: 'synthetic-fixture-only' };
function fixture() {
  const calls = [];
  return { calls, poolFactory: async () => ({ async query(sql, values) {
    calls.push({ sql, values });
    if (sql.includes('version=8')) return { rows: [{ ready: true }] };
    if (sql.startsWith('SELECT name')) return { rows: values[0].map(name => ({ name, ready: true })) };
    return { rows: [] };
  }, async end() { calls.push({ end: true }); } }), readSchema: async file => `BEGIN; CREATE TABLE IF NOT EXISTS mulch_runtime_${file.slice(0,3)}(id uuid PRIMARY KEY); COMMIT;` };
}
test('product schemas require explicit approval and exact dashboard identity before connecting', async () => {
  for (const change of [{ approved: false }, { env: { ...env, RENDER_SERVICE_ID: 'wrong' } }, { env: { ...env, APP_ORIGIN: 'https://wrong.example.test' } }, { env: { ...env, DATABASE_URL: '' } }]) {
    const f = fixture();
    await assert.rejects(applyProductRuntimeSchemas({ ...f, env, approved: true, ...change }));
    assert.deepEqual(f.calls, []);
  }
});
test('all additive schemas are prepared, installed and table-verified without provider or gate changes', async () => {
  const f = fixture(); const before = structuredClone(env);
  const result = await applyProductRuntimeSchemas({ ...f, env, approved: true });
  assert.equal(result.installed, true);
  assert.deepEqual(result.schemas.map(item => item.file), [...RUNTIME_SCHEMAS]);
  assert.equal(result.providerOperations, 0);
  assert.equal(result.financialActivation, false);
  assert.deepEqual(env, before);
  assert.equal(f.calls.filter(call => call.sql?.startsWith('BEGIN')).length, RUNTIME_SCHEMAS.length);
  assert.deepEqual(f.calls.at(-1), { end: true });
});
test('destructive or unrelated schema text stops before any schema is submitted', async () => {
  for (const sql of ['DROP TABLE mulch_app_stores;', 'CREATE TABLE other_service(id int);', 'CREATE TABLE mulch_x(id int); DELETE FROM mulch_app_stores;', 'CREATE TABLE mulch_x(id int); TRUNCATE mulch_x;']) {
    const f = fixture();
    await assert.rejects(applyProductRuntimeSchemas({ ...f, env, approved: true, readSchema: async () => sql }));
    assert.equal(f.calls.filter(call => call.sql && !call.sql.includes('version=8')).length, 0);
    assert.deepEqual(f.calls.at(-1), { end: true });
  }
});
