import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

class MigrationError extends Error {}
const refused = message => { throw new MigrationError(message); };

export async function applyMerchantWhopSchema({
  env = process.env, poolFactory,
  readSchema = () => readFile(new URL('../server/migrations/005_merchant_whop_onboarding.sql', import.meta.url), 'utf8'),
} = {}) {
  if (!env.DATABASE_URL || env.APPLY_MULCH_MERCHANT_WHOP_SCHEMA !== 'yes') {
    refused('An approved existing dashboard database and APPLY_MULCH_MERCHANT_WHOP_SCHEMA=yes are required. No credentials are logged.');
  }
  let pool;
  try {
    const factory = poolFactory ?? (options => import('pg').then(({ Pool }) => new Pool(options)));
    pool = await factory({ connectionString: env.DATABASE_URL, max: 1, connectionTimeoutMillis: 5000, statement_timeout: 30000 });
    const prerequisite = await pool.query(`SELECT to_regclass('public.mulch_users') IS NOT NULL
      AND to_regclass('public.mulch_app_stores') IS NOT NULL
      AND to_regclass('public.mulch_shopify_connections') IS NOT NULL
      AND EXISTS(SELECT 1 FROM mulch_schema_migrations WHERE version=3) AS ready`);
    if (prerequisite.rows[0]?.ready !== true) refused('The existing dashboard and complete Shopify schema version 3 are required. No schema was applied.');
    const schema = await readSchema();
    const tables = [...schema.matchAll(/CREATE TABLE\s+(?:IF NOT EXISTS\s+)?(\w+)/gi)].map(match => `public.${match[1]}`);
    if (!tables.length) refused('The merchant Whop schema has no expected tables. No schema was applied.');
    await pool.query(schema);
    const installed = await pool.query('SELECT EXISTS(SELECT 1 FROM mulch_schema_migrations WHERE version=5) AS ready');
    const structures = await pool.query('SELECT name,to_regclass(name) IS NOT NULL AS ready FROM unnest($1::text[]) AS name', [tables]);
    if (installed.rows[0]?.ready !== true || structures.rows.length !== tables.length || structures.rows.some(row => row.ready !== true)) {
      refused('Merchant Whop schema verification did not complete. Reconcile the database result before retrying.');
    }
    return { installed: true, version: 5, tables: tables.length };
  } catch (error) {
    if (error instanceof MigrationError) throw error;
    refused('Merchant Whop schema installation could not be confirmed. No provider calls were made. Reconcile the database result before retrying.');
  } finally {
    if (pool) {
      try { await pool.end(); }
      catch { refused('The migration connection did not close normally. Reconcile the database result before retrying.'); }
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await applyMerchantWhopSchema();
    console.log(`Explicit merchant Whop schema version ${result.version} installed and verified. No provider calls, charges or automatic startup migration.`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
