import { randomUUID, createHmac } from 'node:crypto';
import { AppError, fail, uuid } from './security.js';
import { API_VERSION, SCOPES, digest, opaque, validOpaque, exactShop, shopifyConfiguration, requireConfigured, validateOAuth, encryptToken, decryptToken, signedWebhook } from './shopify-security.js';
import { createProvider, SHOP_QUERY, tokenPair, shopIdentity, snapshot, remaining, providerFail, safeProviderError } from './shopify-provider.js';
import { filterSuppressedOrders, queuePrivacyRequest, redactCustomerOrders, purgeShopPrivacy } from './shopify-privacy.js';
import { redactSandboxCartData } from './sandbox-cart-privacy.js';

const iso = value => value ? new Date(value).toISOString() : null;
const safeMessages = new Set([
  'Shopify could not complete this operation. Previous completed snapshots were preserved.',
  'Shopify authorization must be renewed before syncing.',
  'The bounded Shopify sync deadline was reached. Previous completed snapshots were preserved.',
  'Shopify must grant exactly read_products and read_orders.',
  'Shopify did not verify the exact bound shop identity.',
  'This snapshot is bounded to 1,000 products and 1,000 orders. More records are available on Shopify.',
  'A previous sync was interrupted. Run another bounded sync.',
]);
export function createShopify({ pool, env = {}, models, transport } = {}) {
  if (!pool?.query || !pool?.connect || !models?.storeRow) throw new TypeError('A PostgreSQL pool and paid-owned store models are required.');
  const config = shopifyConfiguration(env);
  const provider = createProvider(config, transport);
  const allowedScopes = [...SCOPES, ...(config.sandboxOrderWrites ? ['write_orders'] : []), ...(config.sandboxOrderWrites && config.sandboxCartQuotes ? ['write_draft_orders'] : [])];
  const identityOf = (data, shop) => shopIdentity(data, shop, config.sandboxOrderWrites, config.sandboxCartQuotes);
  const pairOf = raw => tokenPair(raw, config.sandboxOrderWrites, config.sandboxCartQuotes);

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
    exactShop(shop);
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
    return (await client.query('SELECT * FROM mulch_shopify_connections WHERE store_id=$1', [storeId])).rows[0];
  }
  async function authorized(client, session, storeId, shop, lock = false) {
    const bound = await freshSession(client, session, lock);
    const row = await models.storeRow(bound.userId, storeId, client, lock);
    if (row.owner_id !== bound.userId || row.shop_domain !== shop) fail('shopify_binding_invalid', 'Shopify authorization no longer matches the paid-owned store.', 409);
    return row;
  }
  function view(row, current) {
    const connected = Boolean(config.configured && current?.status === 'connected' && current.access_ciphertext && current.refresh_ciphertext && new Date(current.refresh_expires_at).getTime() > Date.now());
    const stale = current?.sync_state === 'running' && new Date(current.sync_started_at).getTime() + 30000 < Date.now();
    let status = current?.status || 'unconnected';
    if (!config.configured) status = 'not_configured';
    else if (current?.status === 'connected' && !connected) status = 'reauthorization_required';
    const message = stale ? 'A previous sync was interrupted. Run another bounded sync.' : safeMessages.has(current?.sync_message) ? current.sync_message : undefined;
    return { configured: config.configured, connected, status, shopDomain: row.shop_domain,
      ...(current?.shop_id ? { shopId: current.shop_id } : {}), apiVersion: API_VERSION,
      scopes: current?.scopes?.length ? current.scopes.filter(scope => allowedScopes.includes(scope)) : [...SCOPES], orderWindowDays: 60,
      sync: { state: stale ? 'error' : current?.sync_state || 'never', lastSyncedAt: iso(current?.last_synced_at), products: current?.product_count || 0, orders: current?.order_count || 0,
        truncated: current?.truncated === true, ...(message ? { message } : {}) } };
  }
  async function status(row) {
    // Disabled/unconfigured runtime must preserve the existing dashboard even
    // before the explicitly applied additive Shopify migration exists.
    if (!config.configured) return view(row, null);
    const owned = await models.storeRow(row.owner_id, row.id);
    return view(owned, await connection(pool, row.id));
  }
  async function begin(session, row) {
    requireConfigured(config);
    const bound = binding(session); const shop = exactShop(row.shop_domain);
    const state = opaque();
    await locked(shop, client => tx(client, async () => {
      await authorized(client, session, row.id, shop, true);
      const current = await connection(client, row.id);
      if (current && (current.owner_id !== bound.userId || current.shop_domain !== shop || current.status === 'redacted')) fail('shopify_binding_invalid', 'This Shopify identity cannot be assigned or restored by this request.', 409);
      await client.query(`INSERT INTO mulch_shopify_connections(store_id,owner_id,shop_domain) VALUES($1,$2,$3)
        ON CONFLICT(store_id) DO UPDATE SET generation=mulch_shopify_connections.generation+1,
          status=CASE WHEN mulch_shopify_connections.status='connected' THEN 'connected' ELSE 'authorization_pending' END,updated_at=now()`, [row.id, bound.userId, shop]);
      const created = await connection(client, row.id);
      await client.query('UPDATE mulch_shopify_oauth_states SET used_at=now() WHERE store_id=$1 AND used_at IS NULL', [row.id]);
      await client.query(`INSERT INTO mulch_shopify_oauth_states(state_hash,user_id,session_hash,store_id,shop_domain,generation,expires_at)
        VALUES($1,$2,$3,$4,$5,$6,clock_timestamp()+interval '10 minutes')`, [digest(state), bound.userId, bound.sessionHash, row.id, shop, created.generation]);
      // Only expired/used opaque binding rows are discarded; never identities.
      await client.query("DELETE FROM mulch_shopify_oauth_states WHERE store_id=$1 AND expires_at<clock_timestamp()-interval '1 day'", [row.id]);
    }));
    const url = new URL(`https://${shop}/admin/oauth/authorize`);
    url.search = new URLSearchParams({ client_id: config.clientId, scope: allowedScopes.join(','), redirect_uri: config.callback, state }).toString();
    return { url: url.href, state: 'authorization_pending' };
  }
  function validateCallback(url) { return validateOAuth(url, config); }
  async function savePair(client, current, pair, shopId = current.shop_id) {
    const access = encryptToken(config.key, pair.access, current.shop_domain, current.store_id, 'access');
    const refresh = encryptToken(config.key, pair.refresh, current.shop_domain, current.store_id, 'refresh');
    await client.query(`UPDATE mulch_shopify_connections SET shop_id=$2,status='connected',access_ciphertext=$3,refresh_ciphertext=$4,
      access_expires_at=$5,refresh_expires_at=$6,scopes=$7,updated_at=now() WHERE store_id=$1 AND generation=$8`,
    [current.store_id, shopId, access, refresh, pair.accessExpires, pair.refreshExpires, pair.scopes, current.generation]);
  }
  async function disable(client, current, message) {
    await client.query(`UPDATE mulch_shopify_connections SET status='reauthorization_required',generation=generation+1,
      access_ciphertext=NULL,refresh_ciphertext=NULL,access_expires_at=NULL,refresh_expires_at=NULL,
      sync_state='error',sync_message=$2,updated_at=now() WHERE store_id=$1 AND generation=$3 AND status NOT IN ('uninstalled','redacted')`,
    [current.store_id, message, current.generation]);
    await client.query('UPDATE mulch_shopify_oauth_states SET used_at=now() WHERE store_id=$1 AND used_at IS NULL', [current.store_id]);
  }
  async function callback(req, url, session) {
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
        const pair = pairOf(raw);
        const identity = identityOf(await provider.read(fields.shop, pair.access, SHOP_QUERY, {}, deadline), fields.shop);
        if (current.shop_id && current.shop_id !== identity.id) providerFail('shopify_identity_invalid');
        await tx(client, async () => {
          await check(true); remaining(deadline);
          // Permanent provider GID uniqueness applies even to tombstones and
          // protects against cross-store/domain rebinding.
          const existing = await client.query('SELECT store_id,owner_id FROM mulch_shopify_connections WHERE shop_id=$1', [identity.id]);
          if (existing.rows.some(item => item.store_id !== state.store_id || item.owner_id !== bound.userId)) fail('shopify_binding_invalid', 'This Shopify identity is already bound to another store.', 409);
          await savePair(client, current, pair, identity.id);
        });
        return { storeId: state.store_id };
      } catch (error) {
        if (exchanged || current?.status !== 'connected') await tx(client, () => disable(client, current, safeProviderError(error).message));
        if (error instanceof AppError && ['unauthenticated', 'not_found', 'shopify_binding_invalid', 'shopify_state_invalid'].includes(error.code)) throw error;
        throw safeProviderError(error);
      }
    });
  }
  async function accessToken(client, session, current, deadline) {
    if (current.status !== 'connected' || !current.access_ciphertext || !current.refresh_ciphertext) providerFail('shopify_reauthorization_required');
    if (new Date(current.refresh_expires_at).getTime() <= Date.now()) providerFail('shopify_reauthorization_required');
    if (new Date(current.access_expires_at).getTime() > Date.now() + 45000) return decryptToken(config.key, current.access_ciphertext, current.shop_domain, current.store_id, 'access');
    const refresh = decryptToken(config.key, current.refresh_ciphertext, current.shop_domain, current.store_id, 'refresh');
    const pair = pairOf(await provider.oauth(current.shop_domain, { grant_type: 'refresh_token', refresh_token: refresh }, deadline));
    const identity = identityOf(await provider.read(current.shop_domain, pair.access, SHOP_QUERY, {}, deadline), current.shop_domain);
    if (identity.id !== current.shop_id) providerFail('shopify_identity_invalid');
    await tx(client, async () => {
      if (session) await authorized(client, session, current.store_id, current.shop_domain, true);
      else await models.storeRow(current.owner_id, current.store_id, client, true);
      const latest = await connection(client, current.store_id);
      if (latest.status !== 'connected' || latest.generation !== current.generation) providerFail('shopify_reauthorization_required');
      remaining(deadline); await savePair(client, current, pair);
    });
    return pair.access;
  }
  async function withSandboxOrderAccess(row, work) {
    requireConfigured(config);
    if (!config.sandboxOrderWrites || row.shop_domain !== 'mulch-integration-test.myshopify.com') fail('sandbox_order_write_disabled', 'Shopify test-order writes are disabled.', 409);
    return locked(row.shop_domain, async client => {
      await tx(client, () => models.storeRow(row.owner_id, row.id, client, true));
      const current = await connection(client, row.id);
      if (!current || current.owner_id !== row.owner_id || current.shop_id !== 'gid://shopify/Shop/84411351291' || current.shop_domain !== row.shop_domain) fail('sandbox_shop_invalid', 'The exact development-store identity is required.', 409);
      const deadline = Date.now() + 23000;
      const token = await accessToken(client, null, current, deadline);
      const identity = identityOf(await provider.read(row.shop_domain, token, SHOP_QUERY, {}, deadline), row.shop_domain);
      if (identity.id !== current.shop_id || !identity.scopes.includes('write_orders')) fail('sandbox_write_scope_required', 'Approve write_orders on the Shopify test store, then reconnect Shopify.', 409);
      // No token leaves the server or this finite locked callback. Re-check the
      // purchased binding immediately before allowing any provider operation.
      await models.storeRow(row.owner_id, row.id, client);
      return work({ shop: row.shop_domain, shopId: current.shop_id, token, deadline });
    });
  }
  async function withSandboxCartAccess(row, work, { quote = false } = {}) {
    requireConfigured(config);
    if (!config.sandboxOrderWrites || !config.sandboxCartQuotes || row.shop_domain !== 'mulch-integration-test.myshopify.com') fail('sandbox_cart_disabled', 'The real-cart sandbox is disabled.', 409);
    return locked(row.shop_domain, async client => {
      await tx(client, () => models.storeRow(row.owner_id, row.id, client, true));
      const current = await connection(client, row.id);
      if (!current || current.owner_id !== row.owner_id || current.shop_id !== 'gid://shopify/Shop/84411351291' || current.shop_domain !== row.shop_domain) fail('sandbox_shop_invalid', 'The exact development-store identity is required.', 409);
      const deadline = Date.now() + 30000;
      const token = await accessToken(client, null, current, deadline);
      const identity = identityOf(await provider.read(row.shop_domain, token, SHOP_QUERY, {}, deadline), row.shop_domain);
      if (identity.id !== current.shop_id) fail('sandbox_shop_invalid', 'The exact development-store identity is required.', 409);
      if (quote && (!identity.scopes.includes('write_draft_orders') || !identity.scopes.includes('write_orders'))) fail('sandbox_cart_scope_required', 'Approve write_draft_orders on the Shopify test store, then reconnect Shopify. Live payments remain disabled.', 409);
      await models.storeRow(row.owner_id, row.id, client);
      return work({ shop: row.shop_domain, shopId: current.shop_id, token, deadline });
    });
  }
  async function sync(session, row) {
    requireConfigured(config); const shop = exactShop(row.shop_domain); const startedAt = Date.now();
    return locked(shop, async client => {
      await tx(client, () => authorized(client, session, row.id, shop, true));
      const current = await connection(client, row.id);
      if (!current || current.owner_id !== session.user.id || current.shop_domain !== shop || current.status !== 'connected') providerFail('shopify_reauthorization_required');
      const deadline = startedAt + 24000;
      await client.query("UPDATE mulch_shopify_connections SET sync_state='running',sync_started_at=clock_timestamp(),sync_message=NULL,updated_at=now() WHERE store_id=$1", [row.id]);
      try {
        const token = await accessToken(client, session, current, deadline);
        const identity = identityOf(await provider.read(shop, token, SHOP_QUERY, {}, deadline), shop);
        if (identity.id !== current.shop_id) providerFail('shopify_identity_invalid');
        const products = await snapshot(provider, current, token, 'products', deadline, startedAt);
        const orders = await snapshot(provider, current, token, 'orders', deadline, startedAt);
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
    requireConfigured(config);
    const owned = await models.storeRow(row.owner_id, row.id);
    // One SQL statement pins the published snapshot pointer and records, so a
    // concurrent replacement cannot pair new metadata with deleted old rows.
    const result = await pool.query(`SELECT c.*,COALESCE((SELECT jsonb_agg(p.data ORDER BY p.id)
      FROM mulch_shopify_${kind} p WHERE p.store_id=c.store_id AND p.snapshot_id=c.snapshot_id),'[]'::jsonb) AS items
      FROM mulch_shopify_connections c WHERE c.store_id=$1`, [row.id]);
    const current = result.rows[0];
    const metadata = view(owned, current);
    return { ...metadata, items: config.configured && current?.status !== 'redacted' ? current?.items || [] : [] };
  }
  async function webhook(req) {
    if (req.method !== 'POST') fail('method_not_allowed', 'Use POST for Shopify webhooks.', 405);
    const event = await signedWebhook(req, config);
    const eventHash = createHmac('sha256', config.key).update(JSON.stringify(['mulch-shopify:privacy-receipt:v1', event.shop, event.shopId, event.topic, event.requestId || null, event.orderIds || []])).digest('hex');
    const deadline = Date.now() + 3500;
    return locked(event.shop, client => tx(client, async () => {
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
      if (event.topic === 'shop/redact' && config.sandboxCartQuotes && bound?.store_id) await redactSandboxCartData(client, bound.store_id);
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
        }
      }
      return { acknowledged: true, duplicate: false, ...(event.topic.startsWith('customers/') ? {
        directCustomerIdentifiersCollected: false,
        ...(pendingPrivacyAction ? { privacyState: 'pending_operator_action' } : {}),
      } : {}) };
    }));
  }
  return Object.freeze({ configured: config.configured, begin, validateCallback, callback, status, sync, products: row => list(row, 'products'), orders: row => list(row, 'orders'), webhook, withSandboxOrderAccess, withSandboxCartAccess });
}
