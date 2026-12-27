import { randomUUID } from 'node:crypto';
import { FeeError, minor } from './policy.js';

const OPERATIONS = ['one_time', 'subscription', 'upsell', 'retention'];
const BINDINGS = { ownerId: 'owner_id', shopId: 'shop_id', shopDomain: 'shop_domain',
  parentAccountId: 'parent_account_id', accountId: 'account_id', productId: 'product_id',
  reviewId: 'review_id', shippingResourceId: 'shipping_resource_id', shippingVersion: 'shipping_version' };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ID = /^biz_[A-Za-z0-9]{1,100}$/;
const fail = (reason, status = 409) => { throw new FeeError(`payment_authorization_${reason}`,
  reason === 'invalid_input' ? 'Invalid payment authorization input.' : 'Current merchant payment authorization is required.', status); };
const safeError = error => error instanceof FeeError ? error : new FeeError('payment_authorization_unavailable',
  'Payment authorization is unavailable; reconcile the original attempt before retrying.', 503);
function amount(value) {
  try { if (minor(value) <= 0n) fail('invalid_input', 400); } catch { fail('invalid_input', 400); }
}
function validate(input, kind) {
  const extra = kind === 'approve' ? ['scopes', 'mode', 'approvalReference', 'approvedBy', 'expiresAt', 'maxGrossMinor', 'maxPayments']
    : kind === 'revoke' ? ['grantId', 'ownerId', 'approvedBy'] : ['operation', 'grossMinor', 'grantId', 'mode', 'attemptId'];
  const keys = kind === 'revoke' ? ['storeId', ...extra] : ['storeId', ...Object.keys(BINDINGS), ...extra];
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(input))
    || Object.keys(input).some(key => !keys.includes(key)) || typeof input.storeId !== 'string' || !UUID.test(input.storeId)) fail('invalid_input', 400);
  if (kind === 'status') return Object.freeze({ storeId: input.storeId });
  for (const key of ['shopId', 'shopDomain', 'productId'])
    if (Object.hasOwn(input, key) && typeof input[key] !== 'string') fail('invalid_input', 400);
  for (const key of ['ownerId', 'reviewId', 'approvedBy', 'grantId', 'attemptId'])
    if (Object.hasOwn(input, key) && (typeof input[key] !== 'string' || !UUID.test(input[key]))) fail('invalid_input', 400);
  for (const key of ['parentAccountId', 'accountId'])
    if (Object.hasOwn(input, key) && (typeof input[key] !== 'string' || !ID.test(input[key]))) fail('invalid_input', 400);
  if (Object.hasOwn(input, 'shopId') && !/^gid:\/\/shopify\/Shop\/[1-9][0-9]{0,19}$/.test(input.shopId)) fail('invalid_input', 400);
  if (Object.hasOwn(input, 'shopDomain') && !/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/.test(input.shopDomain)) fail('invalid_input', 400);
  if (Object.hasOwn(input, 'productId') && !/^prod_[A-Za-z0-9]{1,100}$/.test(input.productId)) fail('invalid_input', 400);
  if (Object.hasOwn(input, 'shippingResourceId') && input.shippingResourceId !== null
    && (typeof input.shippingResourceId !== 'string' || !UUID.test(input.shippingResourceId))) fail('invalid_input', 400);
  if (Object.hasOwn(input, 'shippingVersion') && input.shippingVersion !== null
    && (!Number.isSafeInteger(input.shippingVersion) || input.shippingVersion < 1 || input.shippingVersion > 2147483647)) fail('invalid_input', 400);
  if (Object.hasOwn(input, 'mode') && !['verification', 'live'].includes(input.mode)) fail('invalid_input', 400);
  if (kind === 'approve') {
    for (const key of ['storeId', ...Object.keys(BINDINGS), ...extra]) if (!Object.hasOwn(input, key)) fail('invalid_input', 400);
    if (input.accountId === input.parentAccountId || (input.shippingResourceId === null) !== (input.shippingVersion === null)
      || !Array.isArray(input.scopes) || !input.scopes.length || input.scopes.length > 4
      || input.scopes.some(scope => !OPERATIONS.includes(scope)) || new Set(input.scopes).size !== input.scopes.length
      || typeof input.approvalReference !== 'string' || !input.approvalReference.trim() || input.approvalReference.length > 200
      || /[\x00-\x1f\x7f]/.test(input.approvalReference)
      || typeof input.expiresAt !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(input.expiresAt)
      || !Number.isFinite(Date.parse(input.expiresAt))
      || new Date(input.expiresAt).toISOString() !== input.expiresAt.replace(/(?<=\d\d:\d\d:\d\d)Z$/, '.000Z')
      || !Number.isSafeInteger(input.maxPayments) || input.maxPayments < 1 || input.maxPayments > 100000) fail('invalid_input', 400);
    amount(input.maxGrossMinor);
  } else if (kind === 'revoke') {
    if (!UUID.test(input.grantId)) fail('invalid_input', 400);
  } else {
    if ((kind !== 'reserved' || Object.hasOwn(input, 'operation')) && !OPERATIONS.includes(input.operation)) fail('invalid_input', 400);
    if (['payment', 'reserved'].includes(kind) && !UUID.test(input.attemptId)) fail('invalid_input', 400);
    if (['payment', 'reserved'].includes(kind) || Object.hasOwn(input, 'grossMinor')) amount(input.grossMinor);
  }
  return Object.freeze({ ...input, ...(kind === 'approve' ? { scopes: Object.freeze([...input.scopes]) } : {}) });
}

