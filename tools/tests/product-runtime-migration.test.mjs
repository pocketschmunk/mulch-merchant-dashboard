import test from 'node:test';
import assert from 'node:assert/strict';
import { applyProductRuntimeSchemas, RUNTIME_SCHEMAS } from '../migrate-product-runtimes.mjs';
const env = { RENDER_SERVICE_ID: 'srv-dc3mffl9el5s738v1960', APP_ORIGIN: 'https://mulch-merchant-dashboard.onrender.com', DATABASE_URL: 'synthetic-fixture-only' };
function fixture() {
  const calls = [];
  return { calls, poolFactory: async () => ({ async query(sql, values) {
    calls.push({ sql, values });
    if (sql.includes('version=8')) return { rows: [{ ready: true }] };
    if (sql.includes('WHERE version=21')) return { rows: [{ ready: true }] };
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
test('product schemas also accept canonical https://app.mulchcheckout.com origin', async () => {
  const f = fixture();
  const branded = { ...env, APP_ORIGIN: 'https://app.mulchcheckout.com' };
  const result = await applyProductRuntimeSchemas({ ...f, env: branded, approved: true });
  assert.equal(result.installed, true);
  assert.equal(result.providerOperations, 0);
  assert.equal(result.financialActivation, false);
});
test('destructive or unrelated schema text stops before any schema is submitted', async () => {
  for (const sql of ['DROP TABLE mulch_app_stores;', 'CREATE TABLE other_service(id int);', 'CREATE TABLE mulch_x(id int); DELETE FROM mulch_app_stores;', 'CREATE TABLE mulch_x(id int); TRUNCATE mulch_x;']) {
    const f = fixture();
    await assert.rejects(applyProductRuntimeSchemas({ ...f, env, approved: true, readSchema: async () => sql }));
    assert.equal(f.calls.filter(call => call.sql && !call.sql.includes('version=8')).length, 0);
    assert.deepEqual(f.calls.at(-1), { end: true });
  }
});

test('only reviewed migration21 may alter the existing subscription tables without creating a table',async()=>{
  const sql='BEGIN; ALTER TABLE mulch_customer_subscriptions ADD COLUMN trial_ends_at timestamptz; ALTER TABLE mulch_customer_subscription_cycles ADD CONSTRAINT synthetic_test_check CHECK(true); INSERT INTO mulch_schema_migrations(version) VALUES(21) ON CONFLICT DO NOTHING; COMMIT;';
  const f=fixture(),fallback=f.readSchema;
  const result=await applyProductRuntimeSchemas({...f,env,approved:true,readSchema:file=>file==='021_subscription_offer_extensions.sql'?sql:fallback(file)});
  assert.equal(result.schemas.find(s=>s.file==='021_subscription_offer_extensions.sql').tables,2);
  for(const invalid of [sql.replace('mulch_customer_subscription_cycles','mulch_app_stores'),sql.replace('VALUES(21)','VALUES(24)')]){
    const blocked=fixture();await assert.rejects(applyProductRuntimeSchemas({...blocked,env,approved:true,readSchema:file=>file==='021_subscription_offer_extensions.sql'?invalid:blocked.readSchema(file)}));
    assert.equal(blocked.calls.filter(c=>c.sql?.startsWith('BEGIN')).length,0);
  }
});
