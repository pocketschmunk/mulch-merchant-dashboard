import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { Vault } from '@mulch/merchant-fees/src/vault.js';
import { decimalMinor } from '@mulch/merchant-fees/src/policy.js';
import { object, uuid, integer, text, fail, readBody, send, AppError } from './security.js';
import { createShopperAuthority } from './shopper-authority.js';
import { verifyCapturedCheckout, openOrderSnapshot } from './shopper-order-contract.js';
import { shopperSummary, shopperResult } from './shopper-routes.js';
import { createCustomerUpsellsProvider, customerOfferDiscount } from './customer-upsells-provider.js';
import { createCustomerPaymentReadiness } from './customer-payment-readiness.js';

// Contract sources (read-only research):
// https://docs.whop.com/api-reference/payments/create-payment
// https://docs.whop.com/api-reference/confirmation-tokens/confirmation-token
// https://shopify.dev/docs/api/admin-graphql/latest/objects/ProductVariant
// A confirmation token is single-use; an original payment is NOT permission to reuse a card.
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const PUBLIC = new RegExp(`^/api/customer-upsells/(?:checkouts/${UUID}/(?:customer-session|offers(?:/${UUID}/prepare)?)|subscriptions/${UUID}/cancellation-intents|cancellation-intents/${UUID}/(?:customer-session|offers(?:/${UUID}/prepare)?)|acceptances/${UUID}(?:/(?:accept|customer-session))?)$`, 'i');
const PRIVATE = new RegExp(`^/api/stores/(${UUID})/customer-upsells(?:/offers/(${UUID})/(publish|unpublish))?$`, 'i');
export const isCustomerUpsellsPublicPath = pathname => typeof pathname === 'string' && PUBLIC.test(pathname);
export const CUSTOMER_UPSELLS_CONSENT_VERSION = 'mulch-extra-purchase-v1';
export const CUSTOMER_UPSELLS_CATALOG_QUERY = `query MulchCustomerUpsellStock($id: ID!) {
  shop { id myshopifyDomain currencyCode }
  node(id: $id) { __typename ... on ProductVariant {
    id price availableForSale sellableOnlineQuantity inventoryPolicy taxable requiresComponents
    inventoryItem { tracked requiresShipping }
    product { id title status publishedAt requiresSellingPlan sellingPlanGroups(first: 1) { nodes { id } } }
  } }
}`;
const sha = value => createHash('sha256').update(value).digest('hex');
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const fingerprint = value => sha(JSON.stringify(canonical(value)));
const iso = value => value instanceof Date ? value.toISOString() : value;
const time = value => typeof value === 'number' ? value : Date.parse(iso(value));
const sameHash = (a, b) => typeof a === 'string' && typeof b === 'string' && /^[a-f0-9]{64}$/.test(a)
  && /^[a-f0-9]{64}$/.test(b) && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
const unavailable = () => fail('customer_upsells_unavailable', 'Customer offers require the optional schema and configured checkout/provider adapters. No payment or discount was applied.', 503);
const changed = () => fail('customer_offer_changed', 'This offer, original purchase or permanent store binding changed. Do not start another payment.', 409);
const hidden = () => fail('not_found', 'Customer offer access is unavailable or expired.', 404);
const minor = value => {
  const s = String(value);
  if (!/^(0|[1-9][0-9]{0,15})$/.test(s) || BigInt(s) > BigInt(Number.MAX_SAFE_INTEGER)) changed();
  return s;
};
const binding = context => ({ store_id: context.row.id, owner_id: context.row.owner_id, shop_domain: context.binding.shopDomain,
  shop_id: context.binding.shopId, account_id: context.binding.accountId });
function sameBinding(a, b) {
  if (['store_id', 'owner_id', 'shop_domain', 'shop_id', 'account_id'].some(key => a?.[key] !== b?.[key])) changed();
}

/** PostgreSQL default; no constructor I/O. A repository injection must provide the same
 * durable uniqueness, nonblocking lock and autocommitted one-way submission markers.
 * withLock spans external I/O but MUST NOT wrap the work in a transaction: the marker
 * has to survive a timeout/crash. It never changes the fee ledger or completion queue.
 */
