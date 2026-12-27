import { createHmac } from 'node:crypto';
import { MERCHANT_WHOP_PARENT } from './merchant-whop.js';
import { TEST_SHOP } from './shopify-security.js';
import { checkoutTag, verifyCapturedCheckout, openOrderSnapshot, buildShopperOrderPayload, verifyNativeOrder,
  SHOPPER_ORDER_LOOKUP, orderIssue } from './shopper-order-contract.js';

export { SHOPPER_ORDER_LOOKUP, SHOPPER_ORDER_FIELDS, buildShopperOrderPayload, verifyNativeOrder } from './shopper-order-contract.js';
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const GATES = ['LIVE_PAYMENT_ACTIVATION_APPROVED','TAX_INCLUSIVE_SANDBOX_VERIFIED','ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE','BUYER_FEES_DISABLED_VERIFIED'];
const BASE = Object.freeze({inventoryPolicy:'shopify',fulfillmentSource:'shopify',shopifyFulfillmentVerified:false});
const safeState = (state, issue) => ({state,...(issue ? {issue} : {}),...BASE});
const publicRow = row => ({...safeState(row.state,row.issue),...(row.shopify_order_id ? {shopifyOrderId:row.shopify_order_id} : {}),
  ...(row.shopify_order_name ? {shopifyOrderName:row.shopify_order_name} : {})});
async function schemaReady(pool) {
  try {
    const found = (await pool.query(`SELECT to_regclass('mulch_schema_migrations') AS migrations,
      to_regclass('mulch_shopper_orders') AS orders, to_regclass('mulch_shopper_checkouts') AS checkouts,
      to_regclass('mulch_fee_attempts') AS attempts, to_regclass('mulch_fee_stores') AS stores`)).rows[0];
    return !!found && ['migrations','orders','checkouts','attempts','stores'].every(key => !!found[key])
      && (await pool.query('SELECT version FROM mulch_schema_migrations WHERE version=7')).rows.length === 1;
  } catch { return false; }
}
/** No constructor I/O, reconnection, migration, provider mutation or fee-ledger mutation.
 * complete must be invoked after common-engine capture reconciliation, never from event/browser amounts.
 * Session advisory locking deliberately spans external I/O; write_started_at is committed before the one POST.
 */
