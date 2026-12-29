import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { Vault } from '@mulch/merchant-fees/src/vault.js';
import { AppError, fail, object, readBody, send, text, uuid } from './security.js';
import { premium } from './validation.js';
import { customerDeliveryAddress } from './customer-future-deliveries.js';

export const CUSTOMER_PORTAL_POLICY = 'mulch-customer-portal-2026-12-10';
const PUBLIC = /^\/api\/customer-portal\/stores\/([0-9a-f-]{36})\/(exchange|sign-in|sign-in-start|sign-in-session|session|subscriptions|logout|actions\/[0-9a-f-]{36}|subscriptions\/[0-9a-f-]{36}\/(cancel|pause|resume|deliveries|deliveries\/[0-9a-f-]{36}(?:\/quote)?|payment-method|payment-method\/consent|payment-method\/setup|payment-method\/setups\/[0-9a-f-]{36}\/complete))$/i;
const MERCHANT = /^\/api\/stores\/([0-9a-f-]{36})\/customer-portal(?:\/(access-links|revoke))?$/i;
export function isCustomerPortalPublicPath(pathname) { return typeof pathname === 'string' && PUBLIC.test(pathname); }
export const matchesCustomerPortalPublic = isCustomerPortalPublicPath;
export const CUSTOMER_PORTAL_PROVIDER_CONTRACTS = Object.freeze({
  cancellation: 'https://docs.whop.com/developer/guides/memberships',
  pause: 'https://docs.whop.com/api-reference/memberships/pause-membership',
  resume: 'https://docs.whop.com/api-reference/memberships/resume-membership',
  // Whop memberships.cancel must receive cancel_at_period_end:true explicitly.
  // Pause/resume are payment collection operations, not fulfillment changes.
  // Native implementation, account permissions and pinned API belong to the adapter.
});
const hash = value => createHash('sha256').update(value).digest('hex');
const secret = () => randomBytes(32).toString('base64url');
const customerKey = value => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_.:-]{1,200}$/.test(value)) fail('invalid_input', 'A bound customer identifier is required.');
  return value;
};
const validToken = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
const unavailable = () => fail('portal_unavailable', 'Customer portal is not configured or could not be verified. No provider success is implied.', 503);
const denied = () => fail('portal_unauthorized', 'A current customer access capability is required.', 401);
const iso = value => {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) unavailable();
  return date.toISOString();
};
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const missingSchema = error => ['42P01', '42703', '42883'].includes(error?.code);

/**
 * Injectable subscriptionAdapter (no credentials or native calls in this module):
 * configured === true; resolveCustomer({row,storeId,customerId}) returns a VERIFIED
 * {storeId,customerId,accountId} binding. accountId must be this store's dedicated
 * child, never the platform parent. assertBinding(scope) below checks the returned
 * account; resolveCustomer must independently verify the permanent child binding.
 * listSubscriptions(scope), getSubscription({...scope,subscriptionId}) return
 * normalized verified subscriptions: {id (local UUID),storeId,customerId,accountId,
 * verified:true,title,status,currentPeriodEnd,cancelAtPeriodEnd,paused,
 * capabilities:{cancelAtPeriodEnd:boolean,pause:boolean,resume:boolean,delivery:boolean},
 * capabilityReasons?:{pause?:string}}. No native IDs/URLs/tokens enter public DTOs.
 * cancelAtPeriodEnd/pause/resume({...scope,subscriptionId,actionId,idempotencyKey,
 * cancelAtPeriodEnd:true [cancel only]}) return {verified:true,...binding,
 * subscription:<normalized subscription>}. MUST retrieve native state after mutation.
 * listDeliveries(scope) returns verified normalized deliveries (see deliveryDTO).
 * updateFutureDelivery({...scope,subscriptionId,deliveryId,expectedVersion,address,
 * deliveryAt,actionId,idempotencyKey,onlyFuture:true}) MUST atomically lock the
 * fulfillment/billing row, reject billed/paid/order-bound or nonfuture records,
 * recheck expectedVersion and exact ownership, and never modify billed snapshots,
 * completion queue, Shopify orders, price, tax, charges or shared fee ledger.
 * Returns {verified:true,...binding,delivery:<normalized delivery>} AFTER commit.
 * reconcileAction({...scope,subscriptionId,actionId,type,deliveryId}) is READ ONLY:
 * returns null (unknown) or the same verified result for this EXACT action, not
 * merely the subscription's current state. This prevents stale replay after resume.
 * customerAuth (optional): verify(req,{storeId}) must verify a real customer sign-in
 * returning {verified:true,storeId,customerId,expiresAt}; verifyCsrf(req,identity)
 * must return true. Neither email nor public membership IDs constitute authority.
 * repository is an optional durable implementation of CustomerPortalRepository's
 * methods; production defaults to PostgreSQL. In-memory test repositories are not
 * usable production authority. Models.storeRow retains paid/admin and ownership.
 */
