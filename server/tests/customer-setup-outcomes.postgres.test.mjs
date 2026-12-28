import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

test('setup outcome migration is additive, bounded and write-once in isolated PostgreSQL', { skip: process.env.TEST_ALLOW_ISOLATED_DATABASE !== 'yes' }, async () => {
  assert.equal(process.env.TEST_ALLOW_ISOLATED_DATABASE, 'yes');
  const url = new URL(process.env.TEST_DATABASE_URL);
  assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname));
  assert.match(url.pathname, /_test$/);
  assert.ok(url.port && !url.search && !url.hash);
  const schema = `setup_outcome_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url.href, max: 1 });
  let pool;
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new pg.Pool({ connectionString: url.href, options: `-c search_path=${schema}`, max: 1 });
    await pool.query('CREATE TABLE mulch_schema_migrations(version integer PRIMARY KEY); CREATE TABLE mulch_customer_setup_intents(id uuid PRIMARY KEY);');
    const sql = await readFile(new URL('../migrations/031_customer_setup_outcomes.sql', import.meta.url), 'utf8');
    await pool.query(sql);
    const id = randomUUID(), outcome = JSON.stringify({ version: 1, kind: 'http_error', httpStatus: 400, reason: 'provider_refused' });
    await pool.query('INSERT INTO mulch_customer_setup_intents VALUES($1)', [id]);
    await pool.query('INSERT INTO mulch_customer_setup_outcomes(setup_id,outcome) VALUES($1,$2)', [id, outcome]);
    await pool.query('INSERT INTO mulch_customer_setup_outcomes(setup_id,outcome) VALUES($1,$2) ON CONFLICT DO NOTHING', [id, '{}']);
    assert.equal((await pool.query('SELECT outcome FROM mulch_customer_setup_outcomes WHERE setup_id=$1', [id])).rows[0].outcome, outcome);
    await assert.rejects(pool.query("UPDATE mulch_customer_setup_outcomes SET outcome='{}' WHERE setup_id=$1", [id]), /cannot be changed or deleted/);
    await assert.rejects(pool.query('DELETE FROM mulch_customer_setup_outcomes WHERE setup_id=$1', [id]), /cannot be changed or deleted/);
    const other = randomUUID(); await pool.query('INSERT INTO mulch_customer_setup_intents VALUES($1)', [other]);
    await assert.rejects(pool.query('INSERT INTO mulch_customer_setup_outcomes(setup_id,outcome) VALUES($1,$2)', [other, 'x'.repeat(2049)]), /check constraint/);
    await pool.query(sql);
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM mulch_customer_setup_intents')).rows[0].count, 2);
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM mulch_customer_setup_outcomes')).rows[0].count, 1);
    assert.equal((await pool.query('SELECT version FROM mulch_schema_migrations')).rows[0].version, 31);
  } finally {
    if (pool) await pool.end();
    try { await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); } finally { await admin.end(); }
  }
});