export function createShopperOrderWriteback({pool,models,shopify,env = {}} = {}) {
  const settings = Object.freeze({...env});
  const paymentAuthorization = models?.fees?.paymentAuthorization;
  const nativeApproved = GATES.every(key => settings[key] === 'true');
  const scoped = !nativeApproved && settings.MULCH_SCOPED_PAYMENT_VERIFICATION_ENABLED === 'yes'
    && typeof paymentAuthorization?.assertReserved === 'function' && typeof paymentAuthorization?.schemaReady === 'function';
  const configured = settings.MULCH_SHOPIFY_PAID_ORDER_WRITES_ENABLED === 'true'
    && settings.MULCH_TRANSACTION_FEES_ENABLED === 'yes' && settings.WHOP_ENVIRONMENT === 'production'
    && settings.WHOP_PLATFORM_ACCOUNT_ID === MERCHANT_WHOP_PARENT
    && typeof settings.WHOP_API_KEY === 'string' && settings.WHOP_API_KEY.length > 0
    && settings.WHOP_API_KEY !== settings.MULCH_MERCHANT_WHOP_API_KEY && settings.WHOP_API_KEY !== settings.MULCH_BILLING_API_KEY
    && /^[a-fA-F0-9]{64}$/.test(settings.PAYLOAD_ENCRYPTION_KEY || '') && !/^0{64}$/.test(settings.PAYLOAD_ENCRYPTION_KEY)
    && (nativeApproved || scoped) && typeof shopify?.withPaidOrderOwnership === 'function';
  const ready = async () => {
    try { return configured && await schemaReady(pool) && (!scoped || await paymentAuthorization.schemaReady()); }
    catch { return false; }
  };
  const fingerprint = payload => createHmac('sha256',Buffer.from(settings.PAYLOAD_ENCRYPTION_KEY,'hex'))
    .update('mulch-shopper-order-v1\0').update(JSON.stringify(payload)).digest('hex');
  async function status(id) {
    if (!UUID.test(id || '')) return safeState('blocked','checkout_unavailable');
    if (!(await schemaReady(pool))) return safeState('blocked','schema_unavailable');
    try {
      const row = (await pool.query('SELECT * FROM mulch_shopper_orders WHERE checkout_id=$1',[id])).rows[0];
      if (row) return publicRow(row);
      return configured ? safeState('pending','capture_pending') : safeState('blocked','writes_disabled');
    } catch { return safeState('blocked','schema_unavailable'); }
  }
  async function forAttempts(storeId,attemptIds) {
    if (!UUID.test(storeId || '') || !Array.isArray(attemptIds) || attemptIds.length < 1 || attemptIds.length > 100
      || attemptIds.some(id => !UUID.test(id || ''))) return {};
    if (!(await schemaReady(pool))) return {};
    try {
      const rows = (await pool.query(`SELECT attempt_id,state,issue,shopify_order_id,shopify_order_name FROM mulch_shopper_orders
        WHERE store_id=$1 AND attempt_id=ANY($2::uuid[])`,[storeId,[...new Set(attemptIds)]])).rows;
      return Object.fromEntries(rows.map(row => [row.attempt_id,publicRow(row)]));
    } catch { return {}; }
  }
  async function load(client,id) {
    const row = (await client.query('SELECT * FROM mulch_shopper_checkouts WHERE id=$1',[id])).rows[0];
    if (!row) throw orderIssue('identity_mismatch');
    const attempts = (await client.query('SELECT * FROM mulch_fee_attempts WHERE store_id=$1 AND command_key=$2',[row.store_id,`mulch-checkout-${id}`])).rows;
    if (attempts.length > 1) throw orderIssue('identity_mismatch');
    const store = (await client.query('SELECT * FROM mulch_fee_stores WHERE id=$1',[row.store_id])).rows[0];
    const attempt = attempts[0], binding = verifyCapturedCheckout(row,attempt,store);
    const snapshot = openOrderSnapshot(row,settings.PAYLOAD_ENCRYPTION_KEY);
    if (binding.shopDomain !== snapshot.binding.shopDomain || !/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(binding.shopDomain || '')
      || !/^gid:\/\/shopify\/Shop\/[1-9][0-9]*$/.test(binding.shopId || '')) throw orderIssue('identity_mismatch');
    if (scoped) {
      try {
        await paymentAuthorization.assertReserved({storeId:row.store_id,attemptId:attempt.id,grossMinor:attempt.gross_minor,
          operation:snapshot.config.paymentOperation,ownerId:row.owner_id,shopId:row.shop_id,shopDomain:binding.shopDomain,
          parentAccountId:row.parent_account_id,accountId:row.account_id,productId:row.product_id,reviewId:row.review_id,
          shippingResourceId:snapshot.review.shipping_resource_id,shippingVersion:snapshot.review.shipping_version},client);
      } catch { throw orderIssue('identity_mismatch'); }
    }
    const payload = buildShopperOrderPayload(row,attempt,snapshot);
    return {row,attempt,binding,payload,hash:fingerprint(payload)};
  }
  async function getRecord(client,id) { return (await client.query('SELECT * FROM mulch_shopper_orders WHERE checkout_id=$1',[id])).rows[0]; }
  async function saveIssue(client,id,state,issue) {
    const saved = (await client.query(`UPDATE mulch_shopper_orders SET state=$2,issue=$3,updated_at=clock_timestamp()
      WHERE checkout_id=$1 RETURNING *`,[id,state,issue])).rows[0];
    return saved ? publicRow(saved) : safeState(state,issue);
  }
  function assertRecord(record,proof) {
    const {binding:b,hash} = proof;
    if (record.checkout_id !== b.checkoutId || record.attempt_id !== b.attemptId || record.payment_id !== b.paymentId
      || record.store_id !== b.storeId || record.owner_id !== b.ownerId || record.shop_domain !== b.shopDomain
      || record.shop_id !== b.shopId || record.account_id !== b.accountId || record.payload_hash !== hash
      || record.checkout_tag !== checkoutTag(b.checkoutId)) throw orderIssue('identity_mismatch');
  }
  function assertNative(native,binding) {
    if (!native || native.shop !== binding.shopDomain || native.shopId !== binding.shopId || typeof native.read !== 'function'
      || typeof native.createOrder !== 'function' || !Number.isFinite(native.deadline) || native.deadline <= Date.now()) throw orderIssue('native_identity_mismatch');
  }
  async function lookup(native,proof) {
    assertNative(native,proof.binding);
    let data;
    try { data = await native.read(SHOPPER_ORDER_LOOKUP,{query:`tag:${checkoutTag(proof.row.id)}`}); }
    catch { throw orderIssue('native_lookup_unavailable'); }
    if (!data || data.errors || data.shop?.id !== proof.binding.shopId || data.shop?.myshopifyDomain !== proof.binding.shopDomain) throw orderIssue('native_identity_mismatch');
    if (data.shop.plan?.partnerDevelopment !== false || native.shop === TEST_SHOP) throw orderIssue('development_store_blocked');
    const connection = data.orders;
    if (connection?.pageInfo?.hasNextPage !== false || !Array.isArray(connection.nodes) || connection.nodes.length > 1) throw orderIssue('native_lookup_ambiguous');
    if (!connection.nodes.length) return null;
    return verifyNativeOrder(connection.nodes[0],proof.payload);
  }
  async function recordOrder(client,id,identity) {
    const saved = (await client.query(`UPDATE mulch_shopper_orders SET state='recorded',issue=NULL,
      shopify_order_id=$2,shopify_order_name=$3,recorded_at=COALESCE(recorded_at,clock_timestamp()),updated_at=clock_timestamp()
      WHERE checkout_id=$1 AND (shopify_order_id IS NULL OR shopify_order_id=$2) RETURNING *`,
    [id,identity.shopifyOrderId,identity.shopifyOrderName ?? null])).rows[0];
    if (!saved) throw orderIssue('native_proof_mismatch');
    return publicRow(saved);
  }
  async function complete(id) {
    if (!UUID.test(id || '')) return safeState('blocked','checkout_unavailable');
    if (!configured) return safeState('blocked','writes_disabled');
    if (!(await ready())) return safeState('blocked','schema_unavailable');
    let client;
    try { client = await pool.connect(); } catch { return safeState('unknown','storage_unavailable'); }
    let locked = false, broken = false;
    try {
      // Session lock, not transaction lock: release is guaranteed only after I/O.
      locked = (await client.query('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked',[`mulch-shopper-order:${id}`])).rows[0]?.locked === true;
      // Never occupy every pool connection waiting behind one network call: the
      // ownership provider may itself need this pool to check the original grant.
      if (!locked) return safeState('pending','writeback_busy');
      let record = await getRecord(client,id), proof;
      try { proof = await load(client,id); }
      catch (error) {
        const issue = error.orderIssue || 'snapshot_mismatch';
        const state = issue === 'capture_pending' ? 'pending' : 'review';
        // An old submission marker is never reset, even if current capture proof changes.
        return record ? await saveIssue(client,id,state,issue) : safeState(state,issue);
      }
      if (!record) {
        const b = proof.binding;
        await client.query(`INSERT INTO mulch_shopper_orders(checkout_id,attempt_id,payment_id,store_id,owner_id,shop_domain,shop_id,account_id,checkout_tag,payload_hash)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(checkout_id) DO NOTHING`,
        [id,b.attemptId,b.paymentId,b.storeId,b.ownerId,b.shopDomain,b.shopId,b.accountId,checkoutTag(id),proof.hash]);
        record = await getRecord(client,id);
      }
      try { assertRecord(record,proof); }
      catch { return await saveIssue(client,id,'review','identity_mismatch'); }
      if (record.state === 'recorded') return publicRow(record);
      try {
        return await shopify.withPaidOrderOwnership(proof.binding,async native => {
          assertNative(native,proof.binding);
          const found = await lookup(native,proof);
          // Re-resolve durable capture after all initial external reads, before a
          // native POST or recording an externally recovered order identity.
          const latest = await load(client,id); assertRecord(record,latest);
          proof = latest;
          if (found) return recordOrder(client,id,found);
          // A started call is one-way, including crash/timeout, an empty search,
          // explicit rejection, and later grant recovery. Never issue a second POST.
          if (record.write_started_at) return saveIssue(client,id,record.issue === 'native_rejected' ? 'review' : 'unknown',
            record.issue === 'native_rejected' ? 'native_rejected' : 'native_outcome_unknown');
          assertNative(native,proof.binding);
          const marked = (await client.query(`UPDATE mulch_shopper_orders SET state='submitting',issue=NULL,
            write_started_at=clock_timestamp(),updated_at=clock_timestamp() WHERE checkout_id=$1 AND write_started_at IS NULL RETURNING *`,[id])).rows[0];
          if (!marked) return saveIssue(client,id,'unknown','native_outcome_unknown');
          record = marked;
          let result;
          try {
            // Single autocommitted marker exists BEFORE the provider's single attempt.
            assertNative(native,proof.binding);
            result = await native.createOrder(proof.payload);
          } catch { return saveIssue(client,id,'unknown','native_outcome_unknown'); }
          if (result && result.order === null && Array.isArray(result.userErrors) && result.userErrors.length > 0) {
            return saveIssue(client,id,'review','native_rejected'); // Never persist raw messages/fields.
          }
          if (!result || !Array.isArray(result.userErrors) || result.userErrors.length !== 0
            || !/^gid:\/\/shopify\/Order\/[1-9][0-9]*$/.test(result.order?.id || '')) return saveIssue(client,id,'unknown','native_outcome_unknown');
          let verified;
          try { verified = await lookup(native,proof); }
          catch (error) { return saveIssue(client,id,error.orderIssue === 'native_proof_mismatch' ? 'review' : 'unknown',error.orderIssue || 'native_outcome_unknown'); }
          if (!verified) return saveIssue(client,id,'unknown','native_outcome_unknown');
          if (verified.shopifyOrderId !== result.order.id) return saveIssue(client,id,'review','native_proof_mismatch');
          const finalProof = await load(client,id); assertRecord(record,finalProof);
          return recordOrder(client,id,verified);
        });
      } catch (error) {
        const issue = error.orderIssue || 'native_access_unavailable';
        const review = ['identity_mismatch','snapshot_mismatch','capture_review','refund_review','native_lookup_ambiguous','native_proof_mismatch','native_identity_mismatch'].includes(issue);
        return await saveIssue(client,id,review ? 'review' : record.write_started_at ? 'unknown' : 'blocked',issue);
      }
    } catch (error) {
      // Database/network failure is never interpreted as permission to retry a POST.
      broken = true;
      return error.code === '23505' ? safeState('review','identity_mismatch') : safeState('unknown','storage_unavailable');
    } finally {
      if (locked) { try { await client.query('SELECT pg_advisory_unlock(hashtextextended($1,0))',[`mulch-shopper-order:${id}`]); } catch { broken = true; } }
      // Destroy a damaged session rather than returning a possible locked client.
      client.release(broken);
    }
  }
  return Object.freeze({complete,status,ready,forAttempts});
}
