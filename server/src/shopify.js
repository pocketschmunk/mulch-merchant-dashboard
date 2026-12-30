import { randomUUID, createHmac } from 'node:crypto';
import { AppError, fail, uuid } from './security.js';
import { API_VERSION, SCOPES, PAID_ORDER_SCOPES, digest, opaque, validOpaque, exactShop, shopifyConfiguration, requireConfigured, validateOAuth, parseOAuth, encryptToken, decryptToken, signedWebhook } from './shopify-security.js';
import { createProvider, SHOP_QUERY, tokenPair, grantedScopes, orderHistoryAccess, verifiedTokenPair, shopIdentity, snapshot, remaining, providerFail, safeProviderError, paidOrderVariables, PAID_SCOPE_MESSAGE, ORDER_DATA_ACCESS_MESSAGE } from './shopify-provider.js';
import { paidOrderBinding, assertPaidOrderBinding } from './shopify-paid-order-access.js';
import { safeOrderIssue } from './shopper-order-contract.js';
import { filterSuppressedOrders, queuePrivacyRequest, redactCustomerOrders, purgeShopPrivacy } from './shopify-privacy.js';
import { createMerchantApps, merchantUse } from './shopify-merchant-apps.js';
import { summarizeShopifySales } from './shopify-sales.js';
import { createCustomerRefundNativeRecorder } from './customer-refunds-provider.js';
import { NATIVE_CHECKOUT_AUTHORITY_MS } from './checkout-authority-policy.js';