export function createCustomerUpsellsRepository(pool) {
  const first = async (sql, args = [], client = pool) => (await client.query(sql, args)).rows[0] ?? null;
  return Object.freeze({
    async ready() {
      try {
        const row = await first(`SELECT to_regclass('mulch_customer_upsell_publications') AS publications,
          to_regclass('mulch_customer_upsell_acceptances') AS acceptances, to_regclass('mulch_customer_upsell_rate_limits') AS limits,
          to_regclass('mulch_schema_migrations') AS migrations`);
        return !!row?.publications && !!row?.acceptances && !!row?.limits && !!row?.migrations
          && !!await first('SELECT version FROM mulch_schema_migrations WHERE version=11');
      } catch { return false; }
    },
    async extensionsReady() {
      try { return !!await first('SELECT version FROM mulch_schema_migrations WHERE version=22'); } catch { return false; }
    },
    async rateLimit(bucket, limit, seconds) {
      const window = Math.floor(Date.now() / (seconds * 1000));
      const row = await first(`INSERT INTO mulch_customer_upsell_rate_limits(key_hash,window_start,hits,expires_at)
        VALUES($1,$2,1,$3) ON CONFLICT(key_hash,window_start) DO UPDATE
        SET hits=mulch_customer_upsell_rate_limits.hits+1 RETURNING hits`,
      [sha(bucket), window, new Date((window + 2) * seconds * 1000).toISOString()]);
      if (!row || row.hits > limit) fail('rate_limited', 'Too many customer offer requests. Check the same acceptance later.', 429);
    },
    async withLock(key, work) {
      const client = await pool.connect(); let locked = false, broken = false;
      try {
        locked = (await first('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked', [`mulch-customer-upsells:${key}`], client))?.locked === true;
        if (!locked) fail('customer_offer_busy', 'This acceptance is already being processed. Check the same acceptance status.', 409);
        return await work(client);
      } catch (error) { if (!(error instanceof AppError)) broken = true; throw error; }
      finally {
        if (locked) try { await client.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [`mulch-customer-upsells:${key}`]); } catch { broken = true; }
        client.release(broken);
      }
    },
    resource: (storeId, id, client) => first('SELECT * FROM mulch_app_resources WHERE store_id=$1 AND id=$2', [storeId, id], client),
    async publications(storeId, offerId, client = pool) {
      return (await client.query(`SELECT p.* FROM mulch_customer_upsell_publications p JOIN mulch_app_resources r
        ON r.store_id=p.store_id AND r.id=p.offer_id AND r.version=p.offer_version
        WHERE p.store_id=$1 AND p.enabled=true AND ($2::uuid IS NULL OR p.offer_id=$2)
        ORDER BY p.created_at,p.id LIMIT 100`, [storeId, offerId ?? null])).rows;
    },
    async publish(row, client) {
      const keys = Object.keys(row);
      await client.query(`INSERT INTO mulch_customer_upsell_publications(${keys.join(',')}) VALUES(${keys.map((_, i) => `$${i + 1}`).join(',')})
        ON CONFLICT(store_id,offer_id,offer_version) DO NOTHING`, keys.map(k => k === 'terms' ? JSON.stringify(row[k]) : row[k]));
      return first('SELECT * FROM mulch_customer_upsell_publications WHERE store_id=$1 AND offer_id=$2 AND offer_version=$3', [row.store_id, row.offer_id, row.offer_version], client);
    },
    async unpublish(storeId, offerId, version, client) {
      return first(`UPDATE mulch_customer_upsell_publications SET enabled=false WHERE store_id=$1 AND offer_id=$2 AND offer_version=$3 RETURNING id`, [storeId, offerId, version], client);
    },
    originalAttempt: row => first('SELECT * FROM mulch_fee_attempts WHERE store_id=$1 AND command_key=$2', [row.store_id, `mulch-checkout-${row.id}`]),
    originalCheckout: id => first('SELECT * FROM mulch_shopper_checkouts WHERE id=$1', [id]),
    feeStore: storeId => first('SELECT * FROM mulch_fee_stores WHERE id=$1', [storeId]),
    get: (id, client) => first('SELECT * FROM mulch_customer_upsell_acceptances WHERE id=$1', [id], client),
    find: (kind, sourceId, offerId, client) => first('SELECT * FROM mulch_customer_upsell_acceptances WHERE kind=$1 AND source_id=$2 AND offer_id=$3', [kind, sourceId, offerId], client),
    async insert(row, client) {
      const keys = Object.keys(row);
      await client.query(`INSERT INTO mulch_customer_upsell_acceptances(${keys.join(',')}) VALUES(${keys.map((_, i) => `$${i + 1}`).join(',')})`, keys.map(k => k === 'result' ? JSON.stringify(row[k]) : row[k]));
      return row;
    },
    async prepared(id, childId, ciphertext, client) {
      return first(`UPDATE mulch_customer_upsell_acceptances SET state='prepared',child_checkout_id=$2,prepared_ciphertext=$3,
        updated_at=clock_timestamp() WHERE id=$1 AND state='preparing' AND submission_started_at IS NULL RETURNING *`, [id, childId, ciphertext], client);
    },
    async start(id, consentHash, tokenHash, client) {
      return first(`UPDATE mulch_customer_upsell_acceptances SET state='submitting',consent_hash=$2,confirmation_token_hash=$3,
        accepted_at=clock_timestamp(),submission_started_at=clock_timestamp(),updated_at=clock_timestamp()
        WHERE id=$1 AND state='prepared' AND submission_started_at IS NULL RETURNING *`, [id, consentHash, tokenHash], client);
    },
    async result(id, state, result, client) {
      return first(`UPDATE mulch_customer_upsell_acceptances SET state=$2,result=$3::jsonb,updated_at=clock_timestamp()
        WHERE id=$1 AND state NOT IN ('succeeded','review','failed') RETURNING *`, [id, state, JSON.stringify(result)], client)
        ?? await this.get(id, client);
    }
  });
}

/** Required checkout is the EXISTING createShopperCheckout instance: configured,
 * schemaReady(), rateLimit(), authorize(), create(), get(), pay(). No direct charge,
 * saved-card, refund, fee calculation, orderCreate or native fallback exists here.
 *
 * Optional retentionProvider (no default native transport): configured:boolean;
 * authorizeIntent(id,bearer) -> {id,storeId,ownerId,shopId,shopDomain,accountId,
 * subscriptionId,customerId,status:'cancellation_requested',expiresAt};
 * capabilities(proof) -> {explicitRetentionDiscount:true,singleApplication:true};
 * quoteRetention(proof,{discountPercent}) -> {id,terms:string,expiresAt};
 * acceptRetention(proof,{quoteId,discountPercent,accepted:true,idempotencyKey});
 * readRetention(proof,{idempotencyKey}) -> {status:'pending'|'unknown'|'failed'|
 * 'review'|'succeeded',intentId,subscriptionId,storeId,accountId,discountPercent,
 * operationId?}. Only that identity-matched READ can prove a discount applied.
 * authorizeIntent must verify a genuine expiring customer capability bound to the
 * subscription cancellation intent; merchant sessions cannot substitute for it.
 */
