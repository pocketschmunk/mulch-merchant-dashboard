import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';
import { createApp } from '../server/src/app.js';
import { createAuth } from '../server/src/auth.js';
import { createEntitlements } from '../server/src/entitlements.js';
import { fail } from '../server/src/security.js';
import { provisionApprovedSandboxMerchant } from '../server/src/sandbox-merchant-provision.js';
import { prepareSharedSandboxFee } from './prepare-shared-sandbox-fee.mjs';

const PRODUCTION_DB_HOST = 'dpg-dc37b4vlot8c739aki40-a';
const PRODUCTION_ACCOUNT = 'biz_9mMz04b8KEJcd7';
const PRODUCTION_PLANS = new Set(['plan_GcWXKubnKvKib', 'plan_HchAp18dt8rm5']);
const SHOPIFY_STORE = 'mulch-integration-test.myshopify.com';
const PAYMENT_FLAGS = [
  'LIVE_PAYMENT_ACTIVATION_APPROVED',
  'TAX_INCLUSIVE_SANDBOX_VERIFIED',
  'ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE',
  'BUYER_FEES_DISABLED_VERIFIED',
];
const TARGET_EMAIL = 'main@mulchcheckout.com';

function required(env, name) {
  if (typeof env[name] !== 'string' || !env[name]) throw new Error(`${name} is required for the isolated sandbox.`);
  return env[name];
}
function plainHttpsOrigin(value, name) {
  let parsed;
  try { parsed = new URL(value); } catch { throw new Error(`${name} must be the exact HTTPS Render origin.`); }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash || parsed.origin !== value) {
    throw new Error(`${name} must be the exact HTTPS Render origin.`);
  }
  return parsed.origin;
}
function databaseHost(value) {
  let parsed;
  try { parsed = new URL(value); } catch { throw new Error('DATABASE_URL must be a PostgreSQL URL.'); }
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) throw new Error('DATABASE_URL must be a PostgreSQL URL.');
  const host = parsed.hostname.toLowerCase();
  if (host === PRODUCTION_DB_HOST || host !== required(process.env, 'MULCH_SANDBOX_EXPECTED_DB_HOST').toLowerCase()) {
    throw new Error('DATABASE_URL is not the explicitly approved isolated sandbox database host.');
  }
}
function assertSandboxEnvironment(env) {
  if (env.MULCH_SANDBOX !== 'yes') throw new Error('Refusing startup: MULCH_SANDBOX=yes is required.');
  if (env.RENDER_SERVICE_NAME !== 'mulch-merchant-dashboard-sandbox') throw new Error('RENDER_SERVICE_NAME must be mulch-merchant-dashboard-sandbox.');
  if (env.MULCH_SANDBOX_EXPECTED_RENDER_SERVICE_ID && env.RENDER_SERVICE_ID !== env.MULCH_SANDBOX_EXPECTED_RENDER_SERVICE_ID) throw new Error('Render service ID does not match the explicitly expected sandbox service ID.');
  const external = plainHttpsOrigin(required(env, 'RENDER_EXTERNAL_URL'), 'RENDER_EXTERNAL_URL');
  if (plainHttpsOrigin(required(env, 'APP_ORIGIN'), 'APP_ORIGIN') !== external || plainHttpsOrigin(required(env, 'PUBLIC_APP_ORIGIN'), 'PUBLIC_APP_ORIGIN') !== external) throw new Error('APP_ORIGIN and PUBLIC_APP_ORIGIN must exactly equal RENDER_EXTERNAL_URL.');
  databaseHost(required(env, 'DATABASE_URL'));
  if (env.WHOP_ENVIRONMENT !== 'disabled') throw new Error('WHOP_ENVIRONMENT must be exactly disabled in this sandbox.');
  if (env.MULCH_BILLING_ENVIRONMENT !== 'sandbox') throw new Error('MULCH_BILLING_ENVIRONMENT must be sandbox.');
  if (!env.MULCH_BILLING_ACCOUNT_ID || env.MULCH_BILLING_ACCOUNT_ID === PRODUCTION_ACCOUNT) throw new Error('A distinct sandbox Whop account is required.');
  if (!env.MULCH_SANDBOX_STANDARD_PLAN_ID || !env.MULCH_SANDBOX_PREMIUM_PLAN_ID || PRODUCTION_PLANS.has(env.MULCH_SANDBOX_STANDARD_PLAN_ID) || PRODUCTION_PLANS.has(env.MULCH_SANDBOX_PREMIUM_PLAN_ID) || env.MULCH_SANDBOX_STANDARD_PLAN_ID === env.MULCH_SANDBOX_PREMIUM_PLAN_ID) throw new Error('Distinct sandbox Whop plan IDs are required.');
  for (const name of PAYMENT_FLAGS) if (env[name] !== 'false') throw new Error(`${name} must be exactly false.`);
  if (env.SHOPIFY_ALLOWED_SHOPS !== SHOPIFY_STORE) throw new Error(`SHOPIFY_ALLOWED_SHOPS must remain exactly ${SHOPIFY_STORE}.`);
}

