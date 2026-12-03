import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { TEST_SHOP, exactShop } from '../server/src/shopify-security.js';
import { PRIVACY_SOURCE, decryptPrivacyExport } from '../server/src/shopify-privacy.js';

// Internal server-operator tool only. It has no HTTP route, email/provider call,
// scheduler, browser access, entitlement bypass or dependency on an app secret.
const usage = 'Use pending, or export/fulfill --id <queue UUID> --shop <exact domain> --shop-id <Shop GID> --store <store UUID|unbound>; export also needs --output <new absolute path>; fulfill also needs --delivery-confirmed.';
const validUuid = value => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
const abort = message => { throw new Error(message); };
const merchantMode = env => env.SHOPIFY_MERCHANT_APPS_ENABLED === 'yes' && env.SHOPIFY_ALLOWED_SHOPS === 'paid-owned';
export function privacyConfiguration(env = {}) {
  const enabled = merchantMode(env);
  return { merchantApps: enabled, paidOwned: enabled };
}
export const privacyShop = (value, env = {}) => exactShop(value, privacyConfiguration(env));
async function main() {
  const [command, ...args] = process.argv.slice(2); const options = new Map();
  if (!['pending', 'export', 'fulfill'].includes(command)) abort(usage);
  for (let i = 0; i < args.length; i++) {
    const name = args[i];
    if (!['--id', '--shop', '--shop-id', '--store', '--output', '--delivery-confirmed'].includes(name) || options.has(name)) abort(usage);
    if (name === '--delivery-confirmed') options.set(name, true);
    else { const value = args[++i]; if (!value || value.startsWith('--')) abort(usage); options.set(name, value); }
  }
  if (command === 'pending' && options.size) abort(usage);
  const shop = command === 'pending' ? (merchantMode(process.env) ? null : TEST_SHOP) : privacyShop(options.get('--shop'), process.env);
  if (command !== 'pending') {
    if (!validUuid(options.get('--id')) || !/^gid:\/\/shopify\/Shop\/[1-9][0-9]{0,31}$/.test(options.get('--shop-id') || '')
      || !(options.get('--store') === 'unbound' || validUuid(options.get('--store')))) abort(usage);
    if (command === 'export' && (!isAbsolute(options.get('--output') || '') || options.has('--delivery-confirmed'))) abort(usage);
    if (command === 'fulfill' && (!options.has('--delivery-confirmed') || options.has('--output'))) abort('Fulfillment requires explicit --delivery-confirmed after the operator has actually delivered the response.');
  }
  if (process.env.PROCESS_SHOPIFY_PRIVACY !== 'yes' || !process.env.DATABASE_URL) abort('Review the privileged target DATABASE_URL and set PROCESS_SHOPIFY_PRIVACY=yes explicitly.');
  if (!['postgres:', 'postgresql:'].includes(new URL(process.env.DATABASE_URL).protocol)) abort('A reviewed PostgreSQL URL is required.');
  const encoded = process.env.MULCH_SHOPIFY_TOKEN_ENCRYPTION_KEY;
  if (typeof encoded !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(encoded)) abort('The existing independent Shopify token-encryption key is required.');
  const key = Buffer.from(encoded, 'base64');
  if (key.length !== 32 || key.toString('base64') !== encoded || key.equals(Buffer.alloc(32))) abort('The existing independent Shopify token-encryption key is required.');
  const require = createRequire(new URL('../server/package.json', import.meta.url));
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1, connectionTimeoutMillis: 3000, statement_timeout: 5000 });
  try {
    if (command === 'pending') {
      const result = await pool.query(`SELECT id,source,shop_domain,shop_id,store_id,request_id,received_at,deadline_at,status,export_order_count,purged_at,
        export_ciphertext IS NOT NULL AS export_available FROM mulch_shopify_privacy_requests WHERE status='pending_operator_action' AND source=$1 AND ($2::text IS NULL OR shop_domain=$2) ORDER BY deadline_at,id LIMIT 100`, [PRIVACY_SOURCE, shop]);
      console.log(JSON.stringify({ pending: result.rows, limit: 100 }, null, 2)); return;
    }
    const client = await pool.connect(); let locked = false;
    try {
      locked = (await client.query('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS acquired', [`mulch-shopify:${shop}`])).rows[0]?.acquired === true;
      if (!locked) abort('A Shopify operation is in progress. Retry without exporting or marking fulfilled.');
      await client.query('BEGIN'); await client.query("SET LOCAL lock_timeout='3s'"); await client.query("SET LOCAL statement_timeout='5s'");
      const storeId = options.get('--store') === 'unbound' ? null : options.get('--store');
      const row = (await client.query(`SELECT * FROM mulch_shopify_privacy_requests WHERE id=$1 AND source=$2 AND shop_domain=$3 AND shop_id=$4 AND store_id IS NOT DISTINCT FROM $5::uuid FOR UPDATE`,
        [options.get('--id'), PRIVACY_SOURCE, shop, options.get('--shop-id'), storeId])).rows[0];
      if (!row || row.status !== 'pending_operator_action') abort('No pending request exists in that exact source/shop/store binding.');
      if (command === 'export') {
        if (!row.export_ciphertext) abort('This request has been purged; respond through the operator privacy process without claiming an available export.');
        const value = decryptPrivacyExport(key, row.export_ciphertext, row, privacyConfiguration(process.env));
        if (value.orders.length !== row.export_order_count || value.orders.some(order => !row.requested_order_ids.includes(order.id))) abort('The stored export does not match its obligation metadata.');
        const file = await open(options.get('--output'), 'wx', 0o600);
        try { await file.writeFile(`${JSON.stringify(value, null, 2)}\n`); } finally { await file.close(); }
        console.log('Created the exclusive 0600 export file. Request remains pending; no data has been sent.');
      } else {
        await client.query(`UPDATE mulch_shopify_privacy_requests SET status='fulfilled',fulfilled_at=clock_timestamp(),export_ciphertext=NULL,export_order_count=0,requested_order_ids='{}' WHERE id=$1`, [row.id]);
        console.log('Recorded explicit operator delivery confirmation and removed the queued export.');
      }
      await client.query('COMMIT');
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch { /* Never print SQL errors or credentials. */ }
      throw error;
    } finally {
      let discard = false;
      if (locked) try { await client.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [`mulch-shopify:${shop}`]); } catch { discard = true; }
      client.release(discard);
    }
  } finally { await pool.end(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(error => {
  // Fixed DB/provider errors only; operator argument errors contain no secrets.
  console.error(error.code || error.name === 'AppError' ? 'Privacy operation failed; no fulfillment is implied. Check the reviewed database/schema/key and retry.' : error.message);
  process.exitCode = 1;
});