export function createCustomerUpsells({ pool, env = {}, models, shopify, merchantOnboarding, entitlements,
  shopperCheckout, shopperOrders, shopperAuthority, retentionProvider: suppliedRetention, upsellsRepository, provider,
  customers, subscriptionProvider, upsellsProvider, review, retentionRuntime } = {}) {
  const settings = Object.freeze({ ...env });
  const repo = upsellsRepository ?? createCustomerUpsellsRepository(pool);
  const authority = shopperAuthority ?? (pool?.query && models?.storeRow && entitlements?.access
    ? createShopperAuthority({ pool, models, shopify, merchantOnboarding, entitlements, env: settings }) : null);
  const key = settings.PAYLOAD_ENCRYPTION_KEY;
  const paymentReadiness = createCustomerPaymentReadiness({ env: settings, models });
  const configured = settings.MULCH_CUSTOMER_UPSELLS_ENABLED === 'yes' && /^[a-fA-F0-9]{64}$/.test(key || '')
    && !/^0{64}$/.test(key) && !!authority?.withStore && !!models?.storeRow
    && (!paymentReadiness.scoped || (paymentReadiness.configured && settings.WHOP_ENVIRONMENT === 'production'
      && settings.MULCH_SHOPPER_CHECKOUT_ENABLED === 'yes' && settings.MULCH_TRANSACTION_FEES_ENABLED === 'yes'
      && settings.MULCH_SHOPIFY_PAID_ORDER_WRITES_ENABLED === 'true'));
  const extensions = upsellsProvider ?? createCustomerUpsellsProvider({ pool, env: settings, models, customers, shopperCheckout, provider, subscriptionProvider, authority, review, retentionRuntime });
  const retentionProvider = suppliedRetention ?? extensions.retentionProvider;
  const savedConfigured = () => configured && extensions?.savedMethodConfigured === true
    && ['authorizeSavedMethod', 'paySavedMethod'].every(name => typeof extensions[name] === 'function');
  const discountConfigured = () => checkoutConfigured() && typeof shopperCheckout.createWithOffer === 'function';
  const checkoutConfigured = () => configured && shopperCheckout?.configured === true
    && (!paymentReadiness.scoped || typeof shopperCheckout.createWithOffer === 'function')
    && ['create', 'authorize', 'pay', 'get', 'rateLimit', 'schemaReady'].every(name => typeof shopperCheckout[name] === 'function');
  const retentionConfigured = () => configured && retentionProvider?.configured === true
    && ['authorizeIntent', 'capabilities', 'quoteRetention', 'acceptRetention', 'readRetention'].every(name => typeof retentionProvider[name] === 'function');
  let vault;
  const token = id => createHmac('sha256', Buffer.from(key, 'hex')).update(`mulch-customer-upsells-v1:${id}`).digest('base64url');
  const seal = (value, id) => { vault ??= new Vault(key); return vault.seal(value, `mulch-customer-upsells:${id}`); };
  const open = row => { vault ??= new Vault(key); return vault.open(row.prepared_ciphertext, `mulch-customer-upsells:${row.id}`); };
  async function ready(kind) {
    if (!configured || (paymentReadiness.scoped && !(await paymentReadiness.ready())) || !(await repo.ready()) || (kind === 'post_purchase' && (!checkoutConfigured() || !(await shopperCheckout.schemaReady())))
      || (kind === 'retention' && !retentionConfigured())) unavailable();
  }
  function origin(req) {
    let parsed;
    try { parsed = new URL(settings.APP_ORIGIN); } catch { unavailable(); }
    if (!['https:', 'http:'].includes(parsed.protocol) || parsed.origin !== settings.APP_ORIGIN || parsed.username || parsed.password
      || parsed.pathname !== '/' || parsed.search || parsed.hash) unavailable();
    if (req.headers.origin !== parsed.origin) fail('csrf_invalid', 'The request origin does not match this application.', 403);
  }
  async function status(row) {
    const schemaReady = configured && (!paymentReadiness.scoped || await paymentReadiness.ready()) && await repo.ready();
    const checkoutReady = schemaReady && checkoutConfigured() && await shopperCheckout.schemaReady();
    await models?.storeRow?.(row.owner_id, row.id);
    return { implemented: true, schemaReady: !!schemaReady, externallyVerified: false,
      postPurchase: { available: false, configured: !!checkoutReady, requiresBuyerConfirmationToken: true, trueOneClick: false,
        savedCardConfigured: !!(checkoutReady && savedConfigured() && await repo.extensionsReady?.()),
        discountsConfigured: !!(checkoutReady && discountConfigured() && await repo.extensionsReady?.()),
        savedCardRequiresPreviouslyGrantedAuthorization: true, savedCardRequiresGenuineBuyerSignInAndCsrf: true },
      retention: { available: false, configured: !!(schemaReady && row.plan === 'premium' && retentionConfigured()), requiresCancellationIntent: true,
        localControlled: retentionProvider?.localControlled === true, nativeMembershipsSupported: false,
        discountsConfigured: extensions?.retention?.configured === true },
      message: 'Each offer requires current exact-store catalog, payment/customer capability and explicit acceptance. Configuration is not native verification.' };
  }
  async function resource(row, offerId, expectedVersion, client) {
    const item = await repo.resource(row.id, offerId, client);
    if (!item || item.store_id !== row.id || !Number.isSafeInteger(item.version)
      || (expectedVersion !== undefined && item.version !== expectedVersion)) hidden();
    if (item.kind === 'offer' && item.config?.type === 'upsell') {
      integer(item.config.discountPercent, 'Discount', 0, 90);
      if (item.config.discountPercent !== 0 && (!discountConfigured() || !(await repo.extensionsReady?.())))
        fail('customer_offer_discount_unsupported', 'Discounted offers require the installed extension and shared exact discount/payment/tax/Shopify order contract. Zero-discount additional purchases remain separate; no discount will be silently ignored.', 409);
      if (!/^gid:\/\/shopify\/Product\/[1-9][0-9]{0,19}$/.test(item.config.productId || '')) changed();
      return { item, kind: 'post_purchase' };
    }
    if (item.kind === 'cancel-flow') {
      if (row.plan !== 'premium') fail('premium_required', 'Customer subscription retention requires Premium.', 403);
      integer(item.config?.retentionDiscountPercent, 'Retention discount', 1, 90);
      return { item, kind: 'retention' };
    }
    hidden();
  }
  async function catalog(context, terms) {
    const b = binding(context);
    if (context.row.consent !== true || context.binding.storeId !== b.store_id || context.binding.ownerId !== b.owner_id
      || context.native?.shop !== b.shop_domain || context.native?.shopId !== b.shop_id || typeof context.native.read !== 'function') changed();
    const data = await context.native.read(CUSTOMER_UPSELLS_CATALOG_QUERY, { id: terms.variantId });
    const node = data?.node;
    if (data?.errors || data?.shop?.id !== b.shop_id || data.shop.myshopifyDomain !== b.shop_domain || data.shop.currencyCode !== 'USD'
      || node?.__typename !== 'ProductVariant' || node.id !== terms.variantId || node.product?.id !== terms.productId
      || node.product.status !== 'ACTIVE' || !Number.isFinite(time(node.product.publishedAt)) || time(node.product.publishedAt) > Date.now()
      || node.product.requiresSellingPlan !== false || node.product.sellingPlanGroups?.nodes?.length !== 0
      || node.taxable !== true || node.requiresComponents !== false || node.inventoryItem?.requiresShipping !== true
      || node.inventoryItem.tracked !== true || node.inventoryPolicy !== 'DENY' || node.availableForSale !== true
      || !Number.isSafeInteger(node.sellableOnlineQuantity) || node.sellableOnlineQuantity < terms.quantity) {
      fail('customer_offer_stock_unavailable', 'This offer requires an ACTIVE published physical product with verified online stock and deny-oversell policy.', 409);
    }
    const price = minor(decimalMinor(node.price).toString());
    if (price === '0' || (terms.unitPriceMinor !== undefined && price !== terms.unitPriceMinor)) changed();
    await context.assertCurrent();
    return { ...terms, unitPriceMinor: price };
  }
  async function publish(session, row, offerId, input) {
    object(input, ['version', 'variantId', 'quantity'], ['version']);
    integer(input.version, 'Version', 1, 2147483646);
    if (session?.user?.id !== row.owner_id) hidden();
    const found = await resource(row, offerId, input.version); await ready(found.kind);
    if (found.kind === 'post_purchase') {
      if (!/^gid:\/\/shopify\/ProductVariant\/[1-9][0-9]{0,19}$/.test(input.variantId || '')) fail('invalid_input', 'Select a Shopify variant from the owned offer product.');
      integer(input.quantity, 'Quantity', 1, 20);
    } else if ('variantId' in input || 'quantity' in input) fail('invalid_input', 'Retention offers do not accept product fields.');
    return repo.withLock(`publish:${row.id}:${offerId}`, async client => authority.withStore(row.id, async context => {
      sameBinding({ ...binding(context), owner_id: row.owner_id }, binding(context));
      if (context.row.owner_id !== session.user.id) hidden();
      const current = await resource(context.row, offerId, input.version, client);
      const terms = current.kind === 'post_purchase' ? await catalog(context, {
        productId: current.item.config.productId, variantId: input.variantId, quantity: input.quantity,
        discountPercent: current.item.config.discountPercent, title: text(current.item.title, 'Title', 100), description: text(current.item.config.description, 'Description', 2000, true)
      }) : { title: text(current.item.title, 'Title', 100), discountPercent: current.item.config.retentionDiscountPercent };
      await models.storeRow(session.user.id, row.id);
      const record = { id: randomUUID(), ...binding(context), kind: current.kind, offer_id: offerId, offer_version: input.version,
        config_hash: fingerprint(current.item.config), terms, enabled: true };
      const saved = await repo.publish(record, client);
      if (!saved?.enabled || saved.config_hash !== record.config_hash || fingerprint(saved.terms) !== fingerprint(terms)) changed();
      sameBinding(saved, record); await context.assertCurrent();
      return { publication: { id: saved.id, offerId, version: saved.offer_version, kind: saved.kind, state: 'published', terms: saved.terms }, externallyVerified: false };
    }));
  }
  async function publication(context, offerId, kind) {
    const rows = await repo.publications(context.row.id, offerId);
    if (rows.length !== 1 || rows[0].kind !== kind || rows[0].enabled !== true) hidden();
    const p = rows[0]; sameBinding(p, binding(context));
    const current = await resource(context.row, offerId, p.offer_version);
    if (current.kind !== kind || fingerprint(current.item.config) !== p.config_hash) changed();
    if (kind === 'post_purchase') await catalog(context, p.terms);
    return p;
  }
  async function original(id, bearer) {
    await ready('post_purchase');
    const row = await shopperCheckout.authorize(id, bearer);
    if (row.id !== id || !Number.isFinite(time(row.capability_expires_at)) || time(row.capability_expires_at) <= Date.now()) hidden();
    const result = await shopperCheckout.get(id, bearer);
    const attempt = await repo.originalAttempt(row), store = await repo.feeStore(row.store_id);
    let proof, snapshot;
    try { proof = verifyCapturedCheckout(row, attempt, store); snapshot = openOrderSnapshot(row, key); } catch { changed(); }
    if (result.id !== id || result.status !== 'succeeded' || attempt.status !== 'succeeded'
      || minor(attempt.actual_fee_minor) !== minor(attempt.fee_minor)) changed();
    await paymentReadiness.assertReserved(row, attempt, snapshot);
    // No new offers on a stale completed purchase, even if the longer status token survives.
    if (Date.now() - time(attempt.counted_at) > 24 * 60 * 60000) hidden();
    return { row, proof, snapshot, deadline: Math.min(time(row.capability_expires_at), time(attempt.counted_at) + 24 * 60 * 60000) };
  }
  async function intent(id, bearer, req) {
    await ready('retention');
    if (typeof bearer !== 'string' || !/^[A-Za-z0-9_-]{32,512}$/.test(bearer)) hidden();
    let proof;
    try { proof = await retentionProvider.authorizeIntent(id, bearer, req); } catch { hidden(); }
    if (proof?.id !== id || proof.status !== 'cancellation_requested' || !Number.isFinite(time(proof.expiresAt))
      || time(proof.expiresAt) <= Date.now() || !proof.customerId || !proof.subscriptionId) hidden();
    uuid(proof.storeId); uuid(proof.ownerId);
    const capabilities = await retentionProvider.capabilities(proof);
    if (capabilities?.explicitRetentionDiscount !== true || capabilities.singleApplication !== true) {
      fail('customer_retention_unsupported', 'This provider cannot verify an explicit, single-application retention discount for this cancellation intent.', 409);
    }
    return proof;
  }
  const intentBinding = proof => ({ store_id: proof.storeId, owner_id: proof.ownerId, shop_domain: proof.shopDomain, shop_id: proof.shopId, account_id: proof.accountId });
  async function source(kind, id, bearer, work, req) {
    const originalPurchase = kind === 'post_purchase' ? await original(id, bearer) : null;
    const cancellation = kind === 'retention' ? await intent(id, bearer, req) : null;
    const storeId = originalPurchase?.row.store_id ?? cancellation.storeId;
    return authority.withStore(storeId, async context => {
      if (kind === 'retention' && context.row.plan !== 'premium') fail('premium_required', 'Customer subscription retention requires Premium.', 403);
      sameBinding(binding(context), originalPurchase ? { ...originalPurchase.row, shop_domain: originalPurchase.proof.shopDomain } : intentBinding(cancellation));
      return work(context, originalPurchase, cancellation);
    });
  }
  async function offers(kind, id, bearer, req) {
    return source(kind, id, bearer, async context => {
      const rows = await repo.publications(context.row.id); const items = [];
      for (const p of rows.filter(p => p.kind === kind)) {
        // Invalidated/unavailable publications are not replaced by fake operational data.
        try {
          await publication(context, p.offer_id, kind);
          items.push({ offerId: p.offer_id, title: p.terms.title, description: p.terms.description ?? '', terms: p.terms,
            requiresExplicitAcceptance: true, requiresBuyerConfirmationToken: kind === 'post_purchase', trueOneClick: false,
            savedCardMayBeRequested: kind === 'post_purchase' && savedConfigured() && !!await repo.extensionsReady?.() });
        } catch (error) { if (!(error instanceof AppError) || ![404, 409].includes(error.status)) throw error; }
      }
      await context.assertCurrent(); return { items, externallyVerified: false };
    }, req);
  }
  async function prepare(kind, sourceId, offerId, bearer, input, req) {
    object(input, kind === 'post_purchase' ? ['paymentMode'] : []);
    const paymentMode = kind === 'post_purchase' ? input.paymentMode ?? 'confirmation_token' : 'none';
    if (!['confirmation_token', 'saved_card', 'none'].includes(paymentMode) || kind === 'post_purchase' && paymentMode === 'none')
      fail('invalid_input', 'Select a supported explicit purchase payment mode.');
    if (paymentMode === 'saved_card' && (!savedConfigured() || !(await repo.extensionsReady?.())))
      fail('customer_saved_method_unavailable', 'Saved-card purchases require installed extensions, genuine prior buyer authorization and shared saved-method charging. No new-token fallback is performed.', 503);
    // The core checkout acquires its own Shopify ownership lock. Finish our
    // read-only validation scope before calling it; do not nest the same lock.
    const validated = await source(kind, sourceId, bearer, async (context, purchase, cancellation) => {
      const p = await publication(context, offerId, kind);
      await context.assertCurrent();
      return { p, purchase, cancellation, bound: binding(context) };
    }, req);
    const { p, purchase, cancellation, bound } = validated;
    const savedMethod = paymentMode === 'saved_card' ? await extensions.authorizeSavedMethod(req, purchase) : null;
    return repo.withLock(`source:${kind}:${sourceId}:${offerId}`, async client => {
        let record = await repo.find(kind, sourceId, offerId, client);
        if (!record) {
          record = { id: randomUUID(), ...bound, kind, source_id: sourceId, offer_id: offerId, publication_id: p.id,
            offer_version: p.offer_version, capability_hash: '', capability_expires_at: new Date(Math.min(Date.now() + 15 * 60000,
              purchase?.deadline ?? time(cancellation.expiresAt), savedMethod ? time(savedMethod.expiresAt) : Infinity)).toISOString(), state: 'preparing', result: {} };
          if (await repo.extensionsReady?.()) record.payment_mode = paymentMode;
          record.capability_hash = sha(token(record.id)); await repo.insert(record, client);
        }
        sameBinding(record, bound);
        if (kind === 'post_purchase' && (record.payment_mode ?? 'confirmation_token') !== paymentMode) changed();
        if (record.publication_id !== p.id || time(record.capability_expires_at) <= Date.now()) hidden();
        if (record.state === 'preparing') {
          let prepared, childId = null;
          if (kind === 'post_purchase') {
            const clean = { requestId: record.id,
              items: [{ variantId: p.terms.variantId, quantity: p.terms.quantity }], billing: purchase.snapshot.input.billing,
              shippingAddress: purchase.snapshot.input.shippingAddress };
            // Scoped zero-discount purchases still need the server-owned offer
            // identity, so the core seals operation upsell, never one_time.
            const created = p.terms.discountPercent === 0 && !paymentReadiness.scoped ? await shopperCheckout.create(bound.store_id, clean)
              : await shopperCheckout.createWithOffer(bound.store_id, clean, { offerId: p.offer_id, offerVersion: p.offer_version });
            const child = await shopperCheckout.authorize(created.id, created.token);
            sameBinding({ ...child, shop_domain: bound.shop_domain }, record);
            const pricing = customerOfferDiscount(p.terms.unitPriceMinor, p.terms.quantity, p.terms.discountPercent);
            if (child.product_id !== purchase.row.product_id || child.parent_account_id !== purchase.row.parent_account_id
              || created.id !== child.id || created.id === sourceId || child.request_id !== record.id
              || minor(created.summary?.goodsMinor) !== pricing.goodsMinor
              || p.terms.discountPercent > 0 && minor(created.summary?.discountMinor) !== pricing.discountMinor) changed();
            prepared = { childToken: created.token, checkoutUrl: created.checkoutUrl, billing: purchase.snapshot.input.billing,
              summary: created.summary, expiresAt: created.expiresAt, terms: p.terms, paymentMode,
              ...(savedMethod ? { savedMethod } : {}) };
            childId = created.id;
          } else {
            const quote = await retentionProvider.quoteRetention(cancellation, { discountPercent: p.terms.discountPercent,
              ...(retentionProvider.localControlled === true ? { offerId: p.offer_id, offerVersion: p.offer_version, publicationId: p.id } : {}) });
            if (typeof quote?.id !== 'string' || quote.id.length > 200 || !quote.id || typeof quote.terms !== 'string'
              || !quote.terms || quote.terms.length > 2000 || !Number.isFinite(time(quote.expiresAt)) || time(quote.expiresAt) <= Date.now()) changed();
            prepared = { intent: cancellation, customerToken: bearer, quote, terms: p.terms };
          }
          await authority.withStore(bound.store_id, async context => {
            sameBinding(bound, binding(context));
            const latest = await publication(context, offerId, kind);
            if (latest.id !== p.id) changed();
            await context.assertCurrent();
          });
          record = await repo.prepared(record.id, childId, seal(prepared, record.id), client);
          if (!record) changed();
        }
        return present(record);
    });
  }
  async function authorizeAcceptance(id, bearer, req) {
    uuid(id); await ready();
    const row = await repo.get(id);
    if (typeof bearer !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(bearer) || !row
      || !sameHash(sha(bearer), row.capability_hash) || !Number.isFinite(time(row.capability_expires_at))) hidden();
    if (time(row.capability_expires_at) <= Date.now()) {
      // An accepted one-next-cycle agreement outlives its 15-minute quote. Only
      // the same signed-in buyer can read its later receipt; expired offers never submit.
      if (row.kind !== 'retention' || !row.submission_started_at || retentionProvider.localControlled !== true
        || typeof extensions?.customerSession !== 'function') hidden();
      await extensions.customerSession(req, row, open(row).intent.customerId);
    }
    await ready(row.kind); return row;
  }
  async function child(row, prepared) {
    const result = await shopperCheckout.authorize(row.child_checkout_id, prepared.childToken);
    sameBinding({ ...result, shop_domain: row.shop_domain }, row);
    if (result.request_id !== row.id) changed(); return result;
  }
  async function present(row, payment) {
    const prepared = row.prepared_ciphertext ? open(row) : null;
    const savedCard = row.kind === 'post_purchase' && prepared?.paymentMode === 'saved_card' && !!prepared.savedMethod;
    const result = { acceptance: { id: row.id, kind: row.kind, state: row.state, offerId: row.offer_id,
      expiresAt: iso(row.capability_expires_at), consentVersion: CUSTOMER_UPSELLS_CONSENT_VERSION }, token: token(row.id),
      requiresExplicitAcceptance: true, trueOneClick: savedCard, paymentMode: row.kind === 'post_purchase' ? savedCard ? 'saved_card' : 'confirmation_token' : 'none',
      requiresGenuineBuyerSignIn: savedCard || retentionProvider?.localControlled === true && row.kind === 'retention', externallyVerified: false };
    if (row.kind === 'post_purchase' && prepared) {
      const c = await child(row, prepared);
      const fallbackStatus = !row.submission_started_at ? 'prepared' : row.state === 'succeeded' ? 'succeeded'
        : ['review', 'failed'].includes(row.state) ? row.state : 'unknown';
      result.checkout = payment ? shopperResult(payment, c) : { checkout: shopperSummary({ id: c.id, summary: prepared.summary, expiresAt: prepared.expiresAt }, c), status: fallbackStatus };
      // Older shared projections expose zero discount. The trusted creator's
      // frozen summary was checked against the shared integer discount above;
      // show that exact amount, never recalculate money from browser input.
      result.checkout.checkout.discountMinor = Number(minor(prepared.summary.discountMinor ?? '0'));
      // Never disclose the child capability/URL before consent: it would let the
      // caller invoke the core shopper pay route without this acceptance marker.
      if (!savedCard) result.billing = prepared.billing;
      result.checkoutUrl = `${settings.APP_ORIGIN}/customer-offers/acceptances/${row.id}#token=${token(row.id)}`;
      result.requiresBuyerConfirmationToken = !savedCard;
      result.savedMethodAuthorizationVerified = savedCard;
      result.message = savedCard ? 'This additional purchase uses your previously authorized saved card only after current genuine buyer sign-in and explicit acceptance of this exact total. No automatic charge or retry is performed. Your bank may still require verification.'
        : 'This is an additional purchase. Explicit consent and a NEW single-use confirmation token are required; this is not a saved-card one-click charge.';
      if (typeof shopperOrders?.status === 'function') result.order = await shopperOrders.status(c.id);
    } else if (prepared) {
      result.terms = prepared.quote.terms; result.discountPercent = prepared.terms.discountPercent;
      result.localControlled = prepared.quote.localControlled === true;
      if (result.localControlled) { result.retentionTermsHash = prepared.quote.termsHash; result.retentionPricing = prepared.quote.pricing;
        result.acceptance.expiresAt = new Date(Math.min(time(row.capability_expires_at), time(prepared.quote.expiresAt))).toISOString(); }
      result.message = result.localControlled ? 'Explicit acceptance records a next-renewal-only controlled retention adjustment. Pending does not mean discounted or paid; success requires matched captured payment and immutable Shopify order receipts. No charge or plan change is performed now.'
        : 'Only explicit acceptance applies this discount to the bound subscription cancellation intent. No charge, refund or automatic discount is performed.';
    }
    return result;
  }
  async function verifySavedBuyer(row, prepared, req) {
    if (!savedConfigured() || !prepared?.savedMethod) hidden();
    const originalRow = await repoOriginal(row.source_id), attempt = await repo.originalAttempt(originalRow), store = await repo.feeStore(row.store_id);
    let proof, snapshot;
    try { proof = verifyCapturedCheckout(originalRow, attempt, store); snapshot = openOrderSnapshot(originalRow, key); } catch { changed(); }
    sameBinding({ ...originalRow, shop_domain: proof.shopDomain }, row);
    if (attempt.status !== 'succeeded' || minor(attempt.actual_fee_minor) !== minor(attempt.fee_minor)) changed();
    await paymentReadiness.assertReserved(originalRow, attempt, snapshot);
    return extensions.authorizeSavedMethod(req, { row: originalRow, proof, snapshot }, prepared.savedMethod);
  }
  async function read(id, bearer, req) {
    const row = await authorizeAcceptance(id, bearer, req);
    if (row.payment_mode === 'saved_card') await verifySavedBuyer(row, open(row), req);
    if (!row.submission_started_at || ['succeeded', 'failed', 'review'].includes(row.state)) return present(row,
      row.kind === 'post_purchase' && row.submission_started_at ? await shopperCheckout.get(row.child_checkout_id, open(row).childToken) : undefined);
    return repo.withLock(`acceptance:${id}`, async client => {
      const current = await repo.get(id, client), prepared = open(current);
      if (current.kind === 'post_purchase') {
        await child(current, prepared);
        let payment;
        try { payment = await shopperCheckout.get(current.child_checkout_id, prepared.childToken); }
        catch { return present(await repo.result(id, 'unknown', { issue: 'payment_outcome_unknown' }, client)); }
        const state = normalizePaymentState(payment);
        return present(await repo.result(id, state, { paymentStatus: payment.status }, client), payment);
      }
      let result;
      try { result = await retentionProvider.readRetention(prepared.intent, { idempotencyKey: `mulch-retention-${id}` }); }
      catch { return present(await repo.result(id, 'unknown', { issue: 'retention_outcome_unknown' }, client)); }
      const state = retentionState(current, prepared, result);
      return present(await repo.result(id, state, { status: state, ...(state === 'succeeded' ? { operationId: result.operationId } : {}) }, client));
    });
  }
  function normalizePaymentState(payment) {
    if (!['ready', 'prepared', 'quoting', 'submitting', 'pending', 'unknown', 'review', 'failed', 'expired', 'succeeded'].includes(payment?.status)) changed();
    return payment.status === 'succeeded' ? 'succeeded' : ['failed', 'expired'].includes(payment.status) ? 'failed'
      : payment.status === 'review' ? 'review' : payment.status === 'unknown' ? 'unknown' : 'pending';
  }
  function retentionState(row, prepared, result) {
    if (!result || result.intentId !== row.source_id || result.subscriptionId !== prepared.intent.subscriptionId
      || result.storeId !== row.store_id || result.accountId !== row.account_id || result.discountPercent !== prepared.terms.discountPercent
      || !['pending', 'unknown', 'review', 'failed', 'succeeded'].includes(result.status)
      || result.status === 'succeeded' && (typeof result.operationId !== 'string' || !result.operationId || result.operationId.length > 200)) return 'review';
    return result.status;
  }
  async function accept(id, bearer, input, req) {
    let row = await authorizeAcceptance(id, bearer, req);
    const savedCard = row.kind === 'post_purchase' && row.payment_mode === 'saved_card';
    const fields = row.kind === 'post_purchase' ? ['accepted', 'consentVersion', 'expectedGrossMinor', ...(savedCard ? [] : ['confirmationToken'])] : ['accepted', 'consentVersion', ...(retentionProvider.localControlled === true ? ['expectedGrossMinor', 'retentionTermsHash'] : [])];
    object(input, fields, fields);
    if (input.accepted !== true || input.consentVersion !== CUSTOMER_UPSELLS_CONSENT_VERSION) fail('customer_consent_required', 'Explicit acceptance of this additional purchase or retention offer is required.', 400);
    const prepared = open(row);
    let tokenHash = null;
    if (row.kind === 'post_purchase') {
      if (!savedCard && (typeof input.confirmationToken !== 'string' || !/^ctok_[A-Za-z0-9]{1,512}$/.test(input.confirmationToken))) {
        fail('customer_confirmation_token_required', 'A NEW single-use buyer confirmation token is required. The original payment method cannot be assumed reusable.', 400);
      }
      if (typeof input.expectedGrossMinor !== 'string' || input.expectedGrossMinor !== minor(prepared.summary.grossMinor)) changed();
      tokenHash = savedCard ? null : sha(input.confirmationToken);
      if (savedCard) await verifySavedBuyer(row, prepared, req);
    }
    if (row.kind === 'retention' && retentionProvider.localControlled === true
      && (input.expectedGrossMinor !== prepared.quote.pricing?.grossMinor || input.retentionTermsHash !== prepared.quote.termsHash)) changed();
    const consentHash = fingerprint({ ...input, confirmationToken: tokenHash, acceptanceId: id, publicationId: row.publication_id,
      paymentMode: prepared.paymentMode ?? 'confirmation_token', ...(savedCard ? { savedAuthorizationHash: fingerprint(prepared.savedMethod) } : {}) });
    if (row.submission_started_at) {
      if (!sameHash(row.consent_hash, consentHash)) changed();
      return read(id, bearer, req); // A retry is READ-ONLY, even if the original POST timed out before the adapter call.
    }
    await repo.withLock(`acceptance:${id}`, async client => {
      row = await repo.get(id, client);
      if (row.submission_started_at) { if (!sameHash(row.consent_hash, consentHash)) changed(); return; }
      if (row.state !== 'prepared' || time(row.capability_expires_at) <= Date.now()) hidden();
      // Reauthorize the genuine source. No stored merchant browser session grants customer authority.
      if (row.kind === 'post_purchase') {
        const chargeChild = await authority.withStore(row.store_id, async context => {
          sameBinding(row, binding(context));
          const p = await publication(context, row.offer_id, row.kind);
          if (p.id !== row.publication_id || fingerprint(p.terms) !== fingerprint(prepared.terms)) changed();
          const c = await child(row, prepared);
          if (time(c.expires_at) <= Date.now()) hidden();
          // A read-only revalidation of durable ORIGINAL capture, without manufacturing its token.
          const originalRow = await repoOriginal(row.source_id);
          const attempt = await repo.originalAttempt(originalRow), store = await repo.feeStore(row.store_id);
          let proof;
          try { proof = verifyCapturedCheckout(originalRow, attempt, store); } catch { changed(); }
          sameBinding({ ...originalRow, shop_domain: proof.shopDomain }, row);
          if (attempt.status !== 'succeeded' || minor(attempt.actual_fee_minor) !== minor(attempt.fee_minor)) changed();
          await catalog(context, p.terms); await context.assertCurrent();
          return c;
        });
        const marked = await repo.start(id, consentHash, tokenHash, client); if (!marked) changed();
        // Marker is durable BEFORE existing pay. That service verifies the token/account,
        // taxes, exact money, shared fee, paid owner, review and permanent child binding.
        // No native lock is nested; inventory is a recent read, NOT a reservation.
        try {
          const payment = savedCard ? await extensions.paySavedMethod(chargeChild.id, prepared.childToken, prepared.savedMethod,
            () => verifySavedBuyer(row, prepared, req))
            : await shopperCheckout.pay(chargeChild.id, prepared.childToken, { confirmationToken: input.confirmationToken });
          await repo.result(id, normalizePaymentState(payment), { paymentStatus: payment.status }, client);
        } catch { await repo.result(id, 'unknown', { issue: 'payment_outcome_unknown' }, client); }
      } else {
        const fresh = await intent(row.source_id, prepared.customerToken, req);
        // Reuse only the encrypted original customer capability for verification, never a merchant session.
        if (fresh?.id !== prepared.intent.id || fresh.customerId !== prepared.intent.customerId || fresh.subscriptionId !== prepared.intent.subscriptionId
          || fresh.status !== 'cancellation_requested' || time(fresh.expiresAt) <= Date.now()) hidden();
        sameBinding(intentBinding(fresh), row);
        if (retentionProvider.localControlled === true) {
          if (typeof retentionProvider.validateRetention !== 'function') unavailable();
          await retentionProvider.validateRetention(fresh, prepared.quote);
        }
        await authority.withStore(row.store_id, async context => {
          sameBinding(binding(context), row);
          if (context.row.plan !== 'premium') fail('premium_required', 'Customer subscription retention requires Premium.', 403);
          const p = await publication(context, row.offer_id, 'retention');
          if (p.id !== row.publication_id || time(prepared.quote.expiresAt) <= Date.now()) hidden();
          const capability = await retentionProvider.capabilities(fresh);
          if (capability?.explicitRetentionDiscount !== true || capability.singleApplication !== true) unavailable();
          await context.assertCurrent();
          const marked = await repo.start(id, consentHash, null, client); if (!marked) changed();
          try {
            await retentionProvider.acceptRetention(fresh, { quoteId: prepared.quote.id, discountPercent: prepared.terms.discountPercent,
              accepted: true, idempotencyKey: `mulch-retention-${id}`, ...(retentionProvider.localControlled === true ? { quote: prepared.quote, termsHash: input.retentionTermsHash, expectedGrossMinor: input.expectedGrossMinor } : {}) });
            await repo.result(id, 'pending', { issue: 'provider_verification_pending' }, client);
          } catch { await repo.result(id, 'unknown', { issue: 'retention_outcome_unknown' }, client); }
        });
      }
    });
    return read(id, bearer, req);
  }
  async function repoOriginal(id) {
    // Default repository reads the immutable original row. Injected repositories must expose originalCheckout.
    const result = typeof repo.originalCheckout === 'function' ? await repo.originalCheckout(id)
      : (await pool.query('SELECT * FROM mulch_shopper_checkouts WHERE id=$1', [id])).rows[0];
    if (!result || result.id !== id) changed(); return result;
  }
  async function handle(req, res, url, context = {}) {
    const publicMatch = isCustomerUpsellsPublicPath(url.pathname), privateMatch = PRIVATE.exec(url.pathname);
    if (!publicMatch && !privateMatch) return false;
    try {
      if (url.search) fail('invalid_input', 'Customer offer routes accept no query parameters.');
      if (publicMatch) {
        if (req.method === 'POST') origin(req);
        const parts = url.pathname.split('/'); const resourceName = parts[3], id = parts[4], action = parts.at(-1);
        // Concrete durable limiter only; no in-memory public customer authority.
        await ready();
        if (typeof repo.rateLimit !== 'function') unavailable();
        await repo.rateLimit(`customer-upsells:peer:${req.socket?.remoteAddress || 'unknown'}`, req.method === 'POST' ? 30 : 120, 60);
        await repo.rateLimit(`customer-upsells:${id}`, 60, 60);
        if (req.method === 'GET' && action === 'customer-session') {
          if (typeof extensions?.customerSession !== 'function') hidden();
          let row, expectedSubject;
          if (resourceName === 'acceptances') {
            row = await authorizeAcceptance(id, req.headers['x-mulch-upsell-token'], req);
            const prepared = open(row);
            if (row.payment_mode === 'saved_card') expectedSubject = (await verifySavedBuyer(row, prepared, req)).subject;
            else if (row.kind === 'retention' && retentionProvider.localControlled === true) expectedSubject = prepared.intent.customerId;
            else hidden();
          } else if (resourceName === 'checkouts') {
            const purchase = await original(id, req.headers['x-mulch-checkout-token']);
            const proof = await extensions.authorizeSavedMethod(req, purchase); row = purchase.row; expectedSubject = proof.subject;
          } else {
            const proof = await intent(id, req.headers['x-mulch-customer-token'], req);
            row = intentBinding(proof); expectedSubject = proof.customerId;
          }
          send(res, 200, await extensions.customerSession(req, row, expectedSubject)); return true;
        }
        if (resourceName === 'acceptances') {
          const bearer = req.headers['x-mulch-upsell-token'];
          if (req.method === 'GET' && parts.length === 5) send(res, 200, await read(id, bearer, req));
          else if (req.method === 'POST' && action === 'accept') send(res, 200, await accept(id, bearer, await readBody(req), req));
          else fail('not_found', 'Customer offer route not found.', 404);
        } else if (resourceName === 'subscriptions') {
          if (req.method !== 'POST' || action !== 'cancellation-intents' || typeof extensions?.createCancellationIntent !== 'function') hidden();
          send(res, 201, await extensions.createCancellationIntent(req, id, await readBody(req)));
        } else {
          const kind = resourceName === 'checkouts' ? 'post_purchase' : 'retention';
          const bearer = req.headers[kind === 'post_purchase' ? 'x-mulch-checkout-token' : 'x-mulch-customer-token'];
          if (req.method === 'GET' && parts.length === 6) send(res, 200, await offers(kind, id, bearer, req));
          else if (req.method === 'POST' && action === 'prepare') send(res, 201, await prepare(kind, id, parts[6], bearer, await readBody(req), req));
          else fail('not_found', 'Customer offer route not found.', 404);
        }
      } else {
        // Parent enforces session/CSRF and paid-owned store gate BEFORE this invocation.
        const [, storeId, offerId, action] = privateMatch;
        if (!context.session?.user || context.row?.id !== storeId || context.row.owner_id !== context.session.user.id) hidden();
        const row = await models.storeRow(context.session.user.id, storeId);
        if (!offerId && req.method === 'GET') send(res, 200, await status(row));
        else if (offerId && req.method === 'POST') {
          if (action === 'publish') send(res, 201, await publish(context.session, row, offerId, await readBody(req)));
          else {
            const input = await readBody(req); object(input, ['version'], ['version']); integer(input.version, 'Version', 1, 2147483646);
            await ready(); await resource(row, offerId, input.version);
            await repo.withLock(`publish:${storeId}:${offerId}`, async client => {
              await models.storeRow(context.session.user.id, storeId);
              if (!await repo.unpublish(storeId, offerId, input.version, client)) hidden();
            }); send(res, 200, { unpublished: true });
          }
        } else fail('not_found', 'Customer offer route not found.', 404);
      }
      return true;
    } catch (error) {
      // Native/SQL errors are never exposed, including a provider key in its error message.
      if (error instanceof AppError) throw error;
      const pgCode = typeof error?.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code) ? error.code : undefined;
      console.warn(JSON.stringify({ event: 'mulch_customer_upsells_unexpected_error', action: url.pathname.split('/').at(-1), ...(pgCode ? { pgCode } : {}) }));
      fail('customer_upsells_unavailable', 'Customer offer verification is unavailable. Do not submit another payment or discount.', 503);
    }
  }
  return Object.freeze({ configured, handle, status, publish, offers, prepare, accept, read,
    retention: extensions.retention, retentionForCycle: extensions.retentionForCycle, isPublicPath: isCustomerUpsellsPublicPath });
}
export default createCustomerUpsells;
