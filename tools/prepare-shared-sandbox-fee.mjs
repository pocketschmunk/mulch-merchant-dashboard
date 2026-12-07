import { SANDBOX_CART_TEST_DESTINATION } from '../server/src/sandbox-cart-shopify.js';
import { sandboxCustomerEnabled } from '../server/src/sandbox-whop.js';

const STORE = '4d34a430-95c6-4ca2-9612-bbc841597cb4';
const OWNER = 'main@mulchcheckout.com';
const SHOP = 'mulch-integration-test.myshopify.com';
const PARENT = 'biz_ErfFBxmtTYn871';
// Existing owner-approved fictional-cart item; never create or change a product.
const VARIANT = 'gid://shopify/ProductVariant/68681679339771';
const REQUEST = '61c7d63f-93ec-4bfe-8a1a-5dbc1e104d2e';
const PAY_REQUEST = 'eb5535a3-5e71-4f10-855e-979a975b490e';
const safe = state => ({ environment: 'sandbox', realMoney: false, productionRevenue: false, state });

/** Finite owner-approved acceptance preparation, not a charge or a recurring job.
 * Hosted fake-card payment remains a separate buyer action. Original request IDs
 * and the existing controller's immutable markers survive every restart.
 * No capability, hosted URL, credential or raw provider object is returned/logged.
 */
export async function prepareSharedSandboxFee({ pool, env, entitlements, cart, merchant }) {
  if (env.MULCH_SANDBOX_PREPARE_SHARED_FEE !== 'yes') return safe('not_requested');
  if (!sandboxCustomerEnabled(env) || !cart?.sharedBridgeEnabled || !merchant?.configured) return safe('configuration_unavailable');
  const client = await pool.connect();
  let acquired = false, discard = false, connectionStatus;
  try {
    acquired = (await client.query("SELECT pg_try_advisory_lock(hashtextextended('mulch-approved-shared-fee-v1',0)) AS locked")).rows[0]?.locked === true;
    if (!acquired) return safe('already_preparing');
    const rows = (await client.query(`SELECT s.id,s.owner_id,s.shop_domain,u.email
      FROM mulch_app_stores s JOIN mulch_users u ON u.id=s.owner_id
      JOIN mulch_sandbox_merchant_accounts m ON m.store_id=s.id AND m.owner_id=s.owner_id
      WHERE lower(u.email)=$1 AND s.shop_domain=$2 AND m.parent_account_id=$3
      AND m.state='bound' AND m.account_id NOT IN ($3,'biz_9mMz04b8KEJcd7')
      AND s.id=$4 AND u.email_verified_at IS NOT NULL
      AND m.external_id='mulch-store:'||s.id::text`, [OWNER, SHOP, PARENT, STORE])).rows;
    if (rows.length !== 1) return safe('existing_store_binding_unavailable');
    const row = rows[0];
    const access = await entitlements.refresh({ id: row.owner_id, email: row.email });
    if (access.hasAccess !== true) return { ...safe('subscription_verification_required'), storeId: row.id };
    const previous = (await client.query('SELECT id,quote_id,state FROM mulch_sandbox_cart_checkouts WHERE store_id=$1 AND request_id=$2', [row.id, REQUEST])).rows[0];
    const pending = (await client.query('SELECT pending_checkout_id FROM mulch_sandbox_cart_fee_stores WHERE store_id=$1', [row.id])).rows[0]?.pending_checkout_id;
    if (pending && pending !== previous?.id) return { ...safe('prior_attempt_pending'), storeId: row.id, checkoutId: pending };
    // Read only booleans, granted scope handles and callback times, never tokens,
    // ciphertext, state hashes, session identifiers or raw provider messages.
    connectionStatus = (await client.query(`SELECT c.status,c.generation,c.scopes,c.updated_at,
      c.access_expires_at>clock_timestamp() AS access_current,
      c.refresh_expires_at>clock_timestamp() AS refresh_current,
      c.access_ciphertext IS NOT NULL AS access_present,c.refresh_ciphertext IS NOT NULL AS refresh_present,
      (SELECT created_at FROM mulch_shopify_oauth_states WHERE store_id=c.store_id ORDER BY created_at DESC LIMIT 1) AS authorization_started_at,
      (SELECT used_at FROM mulch_shopify_oauth_states WHERE store_id=c.store_id ORDER BY created_at DESC LIMIT 1) AS authorization_used_at
      FROM mulch_shopify_connections c WHERE c.store_id=$1 AND c.owner_id=$2`, [row.id,row.owner_id])).rows[0];
    // Refresh only the existing bound child; never create an account or hosted KYC link.
    await merchant.connection(row, 'refresh');
    let quoteId = previous?.quote_id;
    if (!previous) {
      const catalog = await cart.catalog(row);
      if (!catalog.variants.some(v => v.variantId === VARIANT)) return { ...safe('approved_test_item_unavailable'), storeId: row.id };
      const input = { lines: [{ variantId: VARIANT, quantity: 1 }], discountCodes: [], destination: { ...SANDBOX_CART_TEST_DESTINATION }, shippingRateHandle: null };
      let quote = await cart.quote(row, input);
      if (!quote.ready) {
        const rate = quote.shippingOptions.find(v => v.title === 'Standard') ?? quote.shippingOptions[0];
        if (!rate) return { ...safe('native_shipping_unavailable'), storeId: row.id };
        quote = await cart.quote(row, { ...input, shippingRateHandle: rate.handle });
      }
      if (!quote.ready) return { ...safe('native_quote_unavailable'), storeId: row.id };
      quoteId = quote.id;
    }
    if (!quoteId) return { ...safe('original_quote_unavailable'), storeId: row.id };
    const draft = await cart.create(row, { quoteId, requestId: REQUEST });
    // The capability remains in process RAM only, passed to the guarded controller.
    const capability = new URL(draft.customerUrl, env.APP_ORIGIN).hash.slice('#token='.length);
    const prepared = await cart.pay(draft.id, { token: capability, requestId: PAY_REQUEST });
    const fee = (await client.query('SELECT fee_minor::text,actual_fee_minor::text,basis_points FROM mulch_sandbox_cart_fees WHERE checkout_id=$1', [draft.id])).rows[0];
    return { ...safe(prepared.state), storeId: row.id, checkoutId: draft.id,
      expectedFeeMinor: fee?.fee_minor ?? null, collectedFeeMinor: fee?.actual_fee_minor ?? null,
      basisPoints: fee?.basis_points ?? null, gross: prepared.quote?.total ?? null, tax: prepared.quote?.tax ?? null,
      buyerPaymentRequired: prepared.state !== 'order_created' };
  } catch (error) {
    const issue = typeof error?.code === 'string' && /^[A-Za-z0-9_]{1,80}$/.test(error.code) ? error.code : 'preparation_unavailable';
    return { ...safe('blocked'), issue, ...(connectionStatus ? { connectionStatus } : {}) };
  } finally {
    if (acquired) { try { await client.query("SELECT pg_advisory_unlock(hashtextextended('mulch-approved-shared-fee-v1',0))"); } catch { discard = true; } }
    client.release(discard);
  }
}