export class CustomerPortalRepository {
  constructor(pool, deliveryVault) { this.pool = pool; this.deliveryVault = deliveryVault; }
  decodeAction(action) {
    if (!action?.result?.encryptedDeliveryResult) return action;
    let result;
    try { result = this.deliveryVault.open(action.result.encryptedDeliveryResult, `mulch-customer-portal-action:${action.id}`); } catch { unavailable(); }
    return { ...action, result };
  }
  async transaction(work) {
    const client = await this.pool.connect();
    try { await client.query('BEGIN'); await client.query("SET LOCAL lock_timeout='5s'"); const value = await work(client); await client.query('COMMIT'); return value; }
    catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }
  async schemaReady() {
    if (!this.pool?.query || !this.pool?.connect) return false;
    try {
      const result = await this.pool.query(`SELECT to_regclass('mulch_portal_access_links') IS NOT NULL
        AND to_regclass('mulch_portal_sessions') IS NOT NULL AND to_regclass('mulch_portal_actions') IS NOT NULL
        AND to_regclass('mulch_portal_rate_limits') IS NOT NULL
        AND EXISTS(SELECT 1 FROM mulch_schema_migrations WHERE version=10) AS ready`);
      return result.rows[0]?.ready === true;
    } catch (error) { if (missingSchema(error)) return false; throw error; }
  }
  async rateLimit(key, limit) {
    const window = Math.floor(Date.now() / 60000);
    const result = await this.pool.query(`INSERT INTO mulch_portal_rate_limits(key_hash,window_start,hits,expires_at)
      VALUES($1,$2,1,clock_timestamp()+interval '2 minutes') ON CONFLICT(key_hash,window_start)
      DO UPDATE SET hits=mulch_portal_rate_limits.hits+1 RETURNING hits`, [hash(key), window]);
    if (result.rows[0]?.hits > limit) fail('portal_rate_limited', 'Too many portal requests. Try again shortly.', 429);
  }
  async createLink(value) {
    await this.pool.query(`INSERT INTO mulch_portal_access_links(id,store_id,customer_key,owner_id,token_hash,expires_at,account_id)
      VALUES($1,$2,$3,$4,$5,$6,$7)`, [value.id, value.storeId, value.customerId, value.ownerId, value.tokenHash, value.expiresAt, value.accountId]);
  }
  async consumeLink(value) {
    return this.transaction(async client => {
      // Serializes link exchange with owner revocation across all sessions/links.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`portal-customer:${value.storeId}`]);
      const consumed = await client.query(`UPDATE mulch_portal_access_links SET consumed_at=clock_timestamp()
        WHERE id=$1 AND store_id=$2 AND token_hash=$3 AND consumed_at IS NULL AND revoked_at IS NULL
        AND expires_at>clock_timestamp() RETURNING customer_key,account_id`, [value.linkId, value.storeId, value.linkHash]);
      if (!consumed.rows[0]) denied();
      const customerId = consumed.rows[0].customer_key;
      const accountId = consumed.rows[0].account_id;
      await this.insertSession(client, { ...value, customerId, accountId });
      return { customerId, accountId };
    });
  }
  async insertSession(client, value) {
    await client.query(`INSERT INTO mulch_portal_sessions(id,store_id,customer_key,token_hash,csrf_hash,policy_version,consented_at,expires_at,account_id)
      VALUES($1,$2,$3,$4,$5,$6,clock_timestamp(),$7,$8)`,
    [value.id, value.storeId, value.customerId, value.tokenHash, value.csrfHash, CUSTOMER_PORTAL_POLICY, value.expiresAt, value.accountId]);
  }
  async createSession(value) {
    return this.transaction(async client => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`portal-customer:${value.storeId}`]);
      await this.insertSession(client, value);
    });
  }
  async authorize(storeId, tokenHash) {
    const result = await this.pool.query(`SELECT id,customer_key AS "customerId",account_id AS "accountId",csrf_hash AS "csrfHash",expires_at AS "expiresAt"
      FROM mulch_portal_sessions WHERE store_id=$1 AND token_hash=$2 AND revoked_at IS NULL
      AND expires_at>clock_timestamp() AND policy_version=$3`, [storeId, tokenHash, CUSTOMER_PORTAL_POLICY]);
    return result.rows[0] ?? null;
  }
  async logout(id) { await this.pool.query('UPDATE mulch_portal_sessions SET revoked_at=clock_timestamp() WHERE id=$1 AND revoked_at IS NULL', [id]); }
  async revoke(storeId, customerId) {
    await this.transaction(async client => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`portal-customer:${storeId}`]);
      for (const table of ['mulch_portal_access_links', 'mulch_portal_sessions']) {
        await client.query(`UPDATE ${table} SET revoked_at=clock_timestamp() WHERE store_id=$1 AND customer_key=$2 AND revoked_at IS NULL`, [storeId, customerId]);
      }
    });
  }
  async reserve(value) {
    return this.transaction(async client => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`portal-subscription:${value.storeId}:${value.subscriptionId}`]);
      const previous = await client.query(`SELECT * FROM mulch_portal_actions WHERE store_id=$1 AND customer_key=$2 AND request_id=$3`, [value.storeId, value.customerId, value.requestId]);
      if (previous.rows[0]) return { action: this.decodeAction(previous.rows[0]), created: false };
      const unresolved = await client.query(`SELECT id FROM mulch_portal_actions WHERE store_id=$1 AND subscription_id=$2 AND state IN ('submitting','unknown') LIMIT 1`, [value.storeId, value.subscriptionId]);
      if (unresolved.rows.length) fail('portal_action_unresolved', 'An earlier subscription action is unresolved. Check its status before another action.', 409);
      const result = await client.query(`INSERT INTO mulch_portal_actions(id,store_id,customer_key,subscription_id,delivery_id,request_id,request_hash,type,state,expected_version,account_id)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,'submitting',$9,$10) RETURNING *`,
      [value.id, value.storeId, value.customerId, value.subscriptionId, value.deliveryId ?? null, value.requestId, value.requestHash, value.type, value.expectedVersion ?? null, value.accountId]);
      return { action: result.rows[0], created: true };
    });
  }
  async getAction(storeId, customerId, id) {
    return this.decodeAction((await this.pool.query(`SELECT * FROM mulch_portal_actions WHERE id=$1 AND store_id=$2 AND customer_key=$3`, [id, storeId, customerId])).rows[0]) ?? null;
  }
  async finish(id, state, result) {
    let stored = result;
    if (result?.delivery) {
      if (typeof this.deliveryVault?.seal !== 'function') unavailable();
      stored = { encryptedDeliveryResult: this.deliveryVault.seal(result, `mulch-customer-portal-action:${id}`) };
    }
    const updated = await this.pool.query(`UPDATE mulch_portal_actions SET state=$2,result=$3::jsonb,updated_at=clock_timestamp()
      WHERE id=$1 AND state IN ('submitting','unknown') RETURNING *`, [id, state, JSON.stringify(stored)]);
    if (updated.rows[0]) return this.decodeAction(updated.rows[0]);
    return this.decodeAction((await this.pool.query('SELECT * FROM mulch_portal_actions WHERE id=$1', [id])).rows[0]);
  }
}

