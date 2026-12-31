import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

export const RUNTIME_SCHEMAS = Object.freeze([
  '009_customer_subscriptions.sql', '010_customer_portal.sql', '011_customer_upsells.sql',
  '012_customer_engagement.sql', '013_customer_tracking.sql', '014_customer_refunds.sql',
  '015_checkout_domains.sql', '017_customer_whop_auth.sql',
  '018_customer_subscription_portal_changes.sql', '019_customer_portal_whop_auth.sql',
  '020_customer_portal_updates.sql', '021_subscription_offer_extensions.sql',
  '022_customer_offer_extensions.sql', '023_customer_refund_reconciliation.sql',
  '024_customer_payment_methods.sql', '025_customer_delivery_execution.sql',
  '026_customer_retention_execution.sql', '027_customer_refund_posting.sql',
  '028_customer_tracking_destinations.sql', '029_customer_domain_provisioning.sql',
  '030_merchant_payment_authorizations.sql', '031_customer_setup_outcomes.sql'
]);
const SERVICE = 'srv-dc3mffl9el5s738v1960';
const ALLOWED_ORIGINS = new Set([
  'https://mulch-merchant-dashboard.onrender.com',
  'https://app.mulchcheckout.com',
]);
const stopped = () => { throw new Error('Product runtime schema installation was not confirmed. Existing data and financial gates must be reconciled before retrying. No provider operation was requested.'); };

export async function applyProductRuntimeSchemas({ env = process.env, approved = false, poolFactory,
  readSchema = file => readFile(new URL('../server/migrations/' + file, import.meta.url), 'utf8') } = {}) {
  if (approved !== true || env.RENDER_SERVICE_ID !== SERVICE || !ALLOWED_ORIGINS.has(env.APP_ORIGIN) || !env.DATABASE_URL) stopped();
  let pool;
  try {
    const factory = poolFactory ?? (async options => { const { Pool } = await import('pg'); return new Pool(options); });
    pool = await factory({ connectionString: env.DATABASE_URL, max: 1, connectionTimeoutMillis: 10000, statement_timeout: 30000 });
    const ready = await pool.query(`SELECT to_regclass('public.mulch_app_stores') IS NOT NULL
      AND to_regclass('public.mulch_fee_attempts') IS NOT NULL
      AND to_regclass('public.mulch_shopper_orders') IS NOT NULL
      AND EXISTS(SELECT 1 FROM mulch_schema_migrations WHERE version=8) AS ready`);
    if (ready.rows[0]?.ready !== true) stopped();
    const schemas = [];
    for (const file of RUNTIME_SCHEMAS) {
      const sql = await readSchema(file);
      const tables = [...sql.matchAll(/CREATE TABLE\s+(?:IF NOT EXISTS\s+)?([a-z][a-z0-9_]*)/gi)].map(match => match[1]);
      if (file === '021_subscription_offer_extensions.sql' && tables.length === 0) {
        const changed = [...new Set([...sql.matchAll(/ALTER TABLE\s+([a-z][a-z0-9_]*)/gi)].map(match => match[1]))];
        if (changed.length !== 2 || !changed.includes('mulch_customer_subscriptions') || !changed.includes('mulch_customer_subscription_cycles')
          || !/INSERT INTO mulch_schema_migrations\(version\) VALUES\(21\)/.test(sql)) stopped();
        tables.push(...changed);
      }
      if (!tables.length || tables.some(name => !name.startsWith('mulch_')) || /\b(?:DROP\s+(?:TABLE|SCHEMA|DATABASE)|TRUNCATE\b|DELETE\s+FROM\s+mulch_)/i.test(sql)) stopped();
      schemas.push({ file, sql, tables });
    }
    const results = [];
    for (const schema of schemas) {
      await pool.query(schema.sql);
      const names = schema.tables.map(name => 'public.' + name);
      const structures = await pool.query('SELECT name,to_regclass(name) IS NOT NULL AS ready FROM unnest($1::text[]) AS name', [names]);
      if (structures.rows.length !== names.length || structures.rows.some(row => row.ready !== true)) stopped();
      if (schema.file === '021_subscription_offer_extensions.sql') {
        const trial = await pool.query(`SELECT EXISTS(SELECT 1 FROM mulch_schema_migrations WHERE version=21)
          AND EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public'
            AND table_name='mulch_customer_subscriptions' AND column_name='trial_ends_at'
            AND data_type='timestamp with time zone') AS ready`);
        if (trial.rows[0]?.ready !== true) stopped();
      }
      results.push({ file: schema.file, tables: names.length, installed: true });
    }
    return { serviceId: SERVICE, installed: true, schemas: results, providerOperations: 0, financialActivation: false };
  } catch { stopped(); }
  finally { if (pool) await pool.end().catch(stopped); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 3 || process.argv[2] !== '--apply') stopped();
    const result = await applyProductRuntimeSchemas({ approved: true });
    console.log(JSON.stringify(result));
  } catch { console.error('Exact-dashboard additive product schema pre-deploy failed. No credentials, provider operations or payment activation.'); process.exitCode = 1; }
}