const iso = value => value ? new Date(value).toISOString() : null;
const safeMessages = new Set([
  'Shopify could not complete this operation. Previous completed snapshots were preserved.',
  'Shopify authorization must be renewed before syncing.',
  'The bounded Shopify sync deadline was reached. Previous completed snapshots were preserved.',
  'Shopify must grant exactly read_products and read_orders.',
  'Shopify must grant read_products and read_orders, with only optional read_all_orders.',
  PAID_SCOPE_MESSAGE,
  ORDER_DATA_ACCESS_MESSAGE,
  'Shopify did not verify the exact bound shop identity.',
  'This snapshot is bounded to 1,000 products and 1,000 orders. More records are available on Shopify.',
  'A previous sync was interrupted. Run another bounded sync.',
]);
export function createShopify({ pool, env = {}, models, transport } = {}) {
  if (!pool?.query || !pool?.connect || !models?.storeRow) throw new TypeError('A PostgreSQL pool and paid-owned store models are required.');
  const config = shopifyConfiguration(env);
  const scopes = config.scopes || SCOPES;
  const provider = createProvider(config, transport);
  const merchant = config.merchantApps ? createMerchantApps(pool, config) : null;
  async function requireAvailable() { requireConfigured(config); if (merchant) await merchant.requireReady(); }
  function activeProvider(current) { return merchant ? createProvider(merchant.appConfig(merchant.active(current)), transport) : provider; }
  function tokenUse(current, use) { return merchant ? merchantUse(merchant.active(current), use) : use; }

  function binding(session) {
    if (!session?.user?.id || !validOpaque(session.csrfToken)) fail('unauthenticated', 'Sign in to the initiating verified Mulch session.', 401);
    uuid(session.user.id);
    return { userId: session.user.id, sessionHash: digest(session.csrfToken) };
  }
  async function freshSession(client, session, lock = false) {
    const bound = binding(session);
    // Use existing durable sessions without changing auth, creating a second
    // credential, storing cookies, or making the auth object's fields authority.
    const result = await client.query(`SELECT s.id,s.expires_at FROM mulch_auth_sessions s JOIN mulch_users u ON u.id=s.user_id
      WHERE s.user_id=$1 AND s.csrf_token=$2 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
        AND u.auth_provider='email' AND u.email_verified_at IS NOT NULL${lock ? ' FOR SHARE OF s,u' : ''}`, [bound.userId, session.csrfToken]);
    if (result.rows.length !== 1 || new Date(result.rows[0].expires_at).getTime() <= Date.now()) fail('unauthenticated', 'The initiating verified Mulch session is no longer active.', 401);
    return bound;
  }
  async function tx(client, work) {
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL lock_timeout='3s'");
      await client.query("SET LOCAL statement_timeout='5s'");
      const result = await work();
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch { /* Never expose SQL/provider details. */ }
      throw error;
    }
  }
  async function locked(shop, work) {
    exactShop(shop, config);
    const client = await pool.connect(); let acquired = false;
    try {
      // A session-scoped advisory lock spans provider I/O and DB commits and
      // serializes code exchange, refresh, sync, begin and tombstone operations
      // across processes. Unique shop-domain binding makes this per-store too.
      const lock = await client.query("SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS acquired", [`mulch-shopify:${shop}`]);
      acquired = lock.rows[0]?.acquired === true;
      if (!acquired) fail('shopify_busy', 'Another Shopify operation is in progress. Try again shortly.', 503);
      return await work(client);
    } finally {
      let discard = false;
      if (acquired) {
        try { await client.query("SELECT pg_advisory_unlock(hashtextextended($1,0))", [`mulch-shopify:${shop}`]); }
        catch { discard = true; }
      }
      client.release(discard);
    }
  }
  async function connection(client, storeId) {
    if (merchant) return (await client.query(`SELECT c.*,a.client_id AS merchant_client_id,a.secret_ciphertext AS merchant_secret_ciphertext
      FROM mulch_shopify_connections c LEFT JOIN mulch_shopify_app_credentials a
      ON a.store_id=c.store_id AND a.generation=c.active_merchant_generation AND a.owner_id=c.owner_id AND a.shop_domain=c.shop_domain
      WHERE c.store_id=$1`, [storeId])).rows[0];
    return (await client.query('SELECT * FROM mulch_shopify_connections WHERE store_id=$1', [storeId])).rows[0];
  }
  async function authorized(client, session, storeId, shop, lock = false) {
    const bound = await freshSession(client, session, lock);
    const row = await models.storeRow(bound.userId, storeId, client, lock);
    if (row.owner_id !== bound.userId || row.shop_domain !== shop) fail('shopify_binding_invalid', 'Shopify authorization no longer matches the paid-owned store.', 409);
    return row;
  }
  function view(row, current, ready = config.configured) {
    const connected = Boolean(ready && (!merchant || current?.merchant_secret_ciphertext) && current?.status === 'connected' && current.access_ciphertext && current.refresh_ciphertext && new Date(current.refresh_expires_at).getTime() > Date.now());
    let actualScopes = [];
    try { actualScopes = grantedScopes(current?.scopes, scopes); }
    catch { /* Missing or out-of-policy grants imply no granted history. */ }
    const stale = current?.sync_state === 'running' && new Date(current.sync_started_at).getTime() + 30000 < Date.now();
    let status = current?.status || 'unconnected';
    if (!ready) status = 'not_configured';
    else if (current?.status === 'connected' && !connected) status = 'reauthorization_required';
    const message = stale ? 'A previous sync was interrupted. Run another bounded sync.' : safeMessages.has(current?.sync_message) ? current.sync_message : undefined;
    return { configured: ready, connected, status, shopDomain: row.shop_domain,
      ...(merchant ? { merchantApp: { ...merchant.metadata(current, ready), scopes: [...scopes] } } : {}),
      ...(current?.shop_id ? { shopId: current.shop_id } : {}), apiVersion: API_VERSION,
      ...(config.orderWriteRequested ? { orderWriteRequested: true } : {}),
      // The app configuration advertises requested scopes; top-level scopes and
      // history metadata describe only the actual saved native grant.
      scopes: actualScopes, ...orderHistoryAccess(actualScopes),
      sync: { state: stale ? 'error' : current?.sync_state || 'never', lastSyncedAt: iso(current?.last_synced_at), products: current?.product_count || 0, orders: current?.order_count || 0,
        truncated: current?.truncated === true, ...(message ? { message } : {}) } };
  }
  async function status(row) {
    // Disabled/unconfigured runtime must preserve the existing dashboard even
    // before the explicitly applied additive Shopify migration exists.
    if (!config.configured) return view(row, null);
    if (merchant && !await merchant.ready()) return view(row, null, false);
    const owned = await models.storeRow(row.owner_id, row.id);
    return view(owned, await connection(pool, row.id));
  }
  async function begin(session, row, credentials) {
    await requireAvailable();
    const bound = binding(session); const shop = exactShop(row.shop_domain, config);
    const state = opaque(); let clientId = config.clientId;
    await locked(shop, client => tx(client, async () => {
      await authorized(client, session, row.id, shop, true);
      const current = await connection(client, row.id);
      if (current && (current.owner_id !== bound.userId || current.shop_domain !== shop || current.status === 'redacted')) fail('shopify_binding_invalid', 'This Shopify identity cannot be assigned or restored by this request.', 409);
      await client.query(`INSERT INTO mulch_shopify_connections(store_id,owner_id,shop_domain) VALUES($1,$2,$3)
        ON CONFLICT(store_id) DO UPDATE SET generation=mulch_shopify_connections.generation+1,
          status=CASE WHEN mulch_shopify_connections.status='connected' THEN 'connected' ELSE 'authorization_pending' END,updated_at=now()`, [row.id, bound.userId, shop]);
      const created = await connection(client, row.id);
      if (merchant) clientId = await merchant.prepare(client, created, current, credentials, bound);
      await client.query('UPDATE mulch_shopify_oauth_states SET used_at=now() WHERE store_id=$1 AND used_at IS NULL', [row.id]);
      await client.query(`INSERT INTO mulch_shopify_oauth_states(state_hash,user_id,session_hash,store_id,shop_domain,generation,expires_at)
        VALUES($1,$2,$3,$4,$5,$6,clock_timestamp()+interval '10 minutes')`, [digest(state), bound.userId, bound.sessionHash, row.id, shop, created.generation]);
      // Only expired/used opaque binding rows are discarded; never identities.
      await client.query("DELETE FROM mulch_shopify_oauth_states WHERE store_id=$1 AND expires_at<clock_timestamp()-interval '1 day'", [row.id]);
    }));
    const url = new URL(`https://${shop}/admin/oauth/authorize`);
    url.search = new URLSearchParams({ client_id: clientId, scope: scopes.join(','), redirect_uri: config.callback, state }).toString();
    return { url: url.href, state: 'authorization_pending', ...(config.orderWriteRequested ? { orderWriteRequested: true } : {}) };
  }
  function validateCallback(url) { return merchant ? parseOAuth(url, config) : validateOAuth(url, config); }
  async function savePair(client, current, pair, shopId = current.shop_id) {
    const access = encryptToken(config.key, pair.access, current.shop_domain, current.store_id, tokenUse(current, 'access'));
    const refresh = encryptToken(config.key, pair.refresh, current.shop_domain, current.store_id, tokenUse(current, 'refresh'));
    await client.query(`UPDATE mulch_shopify_connections SET shop_id=$2,status='connected',access_ciphertext=$3,refresh_ciphertext=$4,
      access_expires_at=$5,refresh_expires_at=$6,scopes=$7,updated_at=now()${merchant ? ',active_merchant_generation=$9' : ''} WHERE store_id=$1 AND generation=$8`,
    [current.store_id, shopId, access, refresh, pair.accessExpires, pair.refreshExpires, pair.scopes, current.generation,
      ...(merchant ? [current.active_merchant_generation] : [])]);
  }
  async function disable(client, current, message) {
    await client.query(`UPDATE mulch_shopify_connections SET status='reauthorization_required',generation=generation+1,
      access_ciphertext=NULL,refresh_ciphertext=NULL,access_expires_at=NULL,refresh_expires_at=NULL,
      sync_state='error',sync_message=$2,updated_at=now() WHERE store_id=$1 AND generation=$3 AND status NOT IN ('uninstalled','redacted')`,
    [current.store_id, message, current.generation]);
    await client.query('UPDATE mulch_shopify_oauth_states SET used_at=now() WHERE store_id=$1 AND used_at IS NULL', [current.store_id]);
  }
  async function merchantCallback(req, url, session, refreshPaidAccess) {
    await requireAvailable();
    if (req.method !== 'GET') fail('shopify_callback_invalid', 'Use the signed Shopify GET callback.', 400);
    const fields = parseOAuth(url, config); const bound = binding(session);
    return locked(fields.shop, async client => {
      const state = await merchant.pending(client, { ...fields, stateHash: digest(fields.state) }, bound);
      if (!state) fail('shopify_state_invalid', 'Shopify authorization state is invalid, expired, or already used.', 400);
      let current = await connection(client, state.store_id);
      const check = async lock => {
        await authorized(client, session, state.store_id, fields.shop, lock);
        current = await connection(client, state.store_id);
        if (!current || current.owner_id !== bound.userId || current.generation !== state.generation
          || new Date(state.expires_at).getTime() <= Date.now() || ['uninstalled', 'redacted'].includes(current.status)) {
          fail('shopify_state_invalid', 'Shopify authorization was superseded, expired, or revoked.', 409);
        }
      };
      // Neither a browser-selected app ID nor a shop header selects the secret.
      // Only an unused opaque state belonging to this durable session may do so.
      let app;
      await tx(client, async () => {
        await freshSession(client, session, true);
        app = merchant.appConfig(state);
        validateOAuth(url, app);
      });
      // The HTTP route supplies this trusted billing hook; it cannot select a
      // secret or consume state. Durable paid ownership is rechecked afterward.
      if (refreshPaidAccess) await refreshPaidAccess();
      await tx(client, () => check(true));
      // Autocommit consumption happens only after HMAC + live session binding,
      // fresh paid ownership, and survives token/identity failure or rollback.
      const used = await client.query(`UPDATE mulch_shopify_oauth_states SET used_at=clock_timestamp()
        WHERE state_hash=$1 AND user_id=$2 AND session_hash=$3 AND shop_domain=$4 AND generation=$5
          AND used_at IS NULL AND expires_at>clock_timestamp() RETURNING state_hash`,
      [digest(fields.state), bound.userId, bound.sessionHash, fields.shop, state.generation]);
      if (!used.rows.length) fail('shopify_state_invalid', 'Shopify authorization state is invalid, expired, or already used.', 400);
      const appProvider = createProvider(app, transport); const deadline = Date.now() + 22000;
      try {
        await tx(client, () => check(true));
        const pair = tokenPair(await appProvider.oauth(fields.shop, { code: fields.code, expiring: '1' }, deadline), scopes);
        const identity = shopIdentity(await appProvider.read(fields.shop, pair.access, SHOP_QUERY, {}, deadline), fields.shop, scopes);
        if (current.shop_id && current.shop_id !== identity.id) providerFail('shopify_identity_invalid');
        await tx(client, async () => {
          await check(true); remaining(deadline);
          const existing = await client.query('SELECT store_id,owner_id FROM mulch_shopify_connections WHERE shop_id=$1', [identity.id]);
          if (existing.rows.some(item => item.store_id !== state.store_id || item.owner_id !== bound.userId)) fail('shopify_binding_invalid', 'This Shopify identity is already bound to another store.', 409);
          await savePair(client, { ...current, active_merchant_generation: state.generation,
            merchant_client_id: state.client_id, merchant_secret_ciphertext: state.secret_ciphertext }, verifiedTokenPair(pair, identity), identity.id);
          await merchant.retire(client, state.store_id, state.generation);
        });
        return { storeId: state.store_id };
      } catch (error) {
        await tx(client, async () => {
          await merchant.discard(client, state.store_id, state.generation);
          // Pending failures never disable an older active connection, even if
          // Shopify exchanged the code before identity/session verification failed.
          if (current && current.status !== 'connected') await disable(client, current, safeProviderError(error).message);
        });
        if (error instanceof AppError && ['unauthenticated', 'not_found', 'shopify_binding_invalid', 'shopify_state_invalid'].includes(error.code)) throw error;
        throw safeProviderError(error);
      }
    });
  }
  async function callback(req, url, session, refreshPaidAccess) {
    if (merchant) return merchantCallback(req, url, session, refreshPaidAccess);
    const fields = validateCallback(url);
    if (req.method !== 'GET') fail('shopify_callback_invalid', 'Use the signed Shopify GET callback.', 400);
    const bound = binding(session);
    // Autocommit atomic consumption survives all later rollback/provider failures.
    // A wrong session/shop cannot burn another user's state; a matching attempt
    // can never replay, even if provider exchange or entitlement checking fails.
    const used = await pool.query(`UPDATE mulch_shopify_oauth_states SET used_at=clock_timestamp()
      WHERE state_hash=$1 AND user_id=$2 AND session_hash=$3 AND shop_domain=$4
        AND used_at IS NULL AND expires_at>clock_timestamp() RETURNING *`, [digest(fields.state), bound.userId, bound.sessionHash, fields.shop]);
    const state = used.rows[0];
    if (!state) fail('shopify_state_invalid', 'Shopify authorization state is invalid, expired, or already used.', 400);
    return locked(fields.shop, async client => {
      let current = await connection(client, state.store_id);
      const check = async lock => {
        await authorized(client, session, state.store_id, fields.shop, lock);
        current = await connection(client, state.store_id);
        if (!current || current.owner_id !== bound.userId || current.generation !== state.generation || new Date(state.expires_at).getTime() <= Date.now() || current.status === 'uninstalled' || current.status === 'redacted') fail('shopify_state_invalid', 'Shopify authorization was superseded, expired, or revoked.', 409);
      };
      await tx(client, () => check(true));
      const deadline = Date.now() + 22000; let exchanged = false;
      try {
        const raw = await provider.oauth(fields.shop, { code: fields.code, expiring: '1' }, deadline);
        exchanged = true;
        const pair = tokenPair(raw, scopes);
        const identity = shopIdentity(await provider.read(fields.shop, pair.access, SHOP_QUERY, {}, deadline), fields.shop, scopes);
        if (current.shop_id && current.shop_id !== identity.id) providerFail('shopify_identity_invalid');
        await tx(client, async () => {
          await check(true); remaining(deadline);
          // Permanent provider GID uniqueness applies even to tombstones and
          // protects against cross-store/domain rebinding.
          const existing = await client.query('SELECT store_id,owner_id FROM mulch_shopify_connections WHERE shop_id=$1', [identity.id]);
          if (existing.rows.some(item => item.store_id !== state.store_id || item.owner_id !== bound.userId)) fail('shopify_binding_invalid', 'This Shopify identity is already bound to another store.', 409);
          await savePair(client, current, verifiedTokenPair(pair, identity), identity.id);
        });
        return { storeId: state.store_id };
      } catch (error) {
        if (exchanged || current?.status !== 'connected') await tx(client, () => disable(client, current, safeProviderError(error).message));
        if (error instanceof AppError && ['unauthenticated', 'not_found', 'shopify_binding_invalid', 'shopify_state_invalid'].includes(error.code)) throw error;
        throw safeProviderError(error);
      }
    });
  }
  async function accessToken(client, session, current, deadline, verification, checkoutAuthorize) {
    // Only the separate server checkout path supplies this callback. Existing
    // merchant paths still run the original durable-session authorization below.
    const checkoutCheck = async (reader, lock) => {
      if (checkoutAuthorize) { deadline = Math.min(deadline, await checkoutAuthorize(reader, lock)); remaining(deadline); }
    };
    if (checkoutAuthorize) await checkoutCheck();
    if (current.status !== 'connected' || !current.access_ciphertext || !current.refresh_ciphertext) providerFail('shopify_reauthorization_required');
    grantedScopes(current.scopes, scopes);
    if (new Date(current.refresh_expires_at).getTime() <= Date.now()) providerFail('shopify_reauthorization_required');
    if (new Date(current.access_expires_at).getTime() > Date.now() + 45000) return decryptToken(config.key, current.access_ciphertext, current.shop_domain, current.store_id, tokenUse(current, 'access'));
    const refresh = decryptToken(config.key, current.refresh_ciphertext, current.shop_domain, current.store_id, tokenUse(current, 'refresh'));
    const appProvider = activeProvider(current);
    const pair = tokenPair(await appProvider.oauth(current.shop_domain, { grant_type: 'refresh_token', refresh_token: refresh }, deadline), scopes);
    if (checkoutAuthorize) await checkoutCheck();
    const identity = shopIdentity(await appProvider.read(current.shop_domain, pair.access, SHOP_QUERY, {}, deadline), current.shop_domain, scopes);
    if (checkoutAuthorize) await checkoutCheck();
    if (identity.id !== current.shop_id) providerFail('shopify_identity_invalid');
    const verifiedPair = verifiedTokenPair(pair, identity);
    await tx(client, async () => {
      if (checkoutAuthorize) await checkoutCheck(client, true);
      else await authorized(client, session, current.store_id, current.shop_domain, true);
      const latest = await connection(client, current.store_id);
      if (latest.status !== 'connected' || latest.generation !== current.generation) providerFail('shopify_reauthorization_required');
      remaining(deadline); await savePair(client, current, verifiedPair);
      if (checkoutAuthorize) await checkoutCheck(client, true);
    });
    current.scopes = verifiedPair.scopes;
    if (checkoutAuthorize) await checkoutCheck();
    if (verification) verification.identity = identity;
    return pair.access;
  }
  async function withVerifiedOwnership(session, row, work) {
    await requireAvailable();
    if (typeof work !== 'function') throw new TypeError('A bounded ownership operation is required.');
    const shop = exactShop(row.shop_domain, config); const deadline = Date.now() + 24000;
    return locked(shop, async client => {
      await tx(client, () => authorized(client, session, row.id, shop, true));
      const current = await connection(client, row.id);
      if (!current || current.owner_id !== session.user.id || current.shop_domain !== shop || current.status !== 'connected') providerFail('shopify_reauthorization_required');
      const verification = {};
      const token = await accessToken(client, session, current, deadline, verification);
      const identity = verification.identity || shopIdentity(await activeProvider(current).read(shop, token, SHOP_QUERY, {}, deadline), shop, scopes);
      if (identity.id !== current.shop_id) providerFail('shopify_identity_invalid');
      await tx(client, async () => {
        await authorized(client, session, row.id, shop, true);
        const latest = await connection(client, row.id);
        if (latest.status !== 'connected' || latest.generation !== current.generation) providerFail('shopify_reauthorization_required');
        remaining(deadline);
      });
      // Caller receives only exact verified identity and the shared deadline.
      // It may perform bounded I/O here, never inside a database transaction.
      const result = await work({ shop, shopId: identity.id, deadline });
      await tx(client, async () => { await authorized(client, session, row.id, shop, true); remaining(deadline); });
      return result;
    });
  }
  /** Server-only shopper operation; no session synthesis and no native writes.
   * The trusted authority callback resolves the same durable owner/store on
   * every check. Tokens, merchant app credentials and refresh material remain
   * confined to this function and never become callback arguments/results.
   */
  async function withCheckoutOwnership(row, authorize, work) {
    row = Object.freeze({ ...row });
    await requireAvailable();
    if (typeof authorize !== 'function' || typeof work !== 'function') throw new TypeError('Trusted checkout authorization and bounded work are required.');
    uuid(row?.id); uuid(row?.owner_id);
    const shop = exactShop(row.shop_domain, config);
    let deadline = Date.now() + NATIVE_CHECKOUT_AUTHORITY_MS;
    return locked(shop, async client => {
      let current;
      const assertConnection = latest => {
        if (!latest || latest.store_id !== row.id || latest.owner_id !== row.owner_id || latest.shop_domain !== shop
          || latest.status !== 'connected' || !/^gid:\/\/shopify\/Shop\/[1-9][0-9]*$/.test(latest.shop_id || '')
          || !latest.access_ciphertext || !latest.refresh_ciphertext
          || !Number.isFinite(new Date(latest.refresh_expires_at).getTime()) || new Date(latest.refresh_expires_at).getTime() <= Date.now()) {
          providerFail('shopify_reauthorization_required');
        }
        grantedScopes(latest.scopes, scopes);
        if (merchant) merchant.active(latest);
        if (current && (latest.generation !== current.generation || latest.shop_id !== current.shop_id
          || latest.active_merchant_generation !== current.active_merchant_generation
          || latest.merchant_client_id !== current.merchant_client_id
          || latest.merchant_secret_ciphertext !== current.merchant_secret_ciphertext)) providerFail('shopify_reauthorization_required');
      };
      const check = async (reader = client, lock = false) => {
        remaining(deadline);
        let trusted, owned, latest;
        if (lock) {
          trusted = await authorize();
          owned = await models.storeRow(row.owner_id, row.id, reader, true);
          latest = await connection(reader, row.id);
        } else {
          [trusted, owned, latest] = await Promise.all([
            authorize(),
            models.storeRow(row.owner_id, row.id, reader, false),
            connection(reader, row.id),
          ]);
        }
        const fresh = trusted?.row;
        if (!fresh || trusted.user?.id !== row.owner_id || fresh.id !== row.id || fresh.owner_id !== row.owner_id
          || fresh.shop_domain !== shop || fresh.consent !== true || !Number.isFinite(trusted.deadline)) {
          fail('shopify_binding_invalid', 'Shopify authorization no longer matches the paid-owned store.', 409);
        }
        deadline = Math.min(deadline, trusted.deadline); remaining(deadline);
        if (owned.id !== row.id || owned.owner_id !== row.owner_id || owned.shop_domain !== shop || owned.consent !== true) {
          fail('shopify_binding_invalid', 'Shopify authorization no longer matches the paid-owned store.', 409);
        }
        assertConnection(latest); remaining(deadline);
        return latest;
      };
      current = await check();
      const verification = {};
      const refreshAuthorize = async (reader, lock) => { await check(reader, lock); return deadline; };
      const token = await accessToken(client, null, current, deadline, verification, refreshAuthorize);
      const appProvider = activeProvider(current);
      let identity = verification.identity;
      if (!identity) {
        await check();
        identity = shopIdentity(await appProvider.read(shop, token, SHOP_QUERY, {}, deadline), shop, scopes);
      }
      await check();
      if (identity.id !== current.shop_id) providerFail('shopify_identity_invalid');
      let active = true, reads = 0;
      const read = async (query, variables = {}) => {
        if (!active) providerFail('shopify_sync_deadline');
        // A GraphQL query operation cannot mutate native objects. Explicitly
        // disallow mixed/mutation/subscription documents and bound both input
        // size and the number of reads in addition to provider cost/time caps.
        if (typeof query !== 'string' || query.length > 20000 || !/^\s*query\b/.test(query)
          || /\b(?:mutation|subscription)\b/i.test(query) || !variables || Object.getPrototypeOf(variables) !== Object.prototype
          || ++reads > 16) fail('shopify_checkout_read_invalid', 'Use a bounded server-only Shopify query.', 400);
        let copied;
        try {
          const encoded = JSON.stringify(variables);
          if (encoded.length > 32768) throw new Error();
          copied = JSON.parse(encoded);
        } catch { fail('shopify_checkout_read_invalid', 'Use bounded Shopify query variables.', 400); }
        await check();
        if (!active) providerFail('shopify_sync_deadline');
        const data = await appProvider.read(shop, token, query, copied, deadline);
        await check();
        if (!active) providerFail('shopify_sync_deadline');
        return data;
      };
      try {
        const result = await work(Object.freeze({ shop, shopId: identity.id, deadline, read }));
        await check();
        return result;
      } finally { active = false; }
    });
  }
  /** Internal server capability, never a merchant/browser authorization route.
   * Orchestrator MUST durably record write_started before invoking createOrder.
   * This layer persists no order outcome and never retries an order mutation.
   */
  async function withPaidOrderOwnership(value, work) {
    await requireAvailable();
    if (config.orderWriteRequested !== true) fail('shopify_order_write_disabled', 'Shopify paid-order writes require explicit configuration and owner authorization.', 409);
    if (typeof work !== 'function') throw new TypeError('A bounded paid-order operation is required.');
    const bound = paidOrderBinding(value);
    const shop = exactShop(bound.shopDomain, config), deadline = Date.now() + 24000;
    return locked(shop, async client => {
      let current, active = true, reads = 0, mutationUsed = false;
      const live = () => { if (!active) providerFail('shopify_sync_deadline'); remaining(deadline); };
      const check = async (reader = client) => {
        live();
        await assertPaidOrderBinding(reader, bound);
        const latest = await connection(reader, bound.storeId);
        if (!latest || latest.store_id !== bound.storeId || latest.owner_id !== bound.ownerId || latest.shop_domain !== shop
          || latest.shop_id !== bound.shopId || latest.status !== 'connected' || !latest.access_ciphertext || !latest.refresh_ciphertext
          || !Number.isFinite(new Date(latest.refresh_expires_at).getTime()) || new Date(latest.refresh_expires_at).getTime() <= Date.now()) {
          providerFail('shopify_reauthorization_required');
        }
        grantedScopes(latest.scopes, PAID_ORDER_SCOPES);
        if (merchant) merchant.active(latest);
        if (current && (latest.generation !== current.generation || latest.active_merchant_generation !== current.active_merchant_generation
          || latest.merchant_client_id !== current.merchant_client_id || latest.merchant_secret_ciphertext !== current.merchant_secret_ciphertext)) {
          providerFail('shopify_reauthorization_required');
        }
        live(); return latest;
      };
      try {
        current = await check();
        const verification = {};
        const token = await accessToken(client, null, current, deadline, verification, async reader => { await check(reader); return deadline; });
        await check();
        const appProvider = activeProvider(current);
        const identity = verification.identity || shopIdentity(await appProvider.read(shop, token, SHOP_QUERY, {}, deadline), shop, PAID_ORDER_SCOPES);
        if (identity.id !== bound.shopId) providerFail('shopify_identity_invalid');
        await check();
        const read = async (query, variables = {}) => {
          live();
          if (typeof query !== 'string' || query.length > 20000 || !/^\s*query\b/.test(query)
            || /\b(?:mutation|subscription)\b/i.test(query) || !variables || Object.getPrototypeOf(variables) !== Object.prototype
            || ++reads > 16) fail('shopify_checkout_read_invalid', 'Use a bounded server-only Shopify query.', 400);
          let copied;
          try { const encoded = JSON.stringify(variables); if (encoded.length > 32768) throw new Error(); copied = JSON.parse(encoded); }
          catch { fail('shopify_checkout_read_invalid', 'Use bounded Shopify query variables.', 400); }
          await check(); live();
          const result = await appProvider.read(shop, token, query, copied, deadline);
          await check(); live(); return result;
        };
        const createOrder = async variables => {
          live();
          if (mutationUsed) fail('shopify_order_write_used', 'Only one Shopify order creation is permitted in this operation. Reconcile the original order reference.', 409);
          const copied = paidOrderVariables(variables);
          mutationUsed = true; // Reserve before any await, including concurrent calls.
          // The caller marks write_started durably BEFORE calling this method.
          // No transaction spans native I/O; existing per-shop lock stays held.
          await check(); live();
          return appProvider.createOrder(shop, token, copied, deadline);
        };
        const recordExternalRefund = async command => {
          live();
          if (mutationUsed) fail('shopify_order_write_used', 'Only one native financial recording is permitted. Reconcile its original reference.', 409);
          mutationUsed = true;
          await check(); live();
          return createCustomerRefundNativeRecorder({ shop, accessToken: token, deadline, checkOwnership: check }).recordExternalRefund(command);
        };
        const result = await work(Object.freeze({ shop, shopId: identity.id, deadline, read, createOrder, recordExternalRefund }));
        // Do not turn a definite created order into an unknown outcome merely
        // because ownership changes after Shopify has already returned success.
        if (!mutationUsed) await check();
        return result;
      } catch (error) {
        const issue = safeOrderIssue(error);
        if (issue) throw issue;
        if (error instanceof AppError) throw error;
        console.warn(JSON.stringify({ event: 'mulch_shopify_paid_order_unexpected_error',
          name: typeof error?.name === 'string' ? error.name : null,
          code: typeof error?.code === 'string' ? error.code : null,
          frame: typeof error?.stack === 'string' ? error.stack.split('\n')[1]?.trim()?.slice(0, 140) : null }));
        throw safeProviderError(error);
      } finally { active = false; }
    });
  }
  async function sync(session, row, minimumIntervalMs = 0) {
    await requireAvailable(); const shop = exactShop(row.shop_domain, config); const startedAt = Date.now();
    return locked(shop, async client => {
      await tx(client, () => authorized(client, session, row.id, shop, true));
      const current = await connection(client, row.id);
      if (!current || current.owner_id !== session.user.id || current.shop_domain !== shop || current.status !== 'connected') providerFail('shopify_reauthorization_required');
      // Dashboard freshness must not initiate historical ingestion or replace a
      // manually selected historical snapshot with a recent-only one. Owners
      // explicitly choose Settings Sync now for this bounded historical read.
      if (minimumIntervalMs > 0 && orderHistoryAccess(current.scopes).orderWindowDays === null) return view(row, current);
      const age = Date.now() - new Date(current.last_synced_at).getTime();
      // Only the internal dashboard refresh chooses a minimum interval. This
      // cache check is inside the same lock and AFTER real paid/session checks.
      // Explicit Settings sync retains its existing unconditional behavior.
      if (minimumIntervalMs > 0 && current.last_synced_at && age >= 0 && age < minimumIntervalMs
        && ['completed', 'partial'].includes(current.sync_state) && view(row, current).connected
        && new Date(current.access_expires_at).getTime() > Date.now() + 45000) return view(row, current);
      const deadline = startedAt + 24000;
      await client.query("UPDATE mulch_shopify_connections SET sync_state='running',sync_started_at=clock_timestamp(),sync_message=NULL,updated_at=now() WHERE store_id=$1", [row.id]);
      try {
        const token = await accessToken(client, session, current, deadline);
        const appProvider = activeProvider(current);
        const identity = shopIdentity(await appProvider.read(shop, token, SHOP_QUERY, {}, deadline), shop, scopes);
        if (identity.id !== current.shop_id) providerFail('shopify_identity_invalid');
        const verifiedScopes = verifiedTokenPair({ scopes: current.scopes }, identity).scopes;
        if (current.scopes.includes('read_all_orders') && !verifiedScopes.includes('read_all_orders')) {
          await tx(client, async () => {
            await authorized(client, session, row.id, shop, true); remaining(deadline);
            await client.query("UPDATE mulch_shopify_connections SET scopes=$2,updated_at=now() WHERE store_id=$1 AND generation=$3 AND status='connected'", [row.id, verifiedScopes, current.generation]);
          });
        }
        current.scopes = verifiedScopes;
        const products = await snapshot(appProvider, current, token, 'products', deadline, startedAt);
        const orders = await snapshot(appProvider, current, token, 'orders', deadline, startedAt);
        const truncated = products.truncated || orders.truncated; const snapshotId = randomUUID();
        await tx(client, async () => {
          await authorized(client, session, row.id, shop, true);
          const latest = await connection(client, row.id);
          if (latest.status !== 'connected' || latest.generation !== current.generation) providerFail('shopify_reauthorization_required');
          remaining(deadline);
          // The same shop lock spans begin/exchange/refresh/sync/privacy. Filter
          // under that lock and inside publication, never after exposing rows.
          const visibleOrders = await filterSuppressedOrders(client, config, latest, orders.records);
          for (const [kind, records] of [['products', products.records], ['orders', orders.records]]) {
            // Record JSON is a constructed whitelist, never the provider body.
            const visible = kind === 'orders' ? visibleOrders : records;
            if (visible.length) await client.query(`INSERT INTO mulch_shopify_${kind}(store_id,snapshot_id,id,data)
              SELECT $1,$2,item->>'id',item FROM jsonb_array_elements($3::jsonb) item`, [row.id, snapshotId, JSON.stringify(visible)]);
          }
          await client.query(`UPDATE mulch_shopify_connections SET snapshot_id=$2,sync_state=$3,last_synced_at=clock_timestamp(),product_count=$4,order_count=$5,
            truncated=$6,sync_message=$7,updated_at=now() WHERE store_id=$1`, [row.id, snapshotId, truncated ? 'partial' : 'completed', products.records.length, visibleOrders.length, truncated,
            truncated ? 'This snapshot is bounded to 1,000 products and 1,000 orders. More records are available on Shopify.' : null]);
          for (const kind of ['products', 'orders']) await client.query(`DELETE FROM mulch_shopify_${kind} WHERE store_id=$1 AND snapshot_id<>$2`, [row.id, snapshotId]);
          remaining(deadline);
        });
      } catch (error) {
        const sanitized = safeProviderError(error);
        await tx(client, async () => {
          if (['shopify_reauthorization_required', 'shopify_scope_invalid', 'shopify_identity_invalid'].includes(sanitized.code)) await disable(client, current, sanitized.message);
          else await client.query(`UPDATE mulch_shopify_connections SET sync_state='error',sync_message=$2,updated_at=now()
            WHERE store_id=$1 AND generation=$3 AND status='connected'`, [row.id, sanitized.message, current.generation]);
        });
        if (error instanceof AppError && ['not_found', 'unauthenticated'].includes(error.code)) throw error;
        // Expected bounded provider failures return honest status with the last
        // completed/partial snapshot preserved; no fabricated counts/success.
      }
      await models.storeRow(row.owner_id, row.id, client);
      return view(row, await connection(client, row.id));
    });
  }
  async function list(row, kind) {
    await requireAvailable();
    const owned = await models.storeRow(row.owner_id, row.id);
    // One SQL statement pins the published snapshot pointer and records, so a
    // concurrent replacement cannot pair new metadata with deleted old rows.
    const result = await pool.query(`SELECT c.*,COALESCE((SELECT jsonb_agg(p.data ORDER BY p.id)
      FROM mulch_shopify_${kind} p WHERE p.store_id=c.store_id AND p.snapshot_id=c.snapshot_id),'[]'::jsonb) AS items
      ${merchant ? ',a.client_id AS merchant_client_id,a.secret_ciphertext AS merchant_secret_ciphertext' : ''}
      FROM mulch_shopify_connections c ${merchant ? 'LEFT JOIN mulch_shopify_app_credentials a ON a.store_id=c.store_id AND a.generation=c.active_merchant_generation AND a.owner_id=c.owner_id AND a.shop_domain=c.shop_domain' : ''} WHERE c.store_id=$1`, [row.id]);
    const current = result.rows[0];
    const metadata = view(owned, current);
    return { ...metadata, items: config.configured && current?.status !== 'redacted' ? current?.items || [] : [] };
  }
  async function webhook(req) {
    if (req.method !== 'POST') fail('method_not_allowed', 'Use POST for Shopify webhooks.', 405);
    if (merchant) {
      await requireAvailable();
      const shop = exactShop(req.headers['x-shopify-shop-domain'], config);
      return locked(shop, async client => {
        const identity = (await client.query('SELECT store_id FROM mulch_shopify_connections WHERE shop_domain=$1', [shop])).rows[0];
        const current = identity ? await connection(client, identity.store_id) : null;
        if (!current?.merchant_client_id || !current.active_merchant_generation) fail('shopify_webhook_invalid', 'No active app can verify this Shopify webhook.', 401);
        const webhookBinding = [current.owner_id, current.store_id, current.merchant_client_id, current.active_merchant_generation];
        let app;
        if (current.merchant_secret_ciphertext) app = merchant.appConfig(merchant.active(current));
        else if (current.status === 'redacted') {
          const receipt = (await client.query(`SELECT event_hash FROM mulch_shopify_webhook_receipts
            WHERE webhook_id=$1 AND shop_domain=$2 AND topic=$3`, [req.headers['x-shopify-webhook-id'], shop, req.headers['x-shopify-topic']])).rows[0];
          if (receipt) app = { ...config, redactedReplayHash: receipt.event_hash };
        }
        if (!app) fail('shopify_webhook_invalid', 'No active app can verify this Shopify webhook.', 401);
        // Never try pending/retired secrets. An old app's uninstall must not
        // revoke a successfully promoted newer app. Uninstall retains the active
        // identity/secret for delayed signed privacy requests, not token access.
        const event = await signedWebhook(req, { ...app, webhookBinding });
        return handleWebhook(client, event);
      });
    }
    const event = await signedWebhook(req, config);
    return locked(event.shop, client => handleWebhook(client, event));
  }
  async function handleWebhook(client, event) {
    const eventHash = merchant ? event.receiptHash : createHmac('sha256', config.key).update(JSON.stringify(['mulch-shopify:privacy-receipt:v1', event.shop, event.shopId, event.topic, event.requestId || null, event.orderIds || []])).digest('hex');
    const deadline = Date.now() + 3500;
    return tx(client, async () => {
      const bound = (await client.query('SELECT * FROM mulch_shopify_connections WHERE shop_domain=$1 FOR UPDATE', [event.shop])).rows[0];
      if (bound?.shop_id && bound.shop_id !== event.shopId) fail('shopify_webhook_invalid', 'Webhook shop identity does not match the permanent tenant binding.', 401);
      const duplicate = await client.query('SELECT shop_domain,topic,event_hash FROM mulch_shopify_webhook_receipts WHERE webhook_id=$1', [event.id]);
      if (duplicate.rows[0]) {
        if (duplicate.rows[0].shop_domain !== event.shop || duplicate.rows[0].topic !== event.topic || duplicate.rows[0].event_hash !== eventHash) fail('shopify_webhook_invalid', 'Conflicting Shopify webhook delivery identifier.', 400);
        return { acknowledged: true, duplicate: true };
      }
      await client.query('INSERT INTO mulch_shopify_webhook_receipts(webhook_id,shop_domain,topic,event_hash) VALUES($1,$2,$3,$4)', [event.id, event.shop, event.topic, eventHash]);
      const pendingPrivacyAction = event.topic === 'customers/data_request' ? await queuePrivacyRequest(client, config, event, bound) : false;
      if (event.topic === 'customers/redact') await redactCustomerOrders(client, config, event, bound, deadline);
      if (event.topic === 'shop/redact') await purgeShopPrivacy(client, event);
      if (['app/uninstalled', 'shop/redact'].includes(event.topic)) {
        const current = bound;
        if (current) {
          await client.query(`UPDATE mulch_shopify_connections SET status=$2,generation=generation+1,access_ciphertext=NULL,refresh_ciphertext=NULL,
            access_expires_at=NULL,refresh_expires_at=NULL,scopes='{}',snapshot_id=NULL,sync_state='never',sync_started_at=NULL,last_synced_at=NULL,
            product_count=0,order_count=0,truncated=false,sync_message=NULL,updated_at=now() WHERE store_id=$1`,
          [current.store_id, event.topic === 'shop/redact' || current.status === 'redacted' ? 'redacted' : 'uninstalled']);
          // Purge uninstall snapshots as well: revoked connection data is never
          // presented as fresh. Redaction keeps only permanent tenant identity.
          for (const kind of ['products', 'orders']) await client.query(`DELETE FROM mulch_shopify_${kind} WHERE store_id=$1`, [current.store_id]);
          await client.query('DELETE FROM mulch_shopify_oauth_states WHERE store_id=$1', [current.store_id]);
          if (merchant) {
            if (event.topic === 'shop/redact') await merchant.redact(client, current.store_id);
            else await merchant.retire(client, current.store_id, current.active_merchant_generation);
          }
        }
      }
      return { acknowledged: true, duplicate: false, ...(event.topic.startsWith('customers/') ? {
        directCustomerIdentifiersCollected: false,
        ...(pendingPrivacyAction ? { privacyState: 'pending_operator_action' } : {}),
      } : {}) };
    });
  }
  return Object.freeze({ configured: config.configured, begin, validateCallback, callback, status, sync, withVerifiedOwnership, withCheckoutOwnership, withPaidOrderOwnership,
    products: row => list(row, 'products'), orders: row => list(row, 'orders'),
    sales: async row => summarizeShopifySales(await list(row, 'orders'), row.id),
    refreshSales: (session, row) => sync(session, row, 60000), webhook });
}
