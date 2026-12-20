import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';
import { RUNTIME_SCHEMAS } from '../migrate-product-runtimes.mjs';
import { createCustomerWhopAuth } from '../../server/src/customer-whop-auth.js';
import { createCustomerPortalWhopAuth } from '../../server/src/customer-portal-whop-auth.js';

const allowed = process.env.TEST_ALLOW_ISOLATED_DATABASE === 'yes';
const connectionString = process.env.TEST_DATABASE_URL;
if (allowed) {
  const target = new URL(connectionString || 'https://invalid.example.test');
  if (!['postgres:', 'postgresql:'].includes(target.protocol) || !['127.0.0.1', 'localhost'].includes(target.hostname)
    || !/test/.test(target.pathname)) throw new Error('Only an explicitly isolated localhost test database is allowed.');
}

test('all new product schemas install into the real current PostgreSQL schema and are idempotent', { skip: !allowed }, async () => {
  const pool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 5000, statement_timeout: 30000 });
  try {
    const base = ['../../server/migrations/000_auth.sql', '../../server/migrations/001_entitlements.sql',
      '../../fee-service/migrations/001_fee_ledger.sql', '../../server/migrations/002_app.sql',
      '../../server/migrations/003_shopify.sql', '../../server/migrations/004_merchant_shopify_apps.sql',
      '../../server/migrations/005_merchant_whop_onboarding.sql', '../../server/migrations/006_shopper_checkout.sql',
      '../../server/migrations/007_shopper_orders.sql', '../../server/migrations/008_shopper_completion.sql'];
    for (const file of base) await pool.query(await readFile(new URL(file, import.meta.url), 'utf8'));
    const schemas = [];
    for (const file of RUNTIME_SCHEMAS) {
      const sql = await readFile(new URL('../../server/migrations/' + file, import.meta.url), 'utf8');
      const tables = [...sql.matchAll(/CREATE TABLE\s+(?:IF NOT EXISTS\s+)?([a-z][a-z0-9_]*)/gi)].map(match => match[1]);
      if (file === '021_subscription_offer_extensions.sql') tables.push('mulch_customer_subscriptions','mulch_customer_subscription_cycles');
      assert.ok(tables.length > 0, file);
      schemas.push({ file, sql, tables });
    }
    for (let pass = 0; pass < 2; pass++) {
      for (const { file, sql, tables } of schemas) {
        await pool.query(sql);
        const actual = await pool.query('SELECT name,to_regclass(name) IS NOT NULL AS ready FROM unnest($1::text[]) AS name', [tables.map(name => 'public.' + name)]);
        assert.equal(actual.rows.length, tables.length, file);
        assert.ok(actual.rows.every(row => row.ready === true), file);
      }
    }
    const preserved = await pool.query("SELECT to_regclass('public.mulch_shopper_completion_jobs') IS NOT NULL AS completion,to_regclass('public.mulch_fee_attempts') IS NOT NULL AS fees");
    assert.deepEqual(preserved.rows[0], { completion: true, fees: true });
    const customerAuth = createCustomerWhopAuth({pool,
      env:{APP_ORIGIN:'https://mulch-merchant-dashboard.onrender.com',MULCH_CUSTOMER_AUTH_ENABLED:'yes',MULCH_CUSTOMER_OAUTH_APP_ID:'app_kvKMQEHEskWmPe',MULCH_CUSTOMER_AUTH_KEY:'47'.repeat(32),PAYLOAD_ENCRYPTION_KEY:'38'.repeat(32)},
      models:{async storeRow(){assert.fail('Schema check must not inspect real stores');}},
      shopperCheckout:{async authorize(){assert.fail('Schema check must not inspect buyer checkouts');}},
      authority:{async context(){assert.fail('No native authority during a schema check');},async withStore(){assert.fail('No native authority during a schema check');}},
      fetcher:async()=>assert.fail('No provider request during a schema check')});
    assert.equal(customerAuth.configured,true);
    assert.equal(await customerAuth.ready(),true,'Exact migration17 columns, types, nullability, marker and immutable trigger must be usable');
    const portalAuth=createCustomerPortalWhopAuth({pool,
      env:{APP_ORIGIN:'https://mulch-merchant-dashboard.onrender.com',MULCH_CUSTOMER_AUTH_ENABLED:'yes',MULCH_CUSTOMER_OAUTH_APP_ID:'app_kvKMQEHEskWmPe',MULCH_CUSTOMER_AUTH_KEY:'47'.repeat(32),PAYLOAD_ENCRYPTION_KEY:'38'.repeat(32)},
      models:{async storeRow(){assert.fail('Schema check must not inspect stores');}},
      fetcher:async()=>assert.fail('No provider request during a schema check')});
    assert.equal(portalAuth.configured,true);
    assert.equal(await portalAuth.ready(),true,'Standalone portal schema must be ready without a checkout, offer or provider call');
  } finally { await pool.end(); }
});
