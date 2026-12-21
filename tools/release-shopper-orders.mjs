// Exact existing-dashboard deployment helper. No credential/provider objects are logged or saved.
import { Pool } from 'pg';
import { applyShopperOrderSchema } from './migrate-shopper-orders.mjs';
const SERVICE = 'srv-dc3mffl9el5s738v1960', OWNER = 'tea-dbtall6k1f9s73bbkdog';
const DATABASE = 'dpg-dc37b4vlot8c739aki40-a', STORE = 'f6fffe8a-c003-43da-a14b-970bcae57664';
const ACCOUNT = 'biz_SJCTBF2OToScMY', PARENT = 'biz_9mMz04b8KEJcd7';
const stop = () => { throw new Error('Exact release precondition failed. No native provider operation was attempted.'); };
async function read(path) {
  if (!process.env.RENDER_API_KEY) stop();
  const response = await fetch(`https://api.render.com/v1${path}`, { headers: { Authorization: `Bearer ${process.env.RENDER_API_KEY}` }, signal: AbortSignal.timeout(15000) });
  if (!response.ok) stop();
  return response.json();
}
let pool, stage = 'arguments';
try {
  if (!['--check', '--apply'].includes(process.argv[2]) || process.argv.length !== 3) stop();
  stage = 'service-identity';
  const service = await read(`/services/${SERVICE}`);
  if (service.id !== SERVICE || service.ownerId !== OWNER || service.name !== 'mulch-merchant-dashboard'
    || service.repo !== 'https://github.com/pocketschmunk/mulch-merchant-dashboard' || service.branch !== 'main'
    || service.serviceDetails?.plan !== 'free') stop();
  stage = 'database-identity';
  const database = await read(`/postgres/${DATABASE}`);
  if (database.id !== DATABASE || database.owner?.id !== OWNER || database.environmentId !== service.environmentId
    || database.name !== 'mulch-dashboard-db' || database.plan !== 'free' || database.status !== 'available') stop();
  stage = 'environment-read';
  const entries = await read(`/services/${SERVICE}/env-vars?limit=100`);
  if (!Array.isArray(entries) || entries.length >= 100) stop();
  const settings = new Map();
  for (const entry of entries) {
    const variable = entry.envVar;
    if (!variable || typeof variable.key !== 'string' || typeof variable.value !== 'string' || settings.has(variable.key)) stop();
    settings.set(variable.key, variable.value);
  }
  stage = 'disabled-gates';
  const gates = ['MULCH_SHOPPER_CHECKOUT_ENABLED', 'MULCH_TRANSACTION_FEES_ENABLED', 'LIVE_PAYMENT_ACTIVATION_APPROVED',
    'TAX_INCLUSIVE_SANDBOX_VERIFIED', 'ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE', 'BUYER_FEES_DISABLED_VERIFIED'];
  if (gates.some(key => ['yes', 'true'].includes(settings.get(key))) || settings.get('WHOP_ENVIRONMENT') === 'production'
    || settings.get('MULCH_SHOPIFY_PAID_ORDER_WRITES_ENABLED') !== 'true' || !settings.get('PAYLOAD_ENCRYPTION_KEY') || !settings.get('WHOP_API_KEY')) stop();
  const expectedOwnerUserId = settings.get('MULCH_OWNER_ADMIN_USER_ID');
  if (typeof expectedOwnerUserId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(expectedOwnerUserId)) stop();
  stage = 'connection-info';
  const info = await read(`/postgres/${DATABASE}/connection-info`);
  stage = 'connection-target';
  const external = new URL(info.externalConnectionString), current = new URL(settings.get('DATABASE_URL'));
  if (!['postgres:', 'postgresql:'].includes(external.protocol) || !external.hostname.startsWith(DATABASE)
    || external.pathname !== current.pathname || external.username !== current.username) stop();
  const options = { connectionString: info.externalConnectionString, ssl: { rejectUnauthorized: true }, max: 1,
    connectionTimeoutMillis: 10000, statement_timeout: 30000 };
  stage = 'database-binding';
  pool = new Pool(options);
  const binding = (await pool.query(`SELECT s.owner_id,s.shop_domain,n.account_id,n.parent_account_id
    FROM mulch_app_stores s JOIN mulch_merchant_whop_accounts n ON n.store_id=s.id WHERE s.id=$1`, [STORE])).rows;
  if (binding.length !== 1 || binding[0].owner_id !== expectedOwnerUserId
    || binding[0].shop_domain !== 'mulch-integration-test.myshopify.com' || binding[0].account_id !== ACCOUNT
    || binding[0].parent_account_id !== PARENT) stop();
  stage = 'additive-schema';
  let installation;
  if (process.argv[2] === '--apply') {
    installation = await applyShopperOrderSchema({ env: { DATABASE_URL: info.externalConnectionString, APPLY_MULCH_ORDER_SCHEMA: 'yes' },
      poolFactory: () => new Pool(options) });
  }
  const versions = (await pool.query('SELECT version FROM mulch_schema_migrations WHERE version=ANY($1::int[]) ORDER BY version', [[6, 7, 8]])).rows.map(row => row.version);
  const connection = (await pool.query('SELECT scopes,status FROM mulch_shopify_connections WHERE store_id=$1', [STORE])).rows[0];
  const tables = (await pool.query("SELECT to_regclass('public.mulch_shopper_orders') IS NOT NULL AS orders,to_regclass('public.mulch_shopper_completion_jobs') IS NOT NULL AS jobs")).rows[0];
  console.log(JSON.stringify({ serviceId: SERVICE, databaseId: DATABASE, targetVerified: true, versions, tables,
    schemasApplied: installation?.installed === true, allFinancialGatesStillDisabled: true, productionPaymentEnvironmentDisabled: true,
    paidOrderPermissionRequested: true, shopifyConnected: connection?.status === 'connected',
    shopifyPaidOrderPermissionGranted: connection?.scopes?.includes('write_orders') === true,
    dedicatedShopperWebhookSecretInstalled: !!settings.get('MULCH_SHOPPER_WHOP_WEBHOOK_SECRET'),
    nativeOrderOrPaymentOperations: 0 }));
} catch {
  console.error(`Exact-target shopper-order release check/install stopped at ${stage}. Reconcile before retrying; credentials were not logged.`);
  process.exitCode = 1;
} finally { if (pool) await pool.end().catch(() => { process.exitCode = 1; }); }
