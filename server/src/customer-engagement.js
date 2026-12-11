import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { AppError, object, uuid, integer, readBody, send, fail, errorResponse } from './security.js';
import { validateConfig, requiresPremium, premium } from './validation.js';
import { SHOPPER_CART_QUERY } from './shopper-checkout.js';

export const ENGAGEMENT_CONSENT_VERSION = 'mulch-engagement-v1';
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const PUBLIC = new RegExp(`^/api/engagement/(links|surveys)/(${UUID})(?:/(visit|consent|answers))?$`, 'i');
const PRIVATE = new RegExp(`^/api/stores/(${UUID})/customer-engagement(?:/(${UUID})/(publish|unpublish))?$`, 'i');
const KINDS = new Set(['checkout-design', 'survey', 'experiment', 'buy-link']);
const VARIANT = /^gid:\/\/shopify\/ProductVariant\/[1-9][0-9]{0,19}$/;
const sha = value => createHash('sha256').update(value).digest('hex');
const iso = value => value instanceof Date ? value.toISOString() : value;
const time = value => Date.parse(iso(value));
const unavailable = () => fail('engagement_unavailable', 'Customer engagement requires its explicit schema, exact application origin and dedicated capability key. No provider success is implied.', 503);
const missing = () => fail('not_found', 'This published customer resource is unavailable.', 404);
const changed = () => fail('engagement_changed', 'This publication or its owned dependencies changed. The original assignment will not be switched.', 409);
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const same = (a, b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
const hashEqual = (a, b) => typeof a === 'string' && typeof b === 'string' && /^[a-f0-9]{64}$/.test(a) && /^[a-f0-9]{64}$/.test(b)
  && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));

/** Exact public allowlist, not a prefix-based authentication bypass. Methods are checked in handle(). */
export function isCustomerEngagementPublicPath(pathname) { return PUBLIC.test(pathname); }
export function engagementDesignSupported(config) {
  // Formatting only. Do not pretend that timers, express payments, subscriptions,
  // bumps, pixels or native checkout controls are executable design dependencies.
  return config?.language === 'en' && config.logoUrl === '' && Array.isArray(config.blocks)
    && config.blocks.every(block => ['contact', 'delivery', 'shipping', 'payment', 'text', 'announcement'].includes(block.type));
}
export async function customerEngagementSchemaReady(pool) {
  try {
    const result = (await pool.query(`/* engagement:schema */ SELECT
      to_regclass('mulch_schema_migrations') AS migrations,
      to_regclass('mulch_engagement_publications') AS publications,
      to_regclass('mulch_engagement_visitors') AS visitors,
      to_regclass('mulch_engagement_assignments') AS assignments,
      to_regclass('mulch_engagement_launches') AS launches,
      to_regclass('mulch_engagement_answers') AS answers,
      to_regclass('mulch_engagement_outcomes') AS outcomes,
      to_regclass('mulch_engagement_rate_limits') AS limits,
      to_regclass('mulch_shopper_checkouts') AS checkouts,
      to_regclass('mulch_fee_attempts') AS attempts`)).rows[0];
    if (!result || ['migrations','publications','visitors','assignments','launches','answers','outcomes','limits','checkouts','attempts'].some(key => !result[key])) return false;
    return (await pool.query('/* engagement:version */ SELECT version FROM mulch_schema_migrations WHERE version=12')).rows.length === 1;
  } catch { return false; }
}

/**
 * No constructor I/O and no provider, payment or recurring worker is created.
 * Required: pool.query/connect, models.storeRow, and shopperAuthority.context OR
 * entitlements.access. env: exact HTTPS APP_ORIGIN + 64-hex
 * MULCH_CUSTOMER_ENGAGEMENT_KEY (dedicated; do not reuse payment/encryption keys).
 * Buy-link proof additionally uses existing shopify.withCheckoutOwnership,
 * shopperReview.current and shopperCheckout.configured/schemaReady/storeInfo.
 * Parent authenticates + verifies CSRF + paid-owned access BEFORE protected handle.
 * Public mutations independently require exact Origin and explicit customer consent.
 */