export function createCustomerPortal({ pool, env = {}, models, subscriptionAdapter, customerAuth, repository, deliveryVault }) {
  let vault = deliveryVault;
  if (!vault && /^[a-fA-F0-9]{64}$/.test(env.MULCH_CUSTOMER_AUTH_KEY || '') && !/^0{64}$/.test(env.MULCH_CUSTOMER_AUTH_KEY)) vault = new Vault(env.MULCH_CUSTOMER_AUTH_KEY);
  const db = repository ?? new CustomerPortalRepository(pool, vault);
  const adapter = subscriptionAdapter;
  const SAFE_ADAPTER_ERRORS = new Map([
    ['invalid_input', ['invalid_input', 400, 'Enter a valid future delivery date and complete shipping address.']],
    ['shopper_address_region_invalid', ['portal_delivery_address_invalid', 400, 'Enter a valid state or province name or code for this country.']],
    ['shopper_shipping_unsupported', ['portal_delivery_shipping_unsupported', 409, 'No reviewed shipping zone supports this destination country.']],
    ['shopper_location_unverified', ['portal_delivery_tax_unverified', 409, 'Tax location could not be verified for this shipping address.']],
    ['quote_not_payable', ['portal_delivery_tax_unverified', 409, 'Tax could not be calculated for this shipping address.']],
    ['portal_delivery_immutable', ['portal_delivery_immutable', 409, 'Only an unbilled future scheduled delivery can change.']],
    ['portal_delivery_version_conflict', ['portal_delivery_version_conflict', 409, 'This delivery changed. Reload before requesting a new quote.']],
    ['portal_delivery_pricing_required', ['portal_delivery_pricing_required', 409, 'Address changes need fresh tax/shipping pricing and consent to changed totals.']],
    ['portal_delivery_quote_expired', ['portal_delivery_quote_expired', 409, 'This address quote expired. Request a fresh quote.']],
    ['portal_delivery_consent_required', ['portal_delivery_consent_required', 409, 'Explicitly accept the exact quoted total and quote hash.']],
    ['portal_idempotency_conflict', ['portal_idempotency_conflict', 409, 'The request ID is bound to a different action.']],
    ['customer_subscription_busy', ['customer_subscription_busy', 409, 'This subscription is currently processing. Wait briefly and try again.']],
  ]);
  async function callAdapter(method, input) {
    try { return await adapter[method](input); }
    catch (error) {
      const code = typeof error?.code === 'string' ? error.code : 'unknown';
      console.warn({ event: 'mulch_customer_portal_adapter_error', method, code, status: Number.isInteger(error?.status) ? error.status : 500 });
      const mapped = SAFE_ADAPTER_ERRORS.get(code);
      if (mapped) fail(mapped[0], mapped[2], mapped[1]);
      unavailable();
    }
  }
  async function ready() {
    if (!models?.storeRow || adapter?.configured !== true || typeof adapter.resolveCustomer !== 'function'
      || typeof adapter.getSubscription !== 'function' || typeof adapter.listSubscriptions !== 'function'
      || !(await db.schemaReady())) unavailable();
  }
  function origin(req) {
    let parsed;
    try { parsed = new URL(env.APP_ORIGIN); } catch { unavailable(); }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.origin !== env.APP_ORIGIN || parsed.username || parsed.password) unavailable();
    if (req.headers.origin !== parsed.origin) fail('csrf_invalid', 'Portal mutations require the exact application origin.', 403);
  }
  async function store(storeId, context) {
    let row;
    if (context?.row) {
      if (!context.session?.user || context.row.id !== storeId || context.row.owner_id !== context.session.user.id) fail('not_found', 'Store not found.', 404);
      row = await models.storeRow(context.session.user.id, storeId);
    } else {
      const found = await pool.query('SELECT owner_id FROM mulch_app_stores WHERE id=$1', [storeId]);
      if (!found.rows[0]) fail('not_found', 'Store not found.', 404);
      row = await models.storeRow(found.rows[0].owner_id, storeId);
    }
    premium(row.plan);
    return row;
  }
  function assertBinding(value, scope) {
    if (value?.verified !== true || value.storeId !== scope.storeId || value.customerId !== scope.customerId
      || value.accountId !== scope.accountId) unavailable();
  }
  async function scopeFor(row, customerId, authenticated = false) {
    customerKey(customerId);
    // This flag is internal only: never read from a request or a public identity
    // field. Owner-issued links still require an existing enrolled customer.
    const method = authenticated && typeof adapter.resolveAuthenticatedCustomer === 'function' ? 'resolveAuthenticatedCustomer' : 'resolveCustomer';
    const binding = await callAdapter(method, { row, storeId: row.id, customerId });
    if (binding?.verified !== true || binding.storeId !== row.id || binding.customerId !== customerId
      || !/^biz_[A-Za-z0-9]{1,100}$/.test(binding.accountId || '') || binding.accountId === 'biz_9mMz04b8KEJcd7') unavailable();
    return { row, storeId: row.id, customerId, accountId: binding.accountId };
  }
  function subscriptionDTO(value, scope, expectedId) {
    assertBinding(value, scope); uuid(value.id);
    if (expectedId && value.id !== expectedId) unavailable();
    const statuses = ['active', 'trialing', 'past_due', 'completed', 'canceled', 'expired', 'unresolved', 'scheduled'];
    if (!statuses.includes(value.status) || typeof value.cancelAtPeriodEnd !== 'boolean' || typeof value.paused !== 'boolean') unavailable();
    const capabilities = Object.fromEntries(['cancelAtPeriodEnd', 'pause', 'resume', 'delivery'].map(key => [key, value.capabilities?.[key] === true && typeof adapter[key === 'cancelAtPeriodEnd' ? key : key === 'delivery' ? 'updateFutureDelivery' : key] === 'function']));
    let pauseReason = 'Pause is not supported or not verified for this subscription provider binding.';
    if (value.capabilityReasons?.pause === 'provider_unsupported') pauseReason = 'This provider does not support subscription pause.';
    if (value.capabilityReasons?.pause === 'permission_missing') pauseReason = 'The store provider credential does not have verified permission to pause billing.';
    if (value.capabilityReasons?.pause === 'not_recurring') pauseReason = 'Pause applies only to a recurring subscription.';
    return { id: value.id, title: typeof value.title === 'string' ? text(value.title, 'Subscription title', 200) : 'Subscription',
      status: value.status, currentPeriodEnd: value.currentPeriodEnd == null ? null : iso(value.currentPeriodEnd),
      cancelAtPeriodEnd: value.cancelAtPeriodEnd, paused: value.paused, capabilities,
      pauseReason: capabilities.pause ? null : pauseReason };
  }
  function deliveryDTO(value, scope, subscriptionId, expectedId) {
    assertBinding(value, scope); uuid(value.id);
    if (value.subscriptionId !== subscriptionId || (expectedId && value.id !== expectedId)
      || !['scheduled', 'billed', 'fulfilled', 'canceled'].includes(value.state)
      || typeof value.billed !== 'boolean' || !Number.isSafeInteger(value.version) || value.version < 1) unavailable();
    const deliveryAt = iso(value.deliveryAt);
    const immutable = value.billed || value.state !== 'scheduled' || value.orderBound === true || value.paid === true || new Date(deliveryAt).getTime() <= Date.now();
    return { id: value.id, subscriptionId, state: value.state, version: value.version, deliveryAt,
      editable: !immutable && value.dateEditable !== false, address: value.address ? address(value.address) : null,
      addressEditable: !immutable && value.addressEditable !== false,
      ...(value.addressSummary ? { addressSummary: { country: text(value.addressSummary.country, 'Country', 2),
        state: text(value.addressSummary.state ?? '', 'State', 100, true), postalCode: text(value.addressSummary.postalCode ?? '', 'Postal code', 32, true) } } : {}),
      ...(value.addressEditable === false ? { addressReason: 'Address changes require fresh tax/shipping pricing and consent to changed totals; no address or amount will change here.' } : {}) };
  }
  function address(input) {
    object(input, ['name', 'line1', 'line2', 'city', 'region', 'postalCode', 'country'], ['name', 'line1', 'city', 'postalCode', 'country']);
    const result = {};
    // Preserve accepted checkout address strings; date-only edits must not
    // truncate a longer original shipping address or change its tax meaning.
    for (const [key, max] of [['name', 250], ['line1', 250], ['line2', 250], ['city', 250], ['region', 250], ['postalCode', 250]]) {
      if (input[key] !== undefined) result[key] = text(input[key], 'Delivery address', max, ['line2', 'region'].includes(key));
    }
    if (typeof input.country !== 'string' || !/^[A-Z]{2}$/.test(input.country)) fail('invalid_input', 'Delivery country must be an uppercase two-letter code.');
    return { ...result, country: input.country };
  }
  async function authorize(req, row, mutation) {
    const token = req.headers['x-mulch-portal-token'];
    if (!validToken(token)) denied();
    const session = await db.authorize(row.id, hash(token));
    if (!session || new Date(session.expiresAt).getTime() <= Date.now()) denied();
    if (mutation && (!validToken(req.headers['x-mulch-portal-csrf']) || hash(req.headers['x-mulch-portal-csrf']) !== session.csrfHash)) fail('csrf_invalid', 'The current customer portal CSRF token is required.', 403);
    const scope = await scopeFor(row, session.customerId, true);
    if (scope.accountId !== session.accountId) unavailable();
    return { session, scope };
  }
  const actionDTO = action => ({ id: action.id, type: action.type, state: action.state,
    ...(action.state === 'succeeded' && action.result ? { result: action.result } : {}),
    ...(action.state === 'rejected' ? { message: 'This action was rejected before provider submission. Reload to review current subscription details.' }
      : action.state !== 'succeeded' ? { message: 'Outcome is not confirmed. Do not repeat with a new request ID.' } : {}) });
  async function normalizedResult(value, scope, action) {
    assertBinding(value, scope);
    if (value.actionId !== action.id || action.account_id !== scope.accountId) unavailable();
    if (action.type === 'delivery') {
      const delivery = deliveryDTO(value.delivery, scope, action.subscription_id, action.delivery_id);
      // A historical committed action remains valid after its delivery becomes
      // billed/past. Reconciliation never infers success from live editability.
      if (delivery.version <= action.expected_version) unavailable();
      const command = { requestId: action.request_id, confirmed: true, expectedVersion: action.expected_version, deliveryAt: delivery.deliveryAt };
      const candidates = [command, { ...command, address: delivery.address }];
      if (value.acceptance) {
        const acceptance = value.acceptance;
        uuid(acceptance.proposalId);
        if (!/^(0|[1-9][0-9]{0,15})$/.test(acceptance.acceptedTotalMinor ?? '') || !/^[a-f0-9]{64}$/.test(acceptance.acceptedQuoteHash ?? '')
          || value.acceptedPrices?.grossMinor !== acceptance.acceptedTotalMinor || value.chargePerformed !== false) unavailable();
        candidates.push({ requestId: action.request_id, confirmed: true, expectedVersion: action.expected_version,
          proposalId: acceptance.proposalId, acceptedTotalMinor: acceptance.acceptedTotalMinor, acceptedQuoteHash: acceptance.acceptedQuoteHash });
      }
      const confirmed = candidates.some(candidate =>
        hash(JSON.stringify(canonical({ subscriptionId: action.subscription_id, type: 'delivery', deliveryId: action.delivery_id, command: candidate }))) === action.request_hash);
      if (!confirmed) unavailable();
      return { delivery, ...(value.acceptance ? { acceptedPrices: value.acceptedPrices, chargePerformed: false } : {}) };
    }
    const subscription = subscriptionDTO(value.subscription, scope, action.subscription_id);
    if ((action.type === 'cancel' && subscription.cancelAtPeriodEnd !== true)
      || (action.type === 'pause' && subscription.paused !== true) || (action.type === 'resume' && subscription.paused !== false)) unavailable();
    return { subscription };
  }
  async function perform(req, scope, subscriptionId, type, deliveryId) {
    const input = await readBody(req);
    object(input, type === 'delivery' ? ['requestId', 'confirmed', 'expectedVersion', 'address', 'deliveryAt', 'proposalId', 'acceptedTotalMinor', 'acceptedQuoteHash'] : ['requestId', 'confirmed'],
      type === 'delivery' ? ['requestId', 'confirmed', 'expectedVersion'] : ['requestId', 'confirmed']);
    uuid(input.requestId);
    if (input.confirmed !== true) fail('portal_confirmation_required', 'Explicitly confirm this subscription action.');
    let command = { requestId: input.requestId, confirmed: true };
    if (type === 'delivery') {
      if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1 || input.expectedVersion >= 2147483647) fail('invalid_input', 'A current delivery version is required.');
      if (input.proposalId !== undefined) {
        uuid(input.proposalId);
        if (input.address !== undefined || input.deliveryAt !== undefined || !/^(0|[1-9][0-9]{0,15})$/.test(input.acceptedTotalMinor ?? '')
          || !/^[a-f0-9]{64}$/.test(input.acceptedQuoteHash ?? '')) fail('portal_delivery_consent_required', 'Accept the exact quoted total and hash without changing the proposal.', 409);
        command = { ...command, expectedVersion: input.expectedVersion, proposalId: input.proposalId,
          acceptedTotalMinor: input.acceptedTotalMinor, acceptedQuoteHash: input.acceptedQuoteHash };
      } else {
      if (input.acceptedTotalMinor !== undefined || input.acceptedQuoteHash !== undefined) fail('invalid_input', 'A proposal is required for quoted acceptance.');
      if (typeof input.deliveryAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(input.deliveryAt)
        || !Number.isFinite(Date.parse(input.deliveryAt))) fail('invalid_input', 'Delivery must be a valid UTC date and time.');
      const deliveryAt = new Date(input.deliveryAt).toISOString();
      if (deliveryAt !== (input.deliveryAt.includes('.') ? input.deliveryAt : input.deliveryAt.replace(/Z$/, '.000Z')))
        fail('invalid_input', 'Delivery must be an exact valid UTC calendar date and time.');
      command = { ...command, expectedVersion: input.expectedVersion,
        ...(input.address !== undefined ? { address: address(input.address) } : {}), deliveryAt };
      }
    }
    // Even a valid customer cannot reserve/block another customer's subscription.
    // Ownership only is checked here; changed capabilities must not block safe
    // historical replay of an already confirmed pause/cancel command.
    const owned = await callAdapter('getSubscription', { ...scope, subscriptionId });
    if (!owned) fail('not_found', 'Subscription not found.', 404);
    assertBinding(owned, scope);
    if (owned.id !== subscriptionId) fail('not_found', 'Subscription not found.', 404);
    // Reserve durable command identity BEFORE any external mutation. Replays with
    // the same key remain safe even after provider state changes (e.g. resume).
    const requestHash = hash(JSON.stringify(canonical({ subscriptionId, type, deliveryId: deliveryId ?? null, command })));
    const existing = await db.reserve({ id: randomUUID(), storeId: scope.storeId, customerId: scope.customerId,
      accountId: scope.accountId, subscriptionId, deliveryId, requestId: input.requestId, requestHash, type, expectedVersion: command.expectedVersion });
    const action = existing.action;
    if (action.account_id !== scope.accountId) unavailable();
    if (action.request_hash !== requestHash) fail('portal_idempotency_conflict', 'This request ID is already bound to a different action.', 409);
    if (!existing.created) return actionDTO(action);
    try {
      // Every preflight failure is terminal, known NOT to have sent a provider call.
      const subscription = subscriptionDTO(await callAdapter('getSubscription', { ...scope, subscriptionId }), scope, subscriptionId);
      const capability = type === 'cancel' ? 'cancelAtPeriodEnd' : type;
      if (subscription.capabilities[capability === 'delivery' ? 'delivery' : capability] !== true) {
        await db.finish(action.id, 'rejected', null);
        fail('portal_action_unsupported', type === 'pause' ? subscription.pauseReason : 'This action is not supported for this subscription.', 409);
      }
      if (type === 'delivery') {
        if (!command.proposalId && Date.parse(command.deliveryAt) <= Date.now()) fail('portal_delivery_immutable', 'Only future unbilled deliveries can be changed.', 409);
        if (typeof adapter.listDeliveries !== 'function') unavailable();
        const deliveries = await callAdapter('listDeliveries', { ...scope, subscriptionId });
        if (!Array.isArray(deliveries)) unavailable();
        const delivery = deliveries.find(value => value.id === deliveryId);
        if (!delivery) fail('not_found', 'Delivery not found.', 404);
        const dto = deliveryDTO(delivery, scope, subscriptionId, deliveryId);
        if (!dto.editable) fail('portal_delivery_immutable', 'Only future unbilled deliveries can be changed. Billed orders are immutable.', 409);
        if (dto.version !== command.expectedVersion) fail('portal_delivery_version_conflict', 'This delivery changed. Reload before updating.', 409);
        if (command.proposalId && !dto.addressEditable) fail('portal_delivery_immutable','Only an editable future address proposal can be accepted.',409);
        if (command.address !== undefined && dto.addressEditable === false
          && JSON.stringify(canonical(command.address)) !== JSON.stringify(canonical(dto.address)))
          fail('portal_delivery_pricing_required', 'Address changes require fresh tax/shipping pricing and consent to changed totals. No address or amount was changed.', 409);
      }
      // Recheck paid/admin store and customer capability after all awaited reads.
      const currentRow = await models.storeRow(scope.row.owner_id, scope.storeId);
      premium(currentRow.plan);
      await authorize(req, currentRow, true);
    } catch (error) {
      await db.finish(action.id, 'rejected', null);
      if (error instanceof AppError) throw error;
      unavailable();
    }
    // Unknown exceptions after this line are deliberately NEVER classified as
    // failures or retried. A read-only reconciliation may confirm the exact action.
    let result;
    try {
      const method = type === 'cancel' ? 'cancelAtPeriodEnd' : type === 'delivery' ? command.proposalId ? 'acceptAddressChange' : 'updateFutureDelivery' : type;
      const value = await adapter[method]({ ...scope, subscriptionId, actionId: action.id, idempotencyKey: action.id,
        ...(type === 'cancel' ? { cancelAtPeriodEnd: true } : {}),
        ...(type === 'delivery' ? command.proposalId ? { deliveryId, expectedVersion: command.expectedVersion, proposalId: command.proposalId,
          accepted: true, acceptedTotalMinor: command.acceptedTotalMinor, acceptedQuoteHash: command.acceptedQuoteHash, onlyFuture: true }
          : { deliveryId, expectedVersion: command.expectedVersion, address: command.address, deliveryAt: command.deliveryAt, onlyFuture: true } : {}) });
      result = await normalizedResult(value, scope, action);
    } catch (error) {
      const rejected = command.proposalId && error instanceof AppError && ['portal_delivery_quote_expired', 'portal_delivery_consent_required',
        'portal_delivery_version_conflict', 'portal_delivery_immutable'].includes(error.code);
      return actionDTO(await db.finish(action.id, rejected ? 'rejected' : 'unknown', null));
    }
    return actionDTO(await db.finish(action.id, 'succeeded', result));
  }
  async function handle(req, res, url, context = {}) {
    const merchant = MERCHANT.exec(url.pathname);
    const customer = PUBLIC.exec(url.pathname);
    if (!merchant && !customer) return false;
    try {
      if (url.search) fail('invalid_input', 'Customer portal routes accept no query parameters.');
      const storeId = uuid((merchant || customer)[1]);
      if (merchant && !context.row) fail('not_found', 'Store not found.', 404);
      if (merchant && !merchant[2] && req.method === 'GET') {
        if (!models?.storeRow) unavailable();
        await store(storeId, context);
        let configured = false;
        try { await ready(); configured = true; } catch { /* Optional schema never crashes existing runtime. */ }
        send(res, 200, { implemented: true, configured, nativeVerified: adapter?.nativeVerified === true && configured,
          policyVersion: CUSTOMER_PORTAL_POLICY, message: configured ? 'Customer access links and adapter-backed actions are configured.' : 'Portal schema or subscription adapter is unavailable. No live success is implied.' });
        return true;
      }
      await ready();
      const mutation = req.method !== 'GET';
      if (mutation) origin(req);
      await db.rateLimit(`portal:${req.socket?.remoteAddress || 'unknown'}:${merchant ? 'owner' : customer[2] === 'exchange' || customer[2] === 'sign-in' ? 'exchange' : 'customer'}`, merchant ? 60 : ['exchange', 'sign-in'].includes(customer[2]) ? 20 : 120);
      // Public requests cannot smuggle a merchant context to bypass their capability.
      if (merchant && !context.row) fail('not_found', 'Store not found.', 404);
      const row = await store(storeId, merchant ? context : undefined);
      if (merchant) {
        if (req.method !== 'POST' || !merchant[2]) fail('not_found', 'Portal route not found.', 404);
        const input = await readBody(req);
        object(input, merchant[2] === 'access-links' ? ['customerId', 'expiresMinutes', 'confirmed'] : ['customerId', 'confirmed'], ['customerId', 'confirmed']);
        if (input.confirmed !== true) fail('portal_confirmation_required', 'Explicitly confirm owner-issued customer access.');
        const issuedScope = await scopeFor(row, customerKey(input.customerId));
        premium((await models.storeRow(context.session.user.id, storeId)).plan);
        if (merchant[2] === 'revoke') { await db.revoke(storeId, input.customerId); send(res, 200, { revoked: true }); return true; }
        const minutes = input.expiresMinutes ?? 15;
        if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > 15) fail('invalid_input', 'Access links may expire in 1–15 minutes.');
        const token = secret(); const id = randomUUID(); const expiresAt = new Date(Date.now() + minutes * 60000).toISOString();
        await db.createLink({ id, storeId, customerId: input.customerId, accountId: issuedScope.accountId, ownerId: context.session.user.id, tokenHash: hash(token), expiresAt });
        // Fragment is not sent to the application server/referrer. Never log URL.
        send(res, 201, { url: `${env.APP_ORIGIN}/customer-portal/${storeId}#access=${id}.${token}`, expiresAt, singleUse: true }); return true;
      }
      const route = customer[2];
      if (route === 'sign-in-session') {
        if (req.method !== 'GET') fail('not_found', 'Portal route not found.', 404);
        let value;
        try {
          if (typeof customerAuth?.portalSession === 'function') value = await customerAuth.portalSession(req, { storeId });
        } catch { /* Anonymous, expired or unrelated cookies do not create portal authority. */ }
        if (value?.authenticated === true && validToken(value.csrfToken)
          && typeof value.expiresAt === 'string' && Number.isFinite(Date.parse(value.expiresAt)) && Date.parse(value.expiresAt) > Date.now()) {
          send(res, 200, { authenticated: true, csrfToken: value.csrfToken, expiresAt: iso(value.expiresAt) });
        } else send(res, 200, { authenticated: false });
        return true;
      }
      if (['exchange', 'sign-in'].includes(route)) {
        if (req.method !== 'POST') fail('not_found', 'Portal route not found.', 404);
        const input = await readBody(req);
        object(input, route === 'exchange' ? ['access', 'accepted', 'policyVersion'] : ['accepted', 'policyVersion'], route === 'exchange' ? ['access', 'accepted', 'policyVersion'] : ['accepted', 'policyVersion']);
        if (input.accepted !== true || input.policyVersion !== CUSTOMER_PORTAL_POLICY) fail('portal_consent_required', 'Explicit acceptance of the current customer portal access policy is required.');
        const token = secret(); const csrfToken = secret();
        const value = { id: randomUUID(), storeId, tokenHash: hash(token), csrfHash: hash(csrfToken), expiresAt: new Date(Date.now() + 3600000).toISOString() };
        let customerId; let accountId;
        if (route === 'exchange') {
          const match = typeof input.access === 'string' && /^([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/i.exec(input.access);
          if (!match) denied();
          uuid(match[1]); ({ customerId, accountId } = await db.consumeLink({ ...value, linkId: match[1], linkHash: hash(match[2]) }));
        } else {
          if (typeof customerAuth?.verify !== 'function' || typeof customerAuth?.verifyCsrf !== 'function') unavailable();
          let identity; let verifiedCsrf;
          try { identity = await customerAuth.verify(req, { storeId }); } catch { unavailable(); }
          if (identity?.verified !== true || identity.storeId !== storeId || !identity.expiresAt || new Date(identity.expiresAt).getTime() <= Date.now()) denied();
          try { verifiedCsrf = await customerAuth.verifyCsrf(req, identity); } catch { unavailable(); }
          if (verifiedCsrf !== true) fail('csrf_invalid', 'Verified customer sign-in CSRF validation is required.', 403);
          customerId = customerKey(identity.customerId);
          ({ accountId } = await scopeFor(row, customerId, true));
          value.expiresAt = new Date(Math.min(Date.parse(value.expiresAt), Date.parse(identity.expiresAt))).toISOString();
          await db.createSession({ ...value, customerId, accountId });
        }
        try { if ((await scopeFor(row, customerId, true)).accountId !== accountId) unavailable(); } catch (error) { await db.logout(value.id); throw error; }
        send(res, 201, { token, csrfToken, expiresAt: value.expiresAt, policyVersion: CUSTOMER_PORTAL_POLICY }); return true;
      }
      const { session, scope } = await authorize(req, row, mutation);
      if (route === 'session' && req.method === 'GET') { send(res, 200, { authenticated: true, expiresAt: iso(session.expiresAt), policyVersion: CUSTOMER_PORTAL_POLICY }); return true; }
      if (route === 'logout' && req.method === 'POST') { object(await readBody(req), []); await db.logout(session.id); send(res, 200, { revoked: true }); return true; }
      if (route === 'subscriptions' && req.method === 'GET') {
        const values = await callAdapter('listSubscriptions', scope);
        if (!Array.isArray(values) || values.length > 1000) unavailable();
        send(res, 200, { subscriptions: values.map(value => subscriptionDTO(value, scope)), nativeVerified: adapter.nativeVerified === true }); return true;
      }
      const actionMatch = /^actions\/([0-9a-f-]{36})$/i.exec(route);
      if (actionMatch && req.method === 'GET') {
        const action = await db.getAction(storeId, scope.customerId, uuid(actionMatch[1]));
        if (!action) fail('not_found', 'Action not found.', 404);
        if (action.account_id !== scope.accountId) unavailable();
        if (['submitting', 'unknown'].includes(action.state) && typeof adapter.reconcileAction === 'function') {
          let result;
          try {
            const value = await adapter.reconcileAction({ ...scope, subscriptionId: action.subscription_id, actionId: action.id, type: action.type, deliveryId: action.delivery_id });
            if (value) result = await normalizedResult(value, scope, action);
          } catch { /* Read failure does not erase durable uncertainty or submit again. */ }
          if (result) { send(res, 200, actionDTO(await db.finish(action.id, 'succeeded', result))); return true; }
        }
        send(res, 200, actionDTO(action)); return true;
      }
      const methodMatch = /^subscriptions\/([0-9a-f-]{36})\/payment-method(?:\/(consent|setup|setups\/([0-9a-f-]{36})\/complete))?$/i.exec(route);
      if (methodMatch) {
        const subscriptionId = uuid(methodMatch[1]);
        const owned = await callAdapter('getSubscription', { ...scope, subscriptionId });
        if (!owned) fail('not_found', 'Subscription not found.', 404);
        subscriptionDTO(owned, scope, subscriptionId);
        if (!methodMatch[2] && req.method === 'GET') {
          let status = { state: 'buyer_sign_in_required', consentAvailable: false, setupCreationAvailable: false, replacementImplemented: false, nativeVerified: false };
          if (typeof customerAuth?.paymentMethodStatus === 'function') {
            const value = await customerAuth.paymentMethodStatus(req, { ...scope, subscriptionId });
            const executable = typeof customerAuth.createPaymentMethodSetup === 'function' && typeof customerAuth.completePaymentMethodSetup === 'function'
              && Number.isSafeInteger(value?.version) && value.version >= 0;
            if (['buyer_sign_in_required', 'buyer_oauth_consent_required', 'buyer_oauth_authorized_setup_unavailable', 'buyer_oauth_setup_ready'].includes(value?.state))
              status = { ...status, state: value.state, consentAvailable: value.consentAvailable === true,
                setupCreationAvailable: executable && value.state === 'buyer_oauth_setup_ready' && value.setupCreationAvailable === true,
                replacementImplemented: executable && value.replacementImplemented === true,
                nativeVerified: executable && value.version > 0 && value.nativeVerified === true, ...(executable ? { version: value.version } : {}),
                ...(executable && value.setup ? { setup: value.setup } : {}), ...(executable && value.state === 'buyer_oauth_setup_ready' && value.setupCreationAvailable === true ? { paymentAccountId: value.paymentAccountId, returnUrl: value.returnUrl } : {}) };
          }
          send(res, 200, status); return true;
        }
        if (methodMatch[2] === 'consent' && req.method === 'POST') {
          const input = await readBody(req); object(input, ['accepted', 'allowOffSession', 'policyVersion'], ['accepted', 'allowOffSession', 'policyVersion']);
          if (input.accepted !== true || input.allowOffSession !== true || input.policyVersion !== CUSTOMER_PORTAL_POLICY)
            fail('portal_consent_required', 'Explicit permission for a new saved method for this subscription’s future charges is required.');
          if (typeof customerAuth?.beginPaymentMethodConsent !== 'function') unavailable();
          const value = await customerAuth.beginPaymentMethodConsent(req, res, { ...scope, subscriptionId, ...input });
          send(res, 200, { authorizeUrl: value.authorizeUrl, setupCreationAvailable: false, replacementImplemented: false, nativeVerified: false }); return true;
        }
        if (methodMatch[2] === 'setup' && req.method === 'POST') {
          const input = await readBody(req);
          object(input, ['requestId','confirmationToken','expectedVersion','accepted','allowOffSession','policyVersion'],
            ['requestId','confirmationToken','expectedVersion','accepted','allowOffSession','policyVersion']);
          if (typeof customerAuth?.createPaymentMethodSetup !== 'function') unavailable();
          const result = await customerAuth.createPaymentMethodSetup(req, { ...scope, subscriptionId, ...input });
          send(res, ['reserved','submitting','unknown','processing','requires_action'].includes(result.state) ? 202 : 200, result); return true;
        }
        if (methodMatch[3] && req.method === 'POST') {
          object(await readBody(req), []);
          if (typeof customerAuth?.completePaymentMethodSetup !== 'function') unavailable();
          const result = await customerAuth.completePaymentMethodSetup(req, { ...scope, subscriptionId, setupId: uuid(methodMatch[3]) });
          send(res, ['reserved','submitting','unknown','processing','requires_action'].includes(result.state) ? 202 : 200, result); return true;
        }
        fail('not_found', 'Portal route not found.', 404);
      }
      const subMatch = /^subscriptions\/([0-9a-f-]{36})\/(cancel|pause|resume|deliveries)(?:\/([0-9a-f-]{36})(\/quote)?)?$/i.exec(route);
      if (subMatch) {
        const subscriptionId = uuid(subMatch[1]);
        if (subMatch[2] === 'deliveries' && subMatch[3] && subMatch[4] && req.method === 'POST') {
          const input = await readBody(req);
          object(input, ['requestId','expectedVersion','address','deliveryAt'], ['requestId','expectedVersion','address','deliveryAt']);
          uuid(input.requestId);
          const owned = subscriptionDTO(await callAdapter('getSubscription', { ...scope, subscriptionId }), scope, subscriptionId);
          if (!owned.capabilities.delivery || typeof adapter.quoteAddressChange !== 'function') fail('portal_action_unsupported', 'Address quotation is unavailable for this subscription.', 409);
          const value = await callAdapter('quoteAddressChange', { ...scope, subscriptionId, deliveryId: uuid(subMatch[3]),
            requestId: input.requestId, expectedVersion: input.expectedVersion, address: customerDeliveryAddress(input.address), deliveryAt: input.deliveryAt });
          assertBinding(value, scope);
          if (value.deliveryId !== subMatch[3] || value.expectedVersion !== input.expectedVersion || value.chargePerformed !== false
            || value.nativeVerified !== false || !/^[a-f0-9]{64}$/.test(value.quoteHash ?? '')) unavailable();
          uuid(value.proposalId);
          send(res, 200, { proposalId:value.proposalId,deliveryId:value.deliveryId,expectedVersion:value.expectedVersion,
            quoteHash:value.quoteHash,prices:value.prices,expiresAt:iso(value.expiresAt),deliveryAt:iso(value.deliveryAt),
            addressSummary:{country:text(value.addressSummary?.country,'Country',2),masked:'Proposed shipping address'},
            chargePerformed:false,nativeVerified:false }); return true;
        }
        if (subMatch[2] === 'deliveries' && !subMatch[3] && req.method === 'GET') {
          subscriptionDTO(await callAdapter('getSubscription', { ...scope, subscriptionId }), scope, subscriptionId);
          if (typeof adapter.listDeliveries !== 'function') unavailable();
          const deliveries = await callAdapter('listDeliveries', { ...scope, subscriptionId });
          if (!Array.isArray(deliveries) || deliveries.length > 1000) unavailable();
          send(res, 200, { deliveries: deliveries.map(value => deliveryDTO(value, scope, subscriptionId)) }); return true;
        }
        if (subMatch[2] === 'deliveries' && !subMatch[3] && req.method === 'POST') {
          const input=await readBody(req);object(input,['requestId','confirmed','deliveryAt'],['requestId','confirmed','deliveryAt']);uuid(input.requestId);
          if(input.confirmed!==true)fail('portal_confirmation_required','Explicitly confirm the next requested dispatch date.');
          const owned=subscriptionDTO(await callAdapter('getSubscription',{...scope,subscriptionId}),scope,subscriptionId);
          if(!owned.capabilities.delivery||typeof adapter.scheduleFutureDelivery!=='function')fail('portal_action_unsupported','Future delivery scheduling is unavailable.',409);
          const value=await callAdapter('scheduleFutureDelivery',{...scope,subscriptionId,...input});assertBinding(value,scope);
          if(value.seeded!==true||value.subscriptionId!==subscriptionId||value.nativeVerified!==false)unavailable();uuid(value.deliveryId);
          const deliveries=await callAdapter('listDeliveries',{...scope,subscriptionId});if(!Array.isArray(deliveries))unavailable();
          const delivery=deliveries.find(item=>item.id===value.deliveryId);if(!delivery)unavailable();
          send(res,200,{delivery:deliveryDTO(delivery,scope,subscriptionId,value.deliveryId),chargePerformed:false,nativeVerified:false});return true;
        }
        if ((req.method === 'POST' && subMatch[2] !== 'deliveries' && !subMatch[3]) || (req.method === 'PATCH' && subMatch[2] === 'deliveries' && subMatch[3] && !subMatch[4])) {
          const result = await perform(req, scope, subscriptionId, subMatch[2] === 'deliveries' ? 'delivery' : subMatch[2], subMatch[3] ? uuid(subMatch[3]) : undefined);
          send(res, ['submitting', 'unknown'].includes(result.state) ? 202 : 200, result); return true;
        }
      }
      fail('not_found', 'Portal route not found.', 404);
    } catch (error) {
      // Own errors are static and safe. Never leak arbitrary adapter AppErrors.
      if (error instanceof AppError && /^(portal_|csrf_invalid|invalid_input|not_found|premium_required|unsupported_media_type|body_too_large|invalid_json|unknown_field|customer_subscription_busy$)/.test(error.code)) {
        const safeCodes = new Set(['portal_unauthorized', 'csrf_invalid', 'premium_required', 'invalid_input', 'not_found', 'portal_consent_required', 'portal_confirmation_required', 'portal_action_unsupported', 'portal_delivery_immutable', 'portal_delivery_version_conflict', 'portal_delivery_pricing_required', 'portal_delivery_address_invalid', 'portal_delivery_shipping_unsupported', 'portal_delivery_tax_unverified', 'portal_delivery_quote_expired', 'portal_delivery_consent_required', 'portal_idempotency_conflict', 'portal_action_unresolved', 'portal_rate_limited', 'customer_subscription_busy']);
        send(res, error.status, { error: error.code, message: safeCodes.has(error.code) ? error.message : 'The customer portal request could not be completed.' });
      } else send(res, 503, { error: 'portal_unavailable', message: 'Customer portal is unavailable. No provider success is implied.' });
      return true;
    }
  }
  async function status(row) {
    premium(row.plan);
    let configured = false;
    try { await ready(); configured = true; } catch { /* Optional schema capability. */ }
    return { implemented: true, configured, nativeVerified: configured && adapter?.nativeVerified === true, policyVersion: CUSTOMER_PORTAL_POLICY };
  }
  return { handle, status, matchesPublic: isCustomerPortalPublicPath, publicPath: isCustomerPortalPublicPath };
}