// Construction performs no I/O. Owner/admin/session, entitlement and fresh native proof are controller obligations.
export function createPaymentAuthorization({ pool }) {
  async function schemaReady(client = pool) {
    try {
      // SQL parsing validates every required column. All metadata stays current;
      // only round trips are consolidated, never cached merchant approval.
      const value = (await client.query(`WITH shapes AS (
        SELECT g.id,g.store_id,g.owner_id,g.shop_id,g.shop_domain,g.parent_account_id,g.account_id,g.product_id,g.review_id,
          g.shipping_resource_id,g.shipping_version,g.scopes,g.mode,g.currency,g.approval_reference,g.approved_by,g.expires_at,
          g.max_gross_minor,g.max_payments,g.created_at,g.revoked_at,p.attempt_id,p.grant_id,p.operation,p.gross_minor,p.reserved_at,
          p.store_id AS reservation_store,
          s.id AS app_id,s.owner_id AS app_owner,s.shop_domain AS app_domain,a.owner_id AS account_owner,a.parent_account_id AS account_parent,
          a.account_id AS bound_account,a.shop_id AS account_shop,a.shop_domain AS account_domain,a.state,
          r.id AS review_id_check,r.store_id AS review_store,r.owner_id AS review_owner,r.shop_id AS review_shop,
          r.shop_domain AS review_domain,r.account_id AS review_account,r.product_id AS review_product,r.shipping_resource_id AS review_shipping,
          r.shipping_version AS review_version,r.enabled,r.expires_at AS review_expiry,f.id AS fee_id,f.store_id AS fee_store,f.gross_minor AS fee_gross
        FROM mulch_merchant_payment_authorizations g,mulch_merchant_payment_reservations p,mulch_app_stores s,
          mulch_merchant_whop_accounts a,mulch_shopper_checkout_reviews r,mulch_fee_attempts f LIMIT 0
      ), constraints AS (
        SELECT conrelid,count(*) FILTER (WHERE contype='f')::int AS fks,bool_and(convalidated) AS valid
        FROM pg_constraint WHERE conrelid IN ('mulch_merchant_payment_authorizations'::regclass,'mulch_merchant_payment_reservations'::regclass)
        GROUP BY conrelid
      ) SELECT EXISTS(SELECT 1 FROM mulch_schema_migrations WHERE version=30)
        AND (SELECT count(*) FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid WHERE NOT t.tgisinternal AND t.tgenabled='O'
          AND ((t.tgrelid='mulch_merchant_payment_authorizations'::regclass AND t.tgname='mulch_payment_authorization_immutable'
            AND p.proname=t.tgname AND t.tgtype=27)
          OR (t.tgrelid='mulch_merchant_payment_reservations'::regclass AND t.tgname='mulch_payment_reservation_immutable'
            AND p.proname=t.tgname AND t.tgtype=31)))=2
        AND (SELECT count(*) FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid WHERE i.indisvalid AND i.indisunique
          AND i.indrelid IN ('mulch_merchant_payment_authorizations'::regclass,'mulch_merchant_payment_reservations'::regclass)
          AND c.relname IN ('mulch_payment_authorization_one_current','mulch_merchant_payment_authorizations_pkey','mulch_merchant_payment_reservations_pkey'))=3
        AND (SELECT count(*) FROM constraints WHERE valid AND fks=CASE WHEN conrelid='mulch_merchant_payment_authorizations'::regclass THEN 5 ELSE 2 END)=2
        AS ready`)).rows[0];
      return value?.ready === true;
    } catch { return false; }
  }
  async function ready() { if (!await schemaReady()) fail('schema_unavailable', 503); }
  async function transaction(work) {
    let client;
    try {
      client = await pool.connect(); await client.query('BEGIN');
      await client.query("SET LOCAL lock_timeout='5s'");
      const result = await work(client);
      await client.query('COMMIT'); // No callback can follow an uncertain first commit.
      return result;
    } catch (error) {
      if (client) await client.query('ROLLBACK').catch(() => {});
      throw safeError(error);
    } finally { client?.release(); }
  }
  async function grant(client, storeId, lock = false, grantId) {
    const result = await client.query(`SELECT *,expires_at>clock_timestamp() AS unexpired FROM mulch_merchant_payment_authorizations
      WHERE store_id=$1 ${grantId ? 'AND id=$2' : 'AND revoked_at IS NULL'}
      ORDER BY created_at DESC,id DESC LIMIT 1${lock ? ' FOR UPDATE' : ''}`, grantId ? [storeId, grantId] : [storeId]);
    return result.rows[0];
  }
  async function used(client, grantId) {
    return (await client.query(`SELECT COALESCE(sum(gross_minor),0)::text AS gross,count(*)::int AS count
      FROM mulch_merchant_payment_reservations WHERE grant_id=$1`, [grantId])).rows[0];
  }
  async function current(client, g, lock = false) {
    const row = (await client.query(`SELECT s.owner_id,s.shop_domain,a.owner_id AS account_owner,a.shop_domain AS account_domain,
      a.shop_id AS account_shop,a.parent_account_id,a.account_id,a.state,
      r.store_id AS review_store,r.owner_id AS review_owner,r.shop_domain AS review_domain,r.shop_id AS review_shop,
      r.account_id AS review_account,r.product_id,r.shipping_resource_id,r.shipping_version,r.enabled,
      r.expires_at>clock_timestamp() AS review_unexpired
      FROM mulch_app_stores s JOIN mulch_merchant_whop_accounts a ON a.store_id=s.id
      JOIN mulch_shopper_checkout_reviews r ON r.id=$2 WHERE s.id=$1${lock ? ' FOR SHARE OF s,a,r' : ''}`, [g.store_id, g.review_id])).rows[0];
    if (!row || row.owner_id !== g.owner_id || row.shop_domain !== g.shop_domain || row.account_owner !== g.owner_id
      || row.account_domain !== g.shop_domain || row.account_shop !== g.shop_id || row.parent_account_id !== g.parent_account_id
      || row.account_id !== g.account_id || row.state !== 'bound' || row.review_store !== g.store_id || row.review_owner !== g.owner_id
      || row.review_domain !== g.shop_domain || row.review_shop !== g.shop_id || row.review_account !== g.account_id
      || row.product_id !== g.product_id || row.shipping_resource_id !== g.shipping_resource_id || row.shipping_version !== g.shipping_version) return 'binding_changed';
    if (!row.enabled || !row.review_unexpired) return 'review_not_current';
    if (g.shipping_resource_id) {
      const shipping = (await client.query(`SELECT version,status FROM mulch_app_resources WHERE id=$1 AND store_id=$2 AND kind='shipping'
        ${lock ? 'FOR SHARE' : ''}`, [g.shipping_resource_id, g.store_id])).rows[0];
      if (!shipping || shipping.version !== g.shipping_version || !['draft', 'configured', 'active'].includes(shipping.status)) return 'binding_changed';
    }
    return null;
  }
  async function reason(client, g, lock = false) {
    if (!g) return 'absent';
    if (g.revoked_at) return 'revoked';
    if (!g.unexpired) return 'expired';
    return current(client, g, lock);
  }
  function matches(input, g) {
    for (const [key, column] of Object.entries(BINDINGS))
      if (Object.hasOwn(input, key) && input[key] !== g[column]) fail('binding_changed');
    if (input.grantId && input.grantId !== g.id) fail('attempt_conflict');
    if (input.mode && input.mode !== g.mode) fail('mode_not_approved');
    if (!g.scopes.includes(input.operation)) fail('operation_not_approved');
    if (input.operation === 'retention' && !g.scopes.includes('subscription')) fail('operation_not_approved');
  }
  function view(g, totals, disabledReason) {
    return { grantId: g?.id ?? null, currency: 'usd', mode: g?.mode ?? null, scopes: g?.scopes ?? [],
      maxGrossMinor: g?.max_gross_minor ?? null, maxPayments: g?.max_payments ?? null,
      reservedGrossMinor: totals?.gross ?? '0', reservedPayments: totals?.count ?? 0,
      expiresAt: g?.expires_at?.toISOString() ?? null, current: !disabledReason,
      schemaReady: disabledReason !== 'schema_unavailable', reason: disabledReason, disabledReason };
  }
  function budget(g, totals, grossMinor) {
    if (totals.count >= g.max_payments || BigInt(totals.gross) >= BigInt(g.max_gross_minor)
      || (grossMinor && BigInt(totals.gross) + BigInt(grossMinor) > BigInt(g.max_gross_minor))) fail('budget_exhausted');
  }
  async function status(storeId) {
    validate({ storeId }, 'status');
    if (!await schemaReady()) return view(null, null, 'schema_unavailable');
    try {
      let g = await grant(pool, storeId);
      if (!g) g = (await pool.query(`SELECT *,expires_at>clock_timestamp() AS unexpired FROM mulch_merchant_payment_authorizations
        WHERE store_id=$1 ORDER BY created_at DESC,id DESC LIMIT 1`, [storeId])).rows[0];
      const totals = g ? await used(pool, g.id) : null;
      let disabled = await reason(pool, g);
      if (!disabled && (totals.count >= g.max_payments || BigInt(totals.gross) >= BigInt(g.max_gross_minor))) disabled = 'budget_exhausted';
      return view(g, totals, disabled);
    } catch { return view(null, null, 'unavailable'); }
  }
  async function assertAllowed(value) {
    const input = validate(value, 'assert'); await ready();
    try {
      const g = await grant(pool, input.storeId), disabled = await reason(pool, g);
      if (disabled) fail(disabled); matches(input, g);
      const totals = await used(pool, g.id);
      const prior = input.attemptId ? (await pool.query('SELECT * FROM mulch_merchant_payment_reservations WHERE attempt_id=$1', [input.attemptId])).rows[0] : null;
      if (prior && (prior.grant_id !== g.id || prior.store_id !== input.storeId || prior.operation !== input.operation
        || (input.grossMinor && prior.gross_minor !== input.grossMinor))) fail('attempt_conflict');
      if (!prior) budget(g, totals, input.grossMinor);
      return view(g, totals, null);
    } catch (error) { throw safeError(error); }
  }
  /** Historical proof ONLY: no current grant, reservation, budget reset or provider callback.
   * Completion of the original captured payment survives expiry/revocation; callers
   * must independently verify capture and the original payment/snapshot identity.
   */
  async function assertReserved(value, client = pool) {
    const input = validate(value, 'reserved');
    if (!await schemaReady(client)) fail('schema_unavailable', 503);
    try {
      const g = (await client.query(`SELECT g.*,p.store_id AS reservation_store_id,
        p.gross_minor::text AS reservation_gross_minor,p.operation AS reservation_operation
        FROM mulch_merchant_payment_reservations p JOIN mulch_merchant_payment_authorizations g
          ON g.id=p.grant_id AND g.store_id=p.store_id WHERE p.attempt_id=$1 AND p.store_id=$2`,
      [input.attemptId,input.storeId])).rows[0];
      if (!g || g.reservation_store_id !== input.storeId || g.reservation_gross_minor !== input.grossMinor
        || !OPERATIONS.includes(g.reservation_operation)
        || (input.operation && input.operation !== g.reservation_operation)) fail('attempt_conflict');
      matches({...input,operation:g.reservation_operation},g);
      return Object.freeze({grantId:g.id,storeId:input.storeId,attemptId:input.attemptId,
        operation:g.reservation_operation,grossMinor:g.reservation_gross_minor,mode:g.mode});
    } catch (error) { throw safeError(error); }
  }
  async function approve(value) {
    // The controller calls these operations; persisted/public grants call them scopes.
    if (value && Object.hasOwn(value, 'operations')) {
      if (Object.hasOwn(value, 'scopes')) fail('invalid_input', 400);
      const { operations, ...rest } = value; value = { ...rest, scopes: operations };
    }
    const input = validate(value, 'approve'); await ready();
    await transaction(async client => {
      // The explicit controller payload must name every immutable identity and limit. No review-to-grant conversion.
      await client.query('SELECT id FROM mulch_app_stores WHERE id=$1 FOR UPDATE', [input.storeId]);
      const candidate = { store_id: input.storeId, ...Object.fromEntries(Object.entries(BINDINGS).map(([key, column]) => [column, input[key]])) };
      const disabled = await current(client, candidate, true); if (disabled) fail(disabled);
      if (await grant(client, input.storeId)) fail('existing_grant'); // Expiry never silently revokes an approval.
      if (!(await client.query('SELECT $1::timestamptz>clock_timestamp() AS valid', [input.expiresAt])).rows[0].valid) fail('expired');
      await client.query(`INSERT INTO mulch_merchant_payment_authorizations(id,store_id,owner_id,shop_id,shop_domain,parent_account_id,
        account_id,product_id,review_id,shipping_resource_id,shipping_version,scopes,mode,approval_reference,approved_by,expires_at,max_gross_minor,max_payments)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
      [randomUUID(), input.storeId, input.ownerId, input.shopId, input.shopDomain, input.parentAccountId, input.accountId, input.productId,
        input.reviewId, input.shippingResourceId, input.shippingVersion, input.scopes, input.mode, input.approvalReference, input.approvedBy,
        input.expiresAt, input.maxGrossMinor, input.maxPayments]);
    });
    return status(input.storeId);
  }
  async function revoke(value) {
    const input = validate(value, 'revoke'); await ready();
    await transaction(async client => {
      const g = await grant(client, input.storeId, true, input.grantId);
      if (!g) fail('absent'); if (input.ownerId && input.ownerId !== g.owner_id) fail('binding_changed');
      await client.query('UPDATE mulch_merchant_payment_authorizations SET revoked_at=COALESCE(revoked_at,clock_timestamp()) WHERE id=$1', [g.id]);
    });
    return status(input.storeId);
  }
  async function withPayment(value, work) {
    const input = validate(value, 'payment'); if (typeof work !== 'function') fail('invalid_input', 400); await ready();
    const reservation = await transaction(async client => {
      const g = await grant(client, input.storeId, true), disabled = await reason(client, g, true);
      if (disabled) fail(disabled); matches(input, g);
      const prior = (await client.query('SELECT * FROM mulch_merchant_payment_reservations WHERE attempt_id=$1', [input.attemptId])).rows[0];
      if (prior && (prior.grant_id !== g.id || prior.store_id !== input.storeId
        || prior.operation !== input.operation || prior.gross_minor !== input.grossMinor)) fail('attempt_conflict');
      if (!prior) {
        const totals = await used(client, g.id); budget(g, totals, input.grossMinor);
        const attempt = (await client.query('SELECT store_id,gross_minor FROM mulch_fee_attempts WHERE id=$1', [input.attemptId])).rows[0];
        if (!attempt || attempt.store_id !== input.storeId || (attempt.gross_minor !== null && attempt.gross_minor !== input.grossMinor)) fail('attempt_conflict');
        await client.query(`INSERT INTO mulch_merchant_payment_reservations(attempt_id,grant_id,store_id,operation,gross_minor)
          VALUES($1,$2,$3,$4,$5)`, [input.attemptId, g.id, input.storeId, input.operation, input.grossMinor]);
      }
      return { grantId: g.id, replayed: Boolean(prior) };
    });
    // Phase two cannot refund/release phase one's committed receipt, even on callback failure or commit loss.
    return transaction(async client => {
      const g = await grant(client, input.storeId, true, reservation.grantId), disabled = await reason(client, g, true);
      if (disabled) fail(disabled); matches(input, g);
      const totals = await used(client, g.id);
      const fresh = (await client.query(`SELECT g.expires_at>clock_timestamp() AS valid,r.enabled AND r.expires_at>clock_timestamp() AS review_current
        FROM mulch_merchant_payment_authorizations g JOIN mulch_shopper_checkout_reviews r ON r.id=g.review_id WHERE g.id=$1`, [g.id])).rows[0];
      if (!fresh?.valid) fail('expired'); if (!fresh.review_current) fail('review_not_current');
      // The parent bounds provider work to 15s and must reuse the original command/idempotency identity on replay.
      return work(Object.freeze({ grantId: g.id, storeId: input.storeId, attemptId: input.attemptId,
        operation: input.operation, grossMinor: input.grossMinor, mode: g.mode, replayed: reservation.replayed,
        reservedGrossMinor: totals.gross, reservedPayments: totals.count }));
    });
  }
  return Object.freeze({ schemaReady, status, assertAllowed, assertReserved, withPayment, approve, revoke });
}