function sandboxAuth(base, pool) {
  const allowed = value => typeof value === 'string' && value.trim().toLowerCase() === TARGET_EMAIL;
  async function ensureTokenBelongsToTarget(body) {
    const token = body?.token;
    if (typeof token !== 'string' || token.length > 4096) fail('sandbox_account_restricted', 'This sandbox is restricted to the approved test account.', 403);
    const hash = createHash('sha256').update(token).digest('hex');
    const { rows } = await pool.query(`SELECT 1 FROM mulch_auth_tokens t JOIN mulch_users u ON u.id=t.user_id WHERE t.token_hash=$1 AND LOWER(u.email)=$2`, [hash, TARGET_EMAIL]);
    if (!rows[0]) fail('sandbox_account_restricted', 'This sandbox is restricted to the approved test account.', 403);
  }
  async function handle(req, res, url, body) {
    if (url.pathname === '/api/auth/signup' || url.pathname === '/api/auth/login' || url.pathname === '/api/auth/forgot-password' || url.pathname === '/api/auth/resend-verification') {
      if (!allowed(body?.email)) fail('sandbox_account_restricted', 'This sandbox is restricted to the approved test account.', 403);
    } else if (url.pathname === '/api/auth/verify-email' || url.pathname === '/api/auth/reset-password') {
      await ensureTokenBelongsToTarget(body);
    } else if (url.pathname === '/api/auth/logout') {
      const current = await base.session(req);
      if (current && !allowed(current.user?.email)) fail('sandbox_account_restricted', 'This sandbox is restricted to the approved test account.', 403);
    }
    return base.handle(req, res, url, body);
  }
  async function session(req) {
    const current = await base.session(req);
    return current && allowed(current.user?.email) ? current : null;
  }
  return Object.freeze({ mode: base.mode, configured: base.configured, handle, session, verifyCsrf: base.verifyCsrf });
}

