import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';

if (!process.env.DATABASE_URL || process.env.APPLY_MULCH_SHOPIFY_SCHEMA !== 'yes') {
  throw new Error('Explicit existing Mulch dashboard database and APPLY_MULCH_SHOPIFY_SCHEMA=yes are required. No credentials are logged.');
}
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1, connectionTimeoutMillis: 5000, statement_timeout: 30000 });
try {
  const prerequisite = await pool.query("SELECT to_regclass('public.mulch_users') IS NOT NULL AND to_regclass('public.mulch_entitlements') IS NOT NULL AND to_regclass('public.mulch_app_stores') IS NOT NULL AS ready");
  if (prerequisite.rows[0]?.ready !== true) throw new Error('Existing Mulch dashboard schemas are required; refusing any unrelated database.');
  await pool.query(await readFile(new URL('../server/migrations/003_shopify.sql', import.meta.url), 'utf8'));
  const installed = await pool.query('SELECT EXISTS(SELECT 1 FROM mulch_schema_migrations WHERE version=3) AS ready');
  if (installed.rows[0]?.ready !== true) throw new Error('Shopify schema verification failed. No provider calls or charges were made.');
  console.log('Explicit additive Shopify schema version 3 installed. No provider calls or charges; normal startup remains migration-free.');
} finally {
  await pool.end();
}
