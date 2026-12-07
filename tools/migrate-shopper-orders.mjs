import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
class MigrationError extends Error {}
const refuse = message => { throw new MigrationError(message); };
export async function applyShopperOrderSchema({ env = process.env, poolFactory,
  readSchema = file => readFile(new URL(`../server/migrations/${file}`, import.meta.url), 'utf8') } = {}) {
  if (!env.DATABASE_URL || env.APPLY_MULCH_ORDER_SCHEMA !== 'yes') refuse('The existing dashboard database and explicit APPLY_MULCH_ORDER_SCHEMA=yes are required. No credentials are logged.');
  let pool;
  try {
    const factory = poolFactory ?? (options => import('pg').then(({ Pool }) => new Pool(options)));
    pool = await factory({ connectionString: env.DATABASE_URL, max: 1, connectionTimeoutMillis: 5000, statement_timeout: 30000 });
    const prerequisite = await pool.query(`SELECT to_regclass('public.mulch_shopper_checkouts') IS NOT NULL
      AND to_regclass('public.mulch_fee_attempts') IS NOT NULL AND to_regclass('public.mulch_shopify_connections') IS NOT NULL
      AND EXISTS(SELECT 1 FROM mulch_schema_migrations WHERE version=6) AS ready`);
    if (prerequisite.rows[0]?.ready !== true) refuse('The existing complete dashboard, fee ledger, Shopify connection and shopper schema6 are required. No schema was applied.');
    const installed = [];
    for (const [file, version] of [['007_shopper_orders.sql', 7], ['008_shopper_completion.sql', 8]]) {
      const schema = await readSchema(file);
      const tables = [...schema.matchAll(/CREATE TABLE\s+(?:IF NOT EXISTS\s+)?(\w+)/gi)].map(match => `public.${match[1]}`);
      if (tables.length !== 1) refuse('The expected additive order/completion schema was not found. No further schema was applied.');
      await pool.query(schema);
      const result = await pool.query('SELECT EXISTS(SELECT 1 FROM mulch_schema_migrations WHERE version=$1) AS ready', [version]);
      const structures = await pool.query('SELECT name,to_regclass(name) IS NOT NULL AS ready FROM unnest($1::text[]) AS name', [tables]);
      if (result.rows[0]?.ready !== true || structures.rows.length !== tables.length || structures.rows.some(row => row.ready !== true)) refuse('Order schema installation could not be confirmed. Reconcile the database result before retrying.');
      installed.push(version);
    }
    return { installed: true, versions: installed, tables: installed.length };
  } catch (error) {
    if (error instanceof MigrationError) throw error;
    refuse('Order schema installation could not be confirmed. No provider requests, orders or payments were made. Reconcile before retrying.');
  } finally {
    if (pool) { try { await pool.end(); } catch { refuse('The migration connection did not close normally. Reconcile before retrying.'); } }
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { const result = await applyShopperOrderSchema(); console.log(`Explicit shopper order schemas ${result.versions.join('/')} installed and verified. No native order creation or payment activation.`); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
