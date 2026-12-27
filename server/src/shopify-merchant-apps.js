import { fail } from './security.js';
import { REQUESTED_SCOPES, encryptToken, decryptToken } from './shopify-security.js';

const unavailable = () => fail('shopify_merchant_apps_unavailable', 'Merchant-created Shopify apps require configured infrastructure and the explicit merchant-app schema.', 503);
const invalid = () => fail('shopify_app_credentials_invalid', 'Supply both a valid Shopify Client ID and Client Secret, or omit both to reconnect the saved app.', 400);
const identical = () => fail('shopify_app_credentials_invalid', 'The Client Secret must be different from the Client ID. Copy the Client Secret from this Shopify app\'s Settings > Credentials.', 400);

// Use the inherited AES-GCM envelope, with unambiguous tenant/app/generation AAD.
export function merchantUse(current, use) {
  return `merchant:${JSON.stringify([current.owner_id, current.client_id, current.generation, use])}`;
}

/**
 * Public values only (app Client ID and shop domain) for preparing the storefront embed
 * that the merchant deploys into their own app. Missing infrastructure returns null, so
 * the connector ZIP simply omits the embed and never fails the download.
 */
export async function merchantEmbedBinding(pool, storeId) {
  if (!pool?.query || typeof storeId !== 'string') return null;
  try {
    const result = await pool.query(`SELECT a.client_id, c.shop_domain FROM mulch_shopify_connections c
      JOIN mulch_shopify_app_credentials a ON a.store_id=c.store_id AND a.generation=c.active_merchant_generation
        AND a.owner_id=c.owner_id AND a.shop_domain=c.shop_domain
      WHERE c.store_id=$1 AND c.status<>'redacted' AND a.secret_ciphertext IS NOT NULL LIMIT 1`, [storeId]);
    const row = result.rows[0];
    return row ? { clientId: row.client_id, shopDomain: row.shop_domain } : null;
  } catch { return null; }
}
export function createMerchantApps(pool, config) {
  async function ready() {
    if (!config.configured) return false;
    try {
      // A marker alone is insufficient: verify the actual installed columns and
      // all inherited tables used by OAuth, snapshots and privacy as well.
      const result = await pool.query(`SELECT EXISTS(SELECT 1 FROM mulch_schema_migrations WHERE version=4) AS ready,
        to_regclass('mulch_shopify_oauth_states') IS NOT NULL AND
        to_regclass('mulch_shopify_products') IS NOT NULL AND to_regclass('mulch_shopify_orders') IS NOT NULL AND
        to_regclass('mulch_shopify_webhook_receipts') IS NOT NULL AND
        to_regclass('mulch_shopify_order_suppressions') IS NOT NULL AND
        to_regclass('mulch_shopify_privacy_requests') IS NOT NULL AS inherited`);
      if (!result.rows[0]?.ready || !result.rows[0]?.inherited) return false;
      await pool.query(`SELECT c.active_merchant_generation,b.client_id,b.store_id,b.owner_id,b.shop_domain,
        a.generation,a.secret_ciphertext FROM mulch_shopify_connections c
        LEFT JOIN mulch_shopify_app_bindings b ON b.store_id=c.store_id
        LEFT JOIN mulch_shopify_app_credentials a ON a.store_id=c.store_id LIMIT 0`);
      return true;
    } catch { return false; }
  }
  async function requireReady() { if (!await ready()) unavailable(); }
  function metadata(current, infrastructureReady) {
    // First unfinished drafts remain private to their initiating session. Saved
    // active credentials are not proof of installation or customer-data access.
    const saved = Boolean(infrastructureReady && current?.merchant_secret_ciphertext && current?.merchant_client_id && current.status !== 'redacted');
    return { enabled: true, ready: infrastructureReady, saved,
      ...(saved ? { clientId: current.merchant_client_id } : {}),
      applicationUrl: config.origin || '', callbackUrl: config.callback || '', scopes: [...(config.scopes || REQUESTED_SCOPES)] };
  }
  function active(current) {
    if (!current?.active_merchant_generation || !current.merchant_secret_ciphertext || !current.merchant_client_id) {
      fail('shopify_reauthorization_required', 'Shopify authorization must be renewed before syncing.', 409);
    }
    return { owner_id: current.owner_id, store_id: current.store_id, shop_domain: current.shop_domain,
      client_id: current.merchant_client_id, generation: current.active_merchant_generation, secret_ciphertext: current.merchant_secret_ciphertext };
  }
  function secret(credential) {
    return decryptToken(config.key, credential.secret_ciphertext, credential.shop_domain, credential.store_id, merchantUse(credential, 'client-secret'));
  }
  function appConfig(credential) {
    const clientSecret = secret(credential);
    if (clientSecret === credential.client_id) identical();
    return { ...config, clientId: credential.client_id, secret: clientSecret };
  }
  async function reusableDraft(client, previous, bound) {
    if (!bound || previous?.active_merchant_generation || previous?.status !== 'authorization_pending'
      || previous.owner_id !== bound.userId) return;
    // Private retry only: an unused live state from this exact initiating session
    // is required. A saved draft grants neither connection nor native authority.
    const result = await client.query(`SELECT s.*,a.client_id,a.owner_id,a.secret_ciphertext
      FROM mulch_shopify_oauth_states s JOIN mulch_shopify_app_credentials a
        ON a.store_id=s.store_id AND a.generation=s.generation AND a.owner_id=s.user_id AND a.shop_domain=s.shop_domain
      JOIN mulch_shopify_app_bindings b ON b.client_id=a.client_id AND b.store_id=a.store_id AND b.owner_id=a.owner_id AND b.shop_domain=a.shop_domain
      WHERE s.store_id=$1 AND s.user_id=$2 AND s.session_hash=$3 AND s.shop_domain=$4 AND s.generation=$5
        AND s.used_at IS NULL AND s.expires_at>clock_timestamp() AND a.secret_ciphertext IS NOT NULL`,
    [previous.store_id, bound.userId, bound.sessionHash, previous.shop_domain, previous.generation]);
    return result.rows.length === 1 ? result.rows[0] : undefined;
  }
  async function prepare(client, current, previous, input = {}, bound) {
    const suppliedId = Object.hasOwn(input, 'clientId'); const suppliedSecret = Object.hasOwn(input, 'clientSecret');
    if (suppliedId !== suppliedSecret) invalid();
    let clientId; let clientSecret;
    if (suppliedId) {
      clientId = input.clientId; clientSecret = input.clientSecret;
      if (typeof clientId !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(clientId)
        || typeof clientSecret !== 'string' || !/^[A-Za-z0-9_-]{16,256}$/.test(clientSecret)
        || clientSecret === config.key.toString('base64')) invalid();
    } else {
      const draft = previous?.active_merchant_generation ? undefined : await reusableDraft(client, previous, bound);
      const saved = draft || active(previous);
      clientId = saved.client_id; clientSecret = secret(saved);
    }
    if (clientSecret === clientId) identical();
    // The unique public ID wins across concurrent shops/tenants. Never use an
    // upsert that reassigns ownership, even for retired or redacted credentials.
    await client.query(`INSERT INTO mulch_shopify_app_bindings(client_id,store_id,owner_id,shop_domain)
      VALUES($1,$2,$3,$4) ON CONFLICT(client_id) DO NOTHING`, [clientId, current.store_id, current.owner_id, current.shop_domain]);
    const binding = (await client.query('SELECT * FROM mulch_shopify_app_bindings WHERE client_id=$1', [clientId])).rows[0];
    if (!binding || binding.store_id !== current.store_id || binding.owner_id !== current.owner_id || binding.shop_domain !== current.shop_domain) {
      fail('shopify_app_binding_invalid', 'This Shopify app cannot be assigned to this store.', 409);
    }
    const credential = { ...current, client_id: clientId };
    const ciphertext = encryptToken(config.key, clientSecret, current.shop_domain, current.store_id, merchantUse(credential, 'client-secret'));
    await client.query(`INSERT INTO mulch_shopify_app_credentials(store_id,generation,client_id,owner_id,shop_domain,secret_ciphertext)
      VALUES($1,$2,$3,$4,$5,$6)`, [current.store_id, current.generation, clientId, current.owner_id, current.shop_domain, ciphertext]);
    await client.query(`UPDATE mulch_shopify_app_credentials SET secret_ciphertext=NULL
      WHERE store_id=$1 AND generation<>$2 AND generation IS DISTINCT FROM $3`, [current.store_id, current.generation, previous?.active_merchant_generation ?? null]);
    return clientId;
  }
  async function pending(client, fields, bound) {
    const result = await client.query(`SELECT s.*,a.client_id,a.owner_id,a.secret_ciphertext
      FROM mulch_shopify_oauth_states s JOIN mulch_shopify_app_credentials a
        ON a.store_id=s.store_id AND a.generation=s.generation AND a.owner_id=s.user_id AND a.shop_domain=s.shop_domain
      WHERE s.state_hash=$1 AND s.user_id=$2 AND s.session_hash=$3 AND s.shop_domain=$4
        AND s.used_at IS NULL AND s.expires_at>clock_timestamp() AND a.secret_ciphertext IS NOT NULL`,
    [fields.stateHash, bound.userId, bound.sessionHash, fields.shop]);
    return result.rows[0];
  }
  async function discard(client, storeId, generation) {
    await client.query(`UPDATE mulch_shopify_app_credentials a SET secret_ciphertext=NULL WHERE a.store_id=$1 AND a.generation=$2
      AND NOT EXISTS(SELECT 1 FROM mulch_shopify_connections c WHERE c.store_id=a.store_id AND c.active_merchant_generation=a.generation)`, [storeId, generation]);
  }
  async function retire(client, storeId, activeGeneration) {
    await client.query('UPDATE mulch_shopify_app_credentials SET secret_ciphertext=NULL WHERE store_id=$1 AND generation<>$2', [storeId, activeGeneration]);
  }
  async function redact(client, storeId) { await client.query('UPDATE mulch_shopify_app_credentials SET secret_ciphertext=NULL WHERE store_id=$1', [storeId]); }
  return { ready, requireReady, metadata, active, appConfig, prepare, pending, discard, retire, redact };
}