export function createCustomerEngagement({ pool, env = {}, models, shopify, shopperAuthority, entitlements,
  shopperCheckout, shopperReview } = {}) {
  const settings = Object.freeze({ ...env });
  const origin = (() => { try { const u = new URL(settings.APP_ORIGIN); return u.protocol === 'https:' && u.origin === settings.APP_ORIGIN
    && !u.username && !u.password && !u.port && u.pathname === '/' && !u.search && !u.hash ? u.origin : null; } catch { return null; } })();
  const key = settings.MULCH_CUSTOMER_ENGAGEMENT_KEY;
  const configured = !!origin && /^[a-fA-F0-9]{64}$/.test(key || '') && !/^0{64}$/.test(key)
    && key !== settings.PAYLOAD_ENCRYPTION_KEY && key !== settings.SESSION_SECRET
    && !!pool?.query && !!pool?.connect && !!models?.storeRow
    && (typeof shopperAuthority?.context === 'function' || typeof entitlements?.access === 'function');
  const mac = (scope, value) => { if (!configured) unavailable(); return createHmac('sha256', Buffer.from(key, 'hex')).update(`mulch-engagement-v1:${scope}\0${value}`).digest('hex'); };
  const tokenFor = visitorId => `${visitorId}.${Buffer.from(mac('capability', visitorId), 'hex').toString('base64url')}`;
  async function ready() { if (!configured || !await customerEngagementSchemaReady(pool)) unavailable(); }
  async function transaction(work) {
    const client = await pool.connect();
    try { await client.query('BEGIN'); await client.query("SET LOCAL lock_timeout='5s'"); const result = await work(client); await client.query('COMMIT'); return result; }
    catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  }
  function exactOrigin(req) { if (!origin) unavailable(); if (req.headers.origin !== origin) fail('csrf_invalid', 'The request origin does not match this application.', 403); }
  async function external(work) {
    try { return await work(); }
    catch { fail('engagement_dependency_unavailable', 'The exact owned checkout dependency could not be verified. No provider action or success is implied.', 503); }
  }
  async function owner(row, session, client = pool, lock = false) {
    if (!row || session?.user?.id !== row.owner_id) fail('unauthenticated', 'Authenticated store owner access is required.', 401);
    const current = await models.storeRow(session.user.id, row.id, client, lock);
    if (current.owner_id !== row.owner_id || current.shop_domain !== row.shop_domain) changed();
    return current;
  }
  async function publicContext(storeId) {
    if (typeof shopperAuthority?.context === 'function') {
      const context = await external(() => shopperAuthority.context(storeId));
      if (context?.row?.id !== storeId || context.user?.id !== context.row.owner_id || context.row.consent !== true
        || !Number.isFinite(context.deadline) || context.deadline <= Date.now()) missing();
      return context;
    }
    const store = (await pool.query('/* engagement:store */ SELECT id,owner_id,shop_domain FROM mulch_app_stores WHERE id=$1', [storeId])).rows[0];
    if (!store) missing();
    const user = (await pool.query(`/* engagement:user */ SELECT id,email FROM mulch_users WHERE id=$1
      AND auth_provider='email' AND email_verified_at IS NOT NULL`, [store.owner_id])).rows[0];
    if (!user || user.id !== store.owner_id || typeof user.email !== 'string' || !user.email) missing();
    if ((await external(() => entitlements.access(user)))?.hasAccess !== true) missing();
    const row = await models.storeRow(user.id, storeId);
    if (row.owner_id !== store.owner_id || row.shop_domain !== store.shop_domain || row.consent !== true) missing();
    // models.storeRow owns the existing exact paid lease and administrator exception.
    return { row, user, deadline: Date.now() + 20000 };
  }
  async function rate(req, scope, limit) {
    // Never store or trust forwarding headers, raw IPs, email or respondent PII.
    const peer = req.socket?.remoteAddress || 'unknown';
    const window = Math.floor(Date.now() / 60000);
    const result = (await pool.query(`/* engagement:rate */ INSERT INTO mulch_engagement_rate_limits(key_hash,window_start,hits,expires_at)
      VALUES($1,$2,1,$3) ON CONFLICT(key_hash,window_start) DO UPDATE SET hits=mulch_engagement_rate_limits.hits+1 RETURNING hits`,
    [mac('rate', `${peer}:${scope}`), window, new Date((window + 2) * 60000).toISOString()])).rows[0];
    if (!result || result.hits > limit) fail('rate_limited', 'Too many customer engagement requests. Try again later.', 429);
  }
  function cleanResource(resource, plan) {
    if (!resource || !KINDS.has(resource.kind)) fail('engagement_unsupported', 'Only owned buy links, surveys, experiments and supported checkout designs can be published.', 409);
    if (requiresPremium(resource)) premium(plan);
    const config = validateConfig(resource.kind, resource.config, plan);
    if (resource.kind === 'checkout-design' && !engagementDesignSupported(config)) fail('engagement_design_unsupported', 'Live designs support English, colors, headings and fixed/text/announcement blocks only. Remove unimplemented behavioral or external-media dependencies.', 409);
    if (resource.kind === 'survey' && (new Set(config.answers).size !== config.answers.length
      || [config.question, ...config.answers].some(value => /[^\s@]+@[^\s@]+\.[^\s@]+|(?:\+?\d[\s().-]*){8,}/.test(value)))) {
      fail('engagement_survey_invalid', 'Survey options must be distinct and contain no email addresses or phone numbers. Answers are option indexes, never free text.', 400);
    }
    if (resource.kind === 'buy-link' && config.quantity > 20) fail('engagement_quantity_unsupported', 'The reviewed Mulch checkout supports quantities from 1 to 20.', 409);
    return { title: resource.title, config };
  }
  async function resource(client, storeId, resourceId, lock = false) {
    const row = (await client.query(`/* engagement:resource */ SELECT * FROM mulch_app_resources WHERE store_id=$1 AND id=$2${lock ? ' FOR SHARE' : ''}`, [storeId, resourceId])).rows[0];
    if (!row) missing(); return row;
  }
  async function publication(id, storeId, client = pool, depth = 0) {
    if (depth > 2) changed();
    const pub = (await client.query(`/* engagement:publication */ SELECT * FROM mulch_engagement_publications WHERE id=$1 AND enabled=true${storeId ? ' AND store_id=$2' : ''}${client !== pool ? ' FOR SHARE' : ''}`, storeId ? [id, storeId] : [id])).rows[0];
    if (!pub) missing();
    if (storeId && pub.store_id !== storeId) missing();
    const context = await publicContext(pub.store_id);
    if (context.row.owner_id !== pub.owner_id) missing();
    const current = await resource(client, pub.store_id, pub.resource_id, client !== pool);
    if (current.kind !== pub.kind || current.version !== pub.resource_version
      || !same(cleanResource(current, context.row.plan), { title: pub.snapshot.title, config: pub.snapshot.config })
      || (pub.kind === 'buy-link' && !VARIANT.test(pub.snapshot.variantId || ''))) changed();
    for (const dep of Object.values(pub.dependencies)) {
      if (typeof dep !== 'string') changed(); uuid(dep);
      await publication(dep, pub.store_id, client, depth + 1);
    }
    return { pub, context };
  }
  async function activeResource(client, storeId, id, expectedKind) {
    uuid(id);
    const found = (await client.query('/* engagement:active-resource */ SELECT id FROM mulch_engagement_publications WHERE store_id=$1 AND resource_id=$2 AND enabled=true', [storeId, id])).rows[0];
    if (!found) fail('engagement_dependency_unpublished', 'Publish each owned dependency explicitly before publishing this resource.', 409);
    const value = await publication(found.id, storeId, client);
    if (value.pub.kind !== expectedKind) fail('engagement_dependency_invalid', 'The dependency has the wrong owned resource kind.', 409);
    return value.pub;
  }
  async function checkoutReady(storeId) {
    if (shopperCheckout?.configured !== true || typeof shopperCheckout.schemaReady !== 'function' || typeof shopperCheckout.storeInfo !== 'function'
      || !await external(() => shopperCheckout.schemaReady())) fail('engagement_checkout_unavailable', 'The existing Mulch shopper checkout is not enabled and installed. No native checkout fallback is allowed.', 503);
    const state = await external(() => shopperCheckout.storeInfo(storeId));
    if (state?.paymentsEnabled !== true || state.schemaReady !== true || state.sourceImplemented !== true) fail('engagement_checkout_unavailable', 'The existing Mulch shopper checkout is unavailable.', 503);
  }
  async function verifyProduct(context, config, variantId) {
    if (!VARIANT.test(variantId || '') || typeof shopify?.withCheckoutOwnership !== 'function' || typeof shopperReview?.current !== 'function') fail('engagement_product_unverified', 'A currently owned reviewed Shopify variant is required.', 409);
    await checkoutReady(context.row.id);
    const original = context.row;
    const authorize = async () => {
      const fresh = await publicContext(original.id);
      if (fresh.row.owner_id !== original.owner_id || fresh.row.shop_domain !== original.shop_domain) changed();
      return { ...fresh, deadline: Math.min(context.deadline, fresh.deadline) };
    };
    await external(() => shopify.withCheckoutOwnership(original, authorize, async native => {
      if (native?.shop !== original.shop_domain || typeof native.read !== 'function' || !Number.isFinite(native.deadline) || native.deadline <= Date.now()) changed();
      const review = await shopperReview.current(original);
      if (!review || review.enabled !== true || review.store_id !== original.id || review.owner_id !== original.owner_id
        || review.shop_domain !== native.shop || review.shop_id !== native.shopId || time(review.expires_at) <= Date.now()
        || !Number.isFinite(time(review.expires_at)) || !review.allowed_variants?.includes(variantId)
        || !review.shipping_resource_id || !Number.isSafeInteger(review.shipping_version)) changed();
      const data = await native.read(SHOPPER_CART_QUERY, { ids: [variantId] });
      const node = data?.nodes?.[0];
      if (data?.shop?.id !== native.shopId || data.shop.myshopifyDomain !== native.shop || data.shop.currencyCode !== 'USD'
        || !Array.isArray(data.nodes) || data.nodes.length !== 1 || node?.__typename !== 'ProductVariant' || node.id !== variantId
        || node.product?.id !== config.productId || node.product.status !== 'ACTIVE' || node.product.requiresSellingPlan !== false
        || !Array.isArray(node.product.sellingPlanGroups?.nodes) || node.product.sellingPlanGroups.nodes.length !== 0
        || node.taxable !== true || node.requiresComponents !== false || node.inventoryItem?.requiresShipping !== true
        || typeof node.price !== 'string' || !/^(?:0|[1-9][0-9]*)(?:\.[0-9]{1,2})?$/.test(node.price) || /^0(?:\.0{1,2})?$/.test(node.price)) changed();
      await authorize();
    }));
  }
  async function publish(session, row, resourceId, input) {
    await ready();
    object(input, ['version','confirmed','variantId','designId','experimentId','surveyId'], ['version','confirmed']);
    integer(input.version, 'Version', 1, 2147483646);
    if (input.confirmed !== true) fail('engagement_confirmation_required', 'Explicitly confirm publication of this saved version.', 400);
    const current = await owner(row, session);
    const draft = await resource(pool, row.id, resourceId);
    const snapshot = cleanResource(draft, current.plan);
    if (draft.version !== input.version) fail('version_conflict', 'Reload the current saved resource version before publishing.', 409);
    const dependencies = {};
    if (draft.kind !== 'buy-link' && ['variantId','designId','experimentId','surveyId'].some(key => key in input)) fail('invalid_input', 'Only buy links accept selected product and attachment fields.', 400);
    if (draft.kind === 'experiment') {
      dependencies.variantA = (await activeResource(pool, row.id, snapshot.config.variantA, 'checkout-design')).id;
      dependencies.variantB = (await activeResource(pool, row.id, snapshot.config.variantB, 'checkout-design')).id;
    }
    if (draft.kind === 'buy-link') {
      if (input.designId && input.experimentId) fail('invalid_input', 'Choose a design or an experiment, not both.', 400);
      if (input.designId) dependencies.design = (await activeResource(pool, row.id, input.designId, 'checkout-design')).id;
      if (input.experimentId) dependencies.experiment = (await activeResource(pool, row.id, input.experimentId, 'experiment')).id;
      if (input.surveyId) dependencies.survey = (await activeResource(pool, row.id, input.surveyId, 'survey')).id;
      if (!VARIANT.test(input.variantId || '')) fail('engagement_product_unverified', 'Select the exact reviewed Shopify Variant GID for this product.', 409);
      await verifyProduct(await publicContext(row.id), snapshot.config, input.variantId);
      snapshot.variantId = input.variantId;
    }
    return transaction(async client => {
      const locked = await owner(row, session, client, true);
      const latest = await resource(client, row.id, resourceId, true);
      if (latest.version !== input.version || !same(cleanResource(latest, locked.plan), { title: snapshot.title, config: snapshot.config })) changed();
      for (const id of Object.values(dependencies)) await publication(id, row.id, client);
      const exists = (await client.query('/* engagement:existing */ SELECT id FROM mulch_engagement_publications WHERE store_id=$1 AND resource_id=$2 AND enabled=true', [row.id, resourceId])).rows[0];
      if (exists) fail('engagement_already_published', 'Unpublish the old snapshot explicitly before publishing a new one.', 409);
      const id = randomUUID();
      await client.query(`/* engagement:publish */ INSERT INTO mulch_engagement_publications(id,store_id,owner_id,resource_id,kind,resource_version,snapshot,dependencies)
        VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb)`, [id,row.id,row.owner_id,resourceId,draft.kind,input.version,JSON.stringify(snapshot),JSON.stringify(dependencies)]);
      if (typeof models.audit === 'function') await models.audit(client, row.id, session.user.id, 'engagement.published', resourceId);
      await owner(row, session, client);
      return { id, resourceId, kind: draft.kind, version: input.version, published: true,
        url: draft.kind === 'buy-link' ? `${origin}/engage/link/${id}` : draft.kind === 'survey' ? `${origin}/engage/survey/${id}` : null };
    });
  }
  async function unpublish(session, row, id, input) {
    await ready();
    object(input, ['confirmed'], ['confirmed']);
    if (input.confirmed !== true) fail('engagement_confirmation_required', 'Explicitly confirm unpublication.', 400);
    return transaction(async client => {
      await owner(row, session, client, true);
      const result = await client.query(`/* engagement:unpublish */ UPDATE mulch_engagement_publications SET enabled=false,revoked_at=clock_timestamp()
        WHERE store_id=$1 AND resource_id=$2 AND enabled=true RETURNING id`, [row.id,id]);
      if (!result.rows.length) missing();
      if (typeof models.audit === 'function') await models.audit(client,row.id,session.user.id,'engagement.unpublished',id);
      await owner(row,session,client); return { unpublished: true };
    });
  }
  function cookieName(storeId) { return `__Host-mulch-engagement-${storeId}`; }
  function capability(req, storeId) {
    const header = req.headers['x-mulch-engagement-capability'];
    const raw = req.headers.cookie || '';
    if (typeof raw !== 'string' || raw.length > 8192 || (header !== undefined && typeof header !== 'string')) missing();
    const cookies = raw.split(';').map(value => value.trim()).filter(value => value.startsWith(`${cookieName(storeId)}=`));
    if (cookies.length > 1) missing();
    const cookie = cookies[0]?.slice(cookieName(storeId).length + 1);
    if (cookie && header && cookie !== header) missing();
    return header || cookie || null;
  }
  async function visitor(req, res, storeId, create = false, client = pool) {
    const bearer = capability(req, storeId);
    if (bearer) {
      const match = new RegExp(`^(${UUID})\\.([A-Za-z0-9_-]{43})$`, 'i').exec(bearer);
      if (!match) missing();
      const row = (await client.query('/* engagement:visitor */ SELECT * FROM mulch_engagement_visitors WHERE store_id=$1 AND id=$2', [storeId,match[1]])).rows[0];
      if (!row || row.store_id !== storeId || row.consent_version !== ENGAGEMENT_CONSENT_VERSION || time(row.expires_at) <= Date.now()
        || !Number.isFinite(time(row.expires_at)) || !hashEqual(sha(bearer),row.capability_hash)) missing();
      return { row, capability: bearer };
    }
    if (!create) fail('engagement_consent_required', 'A genuine consented customer capability is required.', 403);
    const id = randomUUID(), token = tokenFor(id), expires = new Date(Date.now() + 7 * 86400000 - 1000).toISOString();
    const row = { id, store_id: storeId, capability_hash: sha(token), consent_version: ENGAGEMENT_CONSENT_VERSION, expires_at: expires };
    await client.query(`/* engagement:new-visitor */ INSERT INTO mulch_engagement_visitors(id,store_id,capability_hash,consent_version,expires_at)
      VALUES($1,$2,$3,$4,$5)`, [id,storeId,row.capability_hash,row.consent_version,expires]);
    // Set only after durable INSERT; do not refresh expiry or rotate an assignment.
    const previous = res.getHeader('Set-Cookie');
    res.setHeader('Set-Cookie', [...(Array.isArray(previous) ? previous : previous ? [previous] : []),
      `${cookieName(storeId)}=${token}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=604799`]);
    return { row, capability: token };
  }
  async function assignment(client, pub, visitorId) {
    const old = (await client.query(`/* engagement:assignment */ SELECT * FROM mulch_engagement_assignments
      WHERE store_id=$1 AND experiment_resource_id=$2 AND visitor_id=$3`, [pub.store_id,pub.resource_id,visitorId])).rows[0];
    if (old) { if (old.experiment_publication_id !== pub.id) changed(); return old; }
    const bucket = Number(BigInt(`0x${mac('assignment', `${pub.store_id}:${pub.resource_id}:${visitorId}`).slice(0,12)}`) % 100n);
    const variant = bucket < pub.snapshot.config.splitPercent ? 'A' : 'B';
    const designId = pub.dependencies[variant === 'A' ? 'variantA' : 'variantB'];
    await publication(designId,pub.store_id,client);
    const row = { id: randomUUID(), store_id: pub.store_id, visitor_id: visitorId, experiment_resource_id: pub.resource_id,
      experiment_publication_id: pub.id, design_publication_id: designId, variant };
    await client.query(`/* engagement:new-assignment */ INSERT INTO mulch_engagement_assignments(id,store_id,visitor_id,experiment_resource_id,experiment_publication_id,design_publication_id,variant)
      VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(store_id,experiment_resource_id,visitor_id) DO NOTHING`,
    [row.id,row.store_id,row.visitor_id,row.experiment_resource_id,row.experiment_publication_id,row.design_publication_id,row.variant]);
    const saved = (await client.query(`/* engagement:assignment */ SELECT * FROM mulch_engagement_assignments
      WHERE store_id=$1 AND experiment_resource_id=$2 AND visitor_id=$3`, [pub.store_id,pub.resource_id,visitorId])).rows[0];
    if (!saved || saved.experiment_publication_id !== pub.id) changed(); return saved;
  }
  async function visit(req, res, id, input) {
    object(input,['consent'],['consent']);
    if (input.consent !== true) fail('engagement_consent_required', 'Explicit consent to anonymous assignment and optional survey collection is required.', 403);
    const { pub, context } = await publication(id);
    if (pub.kind !== 'buy-link') missing();
    await verifyProduct(context,pub.snapshot.config,pub.snapshot.variantId);
    return transaction(async client => {
      const customer = await visitor(req,res,pub.store_id,true,client);
      await client.query('/* engagement:visit-lock */ SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`engagement:${pub.store_id}:${customer.row.id}`]);
      const current = (await publication(id,pub.store_id,client)).pub;
      const test = current.dependencies.experiment ? (await publication(current.dependencies.experiment,pub.store_id,client)).pub : null;
      const assigned = test ? await assignment(client,test,customer.row.id) : null;
      let launch = (await client.query(`/* engagement:launch */ SELECT * FROM mulch_engagement_launches
        WHERE store_id=$1 AND visitor_id=$2 AND link_publication_id=$3`, [pub.store_id,customer.row.id,pub.id])).rows[0];
      if (!launch) {
        launch = { id: randomUUID(), store_id: pub.store_id, visitor_id: customer.row.id, link_publication_id: pub.id,
          assignment_id: assigned?.id ?? null, request_id: randomUUID(), items: [{ variantId: pub.snapshot.variantId, quantity: pub.snapshot.config.quantity }] };
        await client.query(`/* engagement:new-launch */ INSERT INTO mulch_engagement_launches(id,store_id,visitor_id,link_publication_id,assignment_id,request_id,items)
          VALUES($1,$2,$3,$4,$5,$6,$7::jsonb)`, [launch.id,launch.store_id,launch.visitor_id,launch.link_publication_id,launch.assignment_id,launch.request_id,JSON.stringify(launch.items)]);
      }
      if (launch.assignment_id !== (assigned?.id ?? null)) changed();
      const designId = assigned?.design_publication_id ?? current.dependencies.design;
      const design = designId ? (await publication(designId,pub.store_id,client)).pub.snapshot.config : null;
      const survey = current.dependencies.survey ? (await publication(current.dependencies.survey,pub.store_id,client)).pub : null;
      const answered = survey ? (await client.query(`/* engagement:answer */ SELECT answer_index FROM mulch_engagement_answers
        WHERE store_id=$1 AND visitor_id=$2 AND survey_publication_id=$3`,[pub.store_id,customer.row.id,survey.id])).rows[0] : null;
      await publicContext(pub.store_id);
      return { sourceImplemented: true, nativeVerified: false, capability: customer.capability, launchId: launch.id,
        checkoutUrl: `${origin}/checkout/store/${pub.store_id}#cart=${Buffer.from(JSON.stringify({ requestId: launch.request_id, items: launch.items })).toString('base64url')}`,
        design, experiment: assigned ? { assignmentId: assigned.id, variant: assigned.variant } : null,
        survey: survey ? { id: survey.id, ...survey.snapshot.config, responseRecorded: !!answered } : null };
    });
  }
  async function answer(req,id,input) {
    object(input,['answerIndex'],['answerIndex']);
    const { pub } = await publication(id); if (pub.kind !== 'survey') missing();
    integer(input.answerIndex,'Answer option',0,pub.snapshot.config.answers.length-1);
    return transaction(async client => {
      const customer = await visitor(req,null,pub.store_id,false,client);
      await publication(id,pub.store_id,client);
      const old = (await client.query(`/* engagement:answer */ SELECT answer_index FROM mulch_engagement_answers
        WHERE store_id=$1 AND visitor_id=$2 AND survey_publication_id=$3`,[pub.store_id,customer.row.id,id])).rows[0];
      if (old) { if (old.answer_index !== input.answerIndex) fail('engagement_answer_conflict','An anonymous capability can answer this published survey only once.',409); return { recorded: true, duplicate: true }; }
      const saved = await client.query(`/* engagement:new-answer */ INSERT INTO mulch_engagement_answers(id,store_id,visitor_id,survey_publication_id,answer_index)
        VALUES($1,$2,$3,$4,$5) ON CONFLICT(store_id,visitor_id,survey_publication_id) DO NOTHING RETURNING id`,[randomUUID(),pub.store_id,customer.row.id,id,input.answerIndex]);
      if (!saved.rows.length) {
        const found = (await client.query(`/* engagement:answer */ SELECT answer_index FROM mulch_engagement_answers
          WHERE store_id=$1 AND visitor_id=$2 AND survey_publication_id=$3`,[pub.store_id,customer.row.id,id])).rows[0];
        if (found?.answer_index !== input.answerIndex) fail('engagement_answer_conflict','An anonymous capability can answer this published survey only once.',409);
      }
      return { recorded: true, duplicate: !saved.rows.length };
    });
  }

  /** Parent calls inside the existing shopper create path AFTER authority/canonical
   * input validation and BEFORE quote. No new charge route. For an attributed cart,
   * mismatch/revocation fails closed; unrelated carts return null.
   * {storeId,requestId,items} -> null | {launchId,items,design,experiment,survey}.
   * Bind the returned immutable metadata to the existing checkout snapshot/UI.
   */
  async function resolveCheckout({ storeId,requestId,items }) {
    uuid(storeId); uuid(requestId);
    if (!configured) return null;
    if (!await customerEngagementSchemaReady(pool)) unavailable();
    const launch = (await pool.query('/* engagement:resolve-launch */ SELECT * FROM mulch_engagement_launches WHERE store_id=$1 AND request_id=$2',[storeId,requestId])).rows[0];
    if (!launch) return null;
    if (launch.store_id !== storeId || !same(items,launch.items)) changed();
    const visitorRow = (await pool.query('/* engagement:visitor */ SELECT * FROM mulch_engagement_visitors WHERE store_id=$1 AND id=$2',[storeId,launch.visitor_id])).rows[0];
    if (!visitorRow || visitorRow.consent_version !== ENGAGEMENT_CONSENT_VERSION || !Number.isFinite(time(visitorRow.expires_at)) || time(visitorRow.expires_at) <= Date.now()) missing();
    const { pub } = await publication(launch.link_publication_id,storeId);
    let assigned = null;
    if (launch.assignment_id) {
      assigned = (await pool.query('/* engagement:assignment-id */ SELECT * FROM mulch_engagement_assignments WHERE store_id=$1 AND id=$2',[storeId,launch.assignment_id])).rows[0];
      if (!assigned || assigned.visitor_id !== launch.visitor_id || assigned.experiment_publication_id !== pub.dependencies.experiment) changed();
    }
    const designId = assigned?.design_publication_id ?? pub.dependencies.design;
    const design = designId ? (await publication(designId,storeId)).pub.snapshot.config : null;
    const survey = pub.dependencies.survey ? (await publication(pub.dependencies.survey,storeId)).pub : null;
    const answered = survey ? (await pool.query(`/* engagement:answer */ SELECT answer_index FROM mulch_engagement_answers
      WHERE store_id=$1 AND visitor_id=$2 AND survey_publication_id=$3`,[storeId,launch.visitor_id,survey.id])).rows[0] : null;
    if (survey?.snapshot.config.required && !answered) fail('engagement_survey_required','Answer one published survey option before continuing through this link.',409);
    return { launchId: launch.id, items: launch.items, design,
      experiment: assigned ? { assignmentId: assigned.id, variant: assigned.variant } : null,
      survey: survey ? { id: survey.id,...survey.snapshot.config,responseRecorded:!!answered } : null };
  }
  /** Trusted completion hook, DB-only: never calls provider/get/pay or modifies the
   * immutable completion queue. Missing/delayed fee proof yields recorded:false.
   * Historical publication expiry does not interrupt an already submitted order.
   */
  async function recordOutcome({ checkoutId }) {
    uuid(checkoutId);
    if (!configured || !await customerEngagementSchemaReady(pool)) return { recorded:false, reason:'schema_unavailable' };
    const checkout = (await pool.query('/* engagement:checkout */ SELECT * FROM mulch_shopper_checkouts WHERE id=$1',[checkoutId])).rows[0];
    if (!checkout) return { recorded:false, reason:'not_attributed' };
    const launch = (await pool.query('/* engagement:resolve-launch */ SELECT * FROM mulch_engagement_launches WHERE store_id=$1 AND request_id=$2',[checkout.store_id,checkout.request_id])).rows[0];
    if (!launch) return { recorded:false, reason:'not_attributed' };
    const summary = checkout.summary;
    if (checkout.provider !== 'whop' || checkout.environment !== 'production' || summary?.currency !== 'usd' || !Array.isArray(summary.items)
      || !same(summary.items.map(item => ({variantId:item.variantId,quantity:item.quantity})),launch.items) || !checkout.command_hash) return { recorded:false, reason:'checkout_mismatch' };
    const attempts = (await pool.query(`/* engagement:attempt */ SELECT * FROM mulch_fee_attempts WHERE store_id=$1 AND command_key=$2`,[checkout.store_id,`mulch-checkout-${checkoutId}`])).rows;
    const paid = attempts[0];
    if (attempts.length !== 1 || paid.status !== 'succeeded' || !paid.counted_at || !Number.isFinite(time(paid.counted_at))
      || paid.store_id !== checkout.store_id || paid.order_reference !== `mulch-checkout:${checkoutId}` || paid.request_hash !== checkout.command_hash
      || !paid.payment_id || String(paid.gross_minor) !== String(checkout.gross_minor) || String(paid.tax_minor) !== String(checkout.tax_minor)
      || paid.actual_fee_minor == null || paid.fee_minor == null || String(paid.actual_fee_minor) !== String(paid.fee_minor)
      || !/^[1-9][0-9]{0,18}$/.test(String(paid.gross_minor)) || String(paid.refunded_minor) !== '0') return { recorded:false, reason:'verified_capture_required' };
    const result = await pool.query(`/* engagement:outcome */ INSERT INTO mulch_engagement_outcomes(checkout_id,store_id,launch_id,assignment_id,attempt_id,gross_minor,currency,paid_at)
      VALUES($1,$2,$3,$4,$5,$6,'usd',$7) ON CONFLICT DO NOTHING RETURNING checkout_id`,[checkoutId,checkout.store_id,launch.id,launch.assignment_id,paid.id,String(paid.gross_minor),iso(paid.counted_at)]);
    return { recorded:true, duplicate:!result.rows.length };
  }
  async function status(session,row) {
    await owner(row,session);
    const installed = await customerEngagementSchemaReady(pool);
    if (!configured || !installed) return { sourceImplemented:true,nativeVerified:false,schemaReady:installed,configured,publications:[],surveyAnswers:[],experiments:[],message:'Customer engagement is blocked until explicit schema and dedicated capability configuration are installed.' };
    const pubs = (await pool.query('/* engagement:list */ SELECT * FROM mulch_engagement_publications WHERE store_id=$1 ORDER BY published_at DESC,id LIMIT 200',[row.id])).rows;
    const answers = (await pool.query(`/* engagement:answer-counts */ SELECT survey_publication_id,answer_index,count(*)::int AS responses
      FROM mulch_engagement_answers WHERE store_id=$1 GROUP BY survey_publication_id,answer_index`,[row.id])).rows;
    const tests = (await pool.query(`/* engagement:experiment-counts */ SELECT a.experiment_publication_id,a.variant,
      count(DISTINCT a.id)::int AS assignments,count(DISTINCT l.id)::int AS launches,count(DISTINCT o.checkout_id)::int AS verified_orders,
      count(DISTINCT a.id) FILTER (WHERE o.checkout_id IS NOT NULL)::int AS converted_assignments,
      COALESCE(sum(o.gross_minor),0)::text AS captured_gross_minor,ROUND(avg(o.gross_minor))::text AS average_order_minor
      FROM mulch_engagement_assignments a LEFT JOIN mulch_engagement_launches l ON l.store_id=a.store_id AND l.assignment_id=a.id
      LEFT JOIN mulch_engagement_outcomes o ON o.store_id=l.store_id AND o.launch_id=l.id
      WHERE a.store_id=$1 GROUP BY a.experiment_publication_id,a.variant`,[row.id])).rows;
    await owner(row,session);
    return { sourceImplemented:true,nativeVerified:false,schemaReady:true,configured:true,
      publications:pubs.map(pub => ({id:pub.id,resourceId:pub.resource_id,kind:pub.kind,version:pub.resource_version,published:pub.enabled,
        publishedAt:iso(pub.published_at),url:pub.kind==='buy-link'?`${origin}/engage/link/${pub.id}`:pub.kind==='survey'?`${origin}/engage/survey/${pub.id}`:null})),
      surveyAnswers:answers.map(row => ({surveyId:row.survey_publication_id,answerIndex:row.answer_index,responses:row.responses})),
      experiments:tests.map(row => ({experimentId:row.experiment_publication_id,variant:row.variant,assignments:row.assignments,launches:row.launches,
        verifiedOrders:row.verified_orders,capturedGrossMinor:row.captured_gross_minor,convertedAssignments:row.converted_assignments,
        averageOrderMinor:row.average_order_minor,conversion:row.assignments ? row.converted_assignments/row.assignments : null})),
      message:'Only consented assignments, collected option answers and exact verified ledger captures are counted. Gross capture is historical, not net revenue, payout availability or statistical significance.' };
  }
  async function handle(req,res,url,context = {}) {
    const pubMatch = PUBLIC.exec(url.pathname), privateMatch = PRIVATE.exec(url.pathname);
    if (!pubMatch && !privateMatch) return false;
    try {
      if (url.search) fail('invalid_input','Customer engagement accepts no query parameters.',400);
      if (privateMatch) {
        const [,storeId,resourceId,action] = privateMatch;
        if (context.row?.id !== storeId || context.session?.user?.id !== context.row?.owner_id) fail('unauthenticated','Protected engagement routes require the authenticated paid store owner context.',401);
        if (!action && req.method === 'GET') { send(res,200,await status(context.session,context.row)); return true; }
        if (!action || req.method !== 'POST') missing();
        exactOrigin(req); await ready(); uuid(resourceId);
        const body = await readBody(req);
        send(res,200,action === 'publish' ? await publish(context.session,context.row,resourceId,body) : await unpublish(context.session,context.row,resourceId,body));
        return true;
      }
      const [,family,id,action] = pubMatch;
      const allowed = family === 'links' ? action === 'visit' : ['consent','answers'].includes(action);
      if ((!action && req.method !== 'GET') || (action && (!allowed || req.method !== 'POST'))) missing();
      await ready();
      await rate(req,action ? 'write' : 'read',action ? 24 : 120);
      const { pub } = await publication(id);
      if (pub.kind !== (family === 'links' ? 'buy-link' : 'survey')) missing();
      if (!action) { send(res,200,{id:pub.id,kind:pub.kind,title:pub.snapshot.title,consentVersion:ENGAGEMENT_CONSENT_VERSION,
        ...(pub.kind === 'survey' ? pub.snapshot.config : {productId:pub.snapshot.config.productId,quantity:pub.snapshot.config.quantity}),sourceImplemented:true,nativeVerified:false}); return true; }
      exactOrigin(req);
      const body = await readBody(req);
      if (action === 'visit') send(res,200,await visit(req,res,id,body));
      else if (action === 'answers') {
        await rate(req,`answers:${id}`,12); send(res,200,await answer(req,id,body));
      } else {
        object(body,['consent'],['consent']); if (body.consent !== true) fail('engagement_consent_required','Explicit consent to anonymous survey collection is required.',403);
        const customer = await visitor(req,res,pub.store_id,true); send(res,200,{capability:customer.capability,consentVersion:ENGAGEMENT_CONSENT_VERSION});
      }
      return true;
    } catch (error) {
      // Only known application validations escape. Unknown SQL/provider failures
      // are sanitized by errorResponse; raw provider errors are wrapped earlier.
      errorResponse(res,error instanceof AppError ? error : new AppError('engagement_unavailable','Customer engagement is temporarily unavailable. No provider success is implied.',503));
      return true;
    }
  }
  return Object.freeze({ configured,handle,publish,unpublish,status,resolveCheckout,recordOutcome,schemaReady:()=>customerEngagementSchemaReady(pool) });
}
export default createCustomerEngagement;