assertSandboxEnvironment(process.env);
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 10, connectionTimeoutMillis: 5000, idleTimeoutMillis: 30000, statement_timeout: 30000 });
pool.on('error', () => console.error('Sandbox database connection unavailable; no credentials or query data are logged.'));
try {
  const { rows: tables } = await pool.query("SELECT count(*)::int AS count FROM pg_tables WHERE schemaname='public' AND tablename='mulch_schema_migrations'");
  let complete = false;
  if (tables[0]?.count) {
    const { rows } = await pool.query("SELECT EXISTS (SELECT 1 FROM mulch_schema_migrations WHERE version=3) AS version3, (SELECT count(*) FROM pg_tables WHERE schemaname='public' AND tablename LIKE 'mulch_%')::int AS table_count");
    complete = Boolean(rows[0]?.version3 && rows[0].table_count >= 23);
  }
  if (!complete) {
    if (process.env.APPLY_MULCH_SCHEMA !== 'yes') throw new Error('Sandbox schema is incomplete; set APPLY_MULCH_SCHEMA=yes for the explicit one-time bootstrap.');
    await import('./migrate.mjs');
  }
  if (process.env.MULCH_SANDBOX_CUSTOMER_CHECKOUT_ENABLED === 'yes') {
    const schema = await pool.query('SELECT 1 FROM mulch_schema_migrations WHERE version=4');
    if (!schema.rows.length) {
      if (process.env.APPLY_MULCH_SCHEMA !== 'yes') throw new Error('Sandbox customer checkout schema requires explicit APPLY_MULCH_SCHEMA=yes.');
      await pool.query(await readFile(new URL('../server/migrations/004_sandbox_customer_checkout.sql', import.meta.url), 'utf8'));
      console.log('Installed isolated sandbox customer checkout schema; no payment or order operation performed.');
    }
    const cartSchema = await pool.query('SELECT 1 FROM mulch_schema_migrations WHERE version=5');
    if (!cartSchema.rows.length) {
      if (process.env.APPLY_MULCH_SCHEMA !== 'yes') throw new Error('Sandbox real-cart schema requires explicit APPLY_MULCH_SCHEMA=yes.');
      await pool.query(await readFile(new URL('../server/migrations/005_sandbox_cart_checkout.sql', import.meta.url), 'utf8'));
      console.log('Installed isolated sandbox real-cart schema; no checkout, payment or order operation performed.');
    }
  }
  for (const [flag, version, file] of [
    ['MULCH_SANDBOX_MERCHANT_ONBOARDING_ENABLED', 6, '006_sandbox_merchant_onboarding.sql'],
    ['MULCH_SANDBOX_MERCHANT_CART_ENABLED', 7, '007_sandbox_cart_fees.sql'],
  ]) {
    if (process.env[flag] !== 'yes') continue;
    const schema = await pool.query('SELECT 1 FROM mulch_schema_migrations WHERE version=$1', [version]);
    if (!schema.rows.length) {
      if (process.env.APPLY_MULCH_SCHEMA !== 'yes') throw new Error('Isolated merchant schema requires explicit APPLY_MULCH_SCHEMA=yes.');
      await pool.query(await readFile(new URL(`../server/migrations/${file}`, import.meta.url), 'utf8'));
      console.log(`Installed isolated sandbox merchant schema ${version}; no provider account or payment operation performed.`);
    }
  }
  const sharedBridgeMode = process.env.MULCH_SANDBOX_SHARED_BRIDGE_ENABLED === 'yes';
  if (sharedBridgeMode) {
    const schema = await pool.query('SELECT 1 FROM mulch_schema_migrations WHERE version=8');
    if (!schema.rows.length) {
      if (process.env.MULCH_SANDBOX_INSTALL_SHARED_BRIDGE_SCHEMA !== 'yes') throw new Error('Explicit isolated shared-bridge schema installation is required.');
      await pool.query(await readFile(new URL('../server/migrations/008_sandbox_cart_completion.sql', import.meta.url), 'utf8'));
      console.log('Installed isolated shared fee-completion schema 8; no provider payment or order operation performed.');
    }
  }
  const auth = sandboxAuth(createAuth({ pool, env: process.env }), pool);
  const entitlements = createEntitlements({ pool, env: process.env });
  let approvedVerification, resumeCart, provisionMerchant, sandboxCart, sandboxMerchant, preparation;
  const server = createApp({ pool, env: process.env, auth, entitlements,
    onSandboxReady: checkout => { approvedVerification = () => checkout.runCorrectedVerification(); },
    onSandboxCartReady: checkout => { sandboxCart = checkout; if (checkout.configured) resumeCart = () => checkout.resumePending(); },
    onSandboxMerchantReady: onboarding => { sandboxMerchant = onboarding; provisionMerchant = () => provisionApprovedSandboxMerchant({ pool, env: process.env, onboarding, entitlements }); } });
  const port = Number(process.env.PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be a valid TCP port.');
  server.listen(port, '0.0.0.0', () => {
    console.log(`Mulch isolated Shopify sandbox ready on port ${port}. Account restricted to ${TARGET_EMAIL}; payment activation flags remain disabled.`);
    if (sharedBridgeMode && process.env.MULCH_SANDBOX_PREPARE_SHARED_FEE === 'yes') setImmediate(() => {
      preparation = prepareSharedSandboxFee({ pool, env: process.env, entitlements, cart: sandboxCart, merchant: sandboxMerchant })
        .then(outcome => console.log('MULCH_SHARED_FEE_TEST ' + JSON.stringify(outcome)))
        .catch(() => console.log('MULCH_SHARED_FEE_TEST ' + JSON.stringify({ state: 'preparation_unavailable', realMoney: false })));
    });
    if (!sharedBridgeMode && provisionMerchant) setImmediate(() => {
      void provisionMerchant().then(outcome => console.log('MULCH_SANDBOX_MERCHANT_PROVISION_OUTCOME ' + JSON.stringify(outcome)))
        .catch(() => console.log('MULCH_SANDBOX_MERCHANT_PROVISION_OUTCOME ' + JSON.stringify({ state: 'provider_or_paid_owner_check_unconfirmed',
          realChargePerformed: false, automaticReplayAllowed: false })));
    });
    if (!sharedBridgeMode && resumeCart) setImmediate(() => { void resumeCart().catch(() => console.log('Pending sandbox cart work stopped safely; no checkout creation or uncertain order replay.')); });
    if (!sharedBridgeMode && approvedVerification) setImmediate(() => {
      void approvedVerification().then(view => console.log('MULCH_APPROVED_TAG_CORRECTION_OUTCOME ' + JSON.stringify({
        approval: 'owner-2026-12-01T23:11:28Z', attemptId: view.id, state: view.state,
        outcome: view.tagCorrection?.outcome || 'existing_order_verified',
        ...(view.order ? { order: { id: view.order.id, test: view.order.test, total: view.order.total, currencyCode: view.order.currencyCode } } : {}),
        ...(view.message ? { diagnostic: view.message } : {}), realChargePerformed: false, priorApprovalsReset: false,
      }))).catch(() => console.log('MULCH_APPROVED_TAG_CORRECTION_OUTCOME ' + JSON.stringify({
        approval: 'owner-2026-12-01T23:11:28Z', state: 'stopped_before_verified_outcome', realChargePerformed: false, priorApprovalsReset: false,
      })));
    });
  });
  let closing = false;
  async function close() { if (closing) return; closing = true; const deadline = setTimeout(() => process.exit(1), 10000).unref(); await server.stopSandboxCompletion?.(); server.closeIdleConnections(); await new Promise(resolve => server.close(resolve)); await preparation; await pool.end(); clearTimeout(deadline); }
  process.on('SIGTERM', close); process.on('SIGINT', close);
} catch (error) {
  await pool.end();
  throw error;
}
