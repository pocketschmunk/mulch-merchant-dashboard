import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
class MigrationError extends Error {}
const refused = message => { throw new MigrationError(message); };
export async function applyShopperSchema({ env = process.env, poolFactory,
  readSchema = () => readFile(new URL('../server/migrations/006_shopper_checkout.sql', import.meta.url), 'utf8') } = {}) {
  if (!env.DATABASE_URL || env.APPLY_MULCH_SHOPPER_SCHEMA !== 'yes') refused('The existing dashboard database and explicit APPLY_MULCH_SHOPPER_SCHEMA=yes are required. No credentials are logged.');
  let pool;
  try {
    const factory = poolFactory ?? (options => import('pg').then(({ Pool }) => new Pool(options)));
    pool = await factory({ connectionString: env.DATABASE_URL, max: 1, connectionTimeoutMillis: 5000, statement_timeout: 30000 });
    const prerequisite = await pool.query(`SELECT to_regclass('public.mulch_app_stores') IS NOT NULL
      AND to_regclass('public.mulch_fee_stores') IS NOT NULL AND to_regclass('public.mulch_fee_attempts') IS NOT NULL
      AND to_regclass('public.mulch_merchant_whop_accounts') IS NOT NULL
      AND EXISTS(SELECT 1 FROM mulch_schema_migrations WHERE version=3)
      AND EXISTS(SELECT 1 FROM mulch_schema_migrations WHERE version=5) AS ready`);
    if (prerequisite.rows[0]?.ready !== true) refused('The existing complete dashboard, fee ledger and merchant schema3/5 are required. No schema was applied.');
    const schema = await readSchema();
    const tables = [...schema.matchAll(/CREATE TABLE\s+(?:IF NOT EXISTS\s+)?(\w+)/gi)].map(match => `public.${match[1]}`);
    if (tables.length !== 3) refused('The expected additive shopper schema was not found. No schema was applied.');
    await pool.query(schema);
    const installed = await pool.query('SELECT EXISTS(SELECT 1 FROM mulch_schema_migrations WHERE version=6) AS ready');
    const structures = await pool.query('SELECT name,to_regclass(name) IS NOT NULL AS ready FROM unnest($1::text[]) AS name', [tables]);
    if (installed.rows[0]?.ready !== true || structures.rows.length !== tables.length || structures.rows.some(row => row.ready !== true)) refused('Shopper schema installation could not be confirmed. Reconcile the database result before retrying.');
    return { installed: true, version: 6, tables: tables.length };
  } catch (error) {
    if (error instanceof MigrationError) throw error;
    refused('Shopper schema installation could not be confirmed. No provider requests or payments were made. Reconcile before retrying.');
  } finally {
    if (pool) { try { await pool.end(); } catch { refused('The migration connection did not close normally. Reconcile before retrying.'); } }
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { const result = await applyShopperSchema(); console.log(`Explicit shopper schema${result.version} installed and verified. No provider calls or payment activation.`); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
