import { randomUUID } from 'node:crypto';
import { object, uuid, fail } from './security.js';
import { OWNER_ADMIN_USER_ID, OWNER_ADMIN_EMAIL } from './owner-admin.js';
import { SHOPPER_CART_QUERY, schemaReady } from './shopper-checkout.js';
import { validateConfig } from './validation.js';

const VARIANT = /^gid:\/\/shopify\/ProductVariant\/[1-9][0-9]{0,19}$/;
const iso = value => value instanceof Date ? value.toISOString() : value;
const required = () => fail('shopper_review_required', 'A current exact-store catalog, product, tax and shipping review is required.', 409);

export function createShopperReview({ pool, authority, provider, env = {} }) {
  async function administrator(user) {
    if (user?.id !== OWNER_ADMIN_USER_ID || user?.email !== OWNER_ADMIN_EMAIL) return false;
    const found = await pool.query("SELECT id FROM mulch_users WHERE id=$1 AND email=$2 AND auth_provider='email' AND email_verified_at IS NOT NULL", [OWNER_ADMIN_USER_ID, OWNER_ADMIN_EMAIL]);
    return found.rows.length === 1;
  }
  async function requireAdministrator(user) {
    if (!(await administrator(user))) fail('shopper_review_admin_required', 'Only the verified Mulch owner administrator can approve or revoke shopper checkout reviews.', 403);
  }
  async function current(row) {
    if (!(await schemaReady(pool))) return null;
    const found = await pool.query(`SELECT * FROM mulch_shopper_checkout_reviews
      WHERE store_id=$1 AND owner_id=$2 AND shop_domain=$3 AND enabled AND expires_at>clock_timestamp()`, [row.id, row.owner_id, row.shop_domain]);
    if (found.rows.length > 1) required();
    return found.rows[0] ?? null;
  }
  async function verify(row, checkout, binding) {
    const value = await current(row);
    if (!value || value.owner_id !== row.owner_id || value.shop_domain !== binding.shopDomain || value.shop_id !== binding.shopId
      || value.account_id !== binding.accountId || value.product_id !== checkout.productId || value.approved_by !== OWNER_ADMIN_USER_ID
      || checkout.storeId !== row.id || checkout.ownerId !== row.owner_id || checkout.shopId !== binding.shopId
      || checkout.accountId !== binding.accountId || checkout.overrideTaxType !== value.tax_mode
      || (checkout.reviewId && checkout.reviewId !== value.id) || Date.parse(iso(value.expires_at)) <= Date.now()) required();
    const admin = await pool.query("SELECT id FROM mulch_users WHERE id=$1 AND email=$2 AND auth_provider='email' AND email_verified_at IS NOT NULL", [value.approved_by, OWNER_ADMIN_EMAIL]);
    if (admin.rows.length !== 1) required();
    return Object.freeze({ approved: true, storeId: row.id, ownerId: row.owner_id, shopId: value.shop_id,
      accountId: value.account_id, productId: value.product_id, reference: `shopper-review:${value.id}`, expiresAt: iso(value.expires_at) });
  }
  function publicReview(value) {
    return value ? { id: value.id, storeId: value.store_id, shopDomain: value.shop_domain, accountId: value.account_id,
      productId: value.product_id, taxCodeId: value.tax_code_id, taxMode: value.tax_mode, allowedVariants: value.allowed_variants,
      shippingResourceId: value.shipping_resource_id, shippingVersion: value.shipping_version, expiresAt: iso(value.expires_at), approved: value.enabled === true } : null;
  }
  async function status(row, user) {
    const installed = await schemaReady(pool);
    return { sourceImplemented: true, schemaReady: installed, canApprove: await administrator(user), review: publicReview(installed ? await current(row) : null),
      storefrontUrl: `${env.APP_ORIGIN}/checkout/store/${row.id}`, message: 'Review authorizes only this catalog and shipping configuration. It does not activate payments, create a Whop product or install the storefront connector.' };
  }
  async function approve(user, input) {
    await requireAdministrator(user);
    object(input, ['storeId', 'productId', 'taxMode', 'allowedVariants', 'shippingResourceId', 'shippingVersion', 'expiresAt'],
      ['storeId', 'productId', 'taxMode', 'allowedVariants', 'shippingResourceId', 'shippingVersion', 'expiresAt']);
    uuid(input.storeId); uuid(input.shippingResourceId);
    if (!/^prod_[A-Za-z0-9]{1,100}$/.test(input.productId || '') || !['inclusive', 'exclusive'].includes(input.taxMode)
      || !Array.isArray(input.allowedVariants) || input.allowedVariants.length < 1 || input.allowedVariants.length > 100
      || input.allowedVariants.some(id => typeof id !== 'string' || !VARIANT.test(id))
      || new Set(input.allowedVariants).size !== input.allowedVariants.length || !Number.isSafeInteger(input.shippingVersion) || input.shippingVersion < 1
      || typeof input.expiresAt !== 'string' || !Number.isFinite(Date.parse(input.expiresAt))
      || Date.parse(input.expiresAt) <= Date.now() || Date.parse(input.expiresAt) > Date.now() + 30 * 86400000) {
      fail('invalid_input', 'Provide exact product, unique physical variant IDs, tax mode, shipping resource/version and an expiry within thirty days.');
    }
    if (!(await schemaReady(pool))) fail('shopper_schema_required', 'Explicit shopper schema installation is required before saving review evidence.', 503);
    // Snapshot input before provider awaits; no client account/readiness facts are accepted.
    const clean = structuredClone(input); clean.allowedVariants.sort(); clean.expiresAt = new Date(input.expiresAt).toISOString();
    return authority.withStore(clean.storeId, async context => {
      const { row, native, binding } = context;
      if (binding.taxRemittedBy === 'none') {
        fail('shopper_tax_remitter_required', 'Configure Whop tax calculation (whop or self) on this store Whop account before approving checkout.', 409);
      }
      const data = await native.read(SHOPPER_CART_QUERY, { ids: clean.allowedVariants });
      if (data?.shop?.id !== binding.shopId || data.shop.myshopifyDomain !== binding.shopDomain || data.shop.currencyCode !== 'USD'
        || typeof data.shop.taxesIncluded !== 'boolean' || typeof data.shop.taxShipping !== 'boolean'
        || (data.shop.taxesIncluded ? 'inclusive' : 'exclusive') !== clean.taxMode || !Array.isArray(data.nodes)
        || data.nodes.length !== clean.allowedVariants.length || new Set(data.nodes.map(node => node?.id)).size !== clean.allowedVariants.length
        || data.nodes.some(node => node?.__typename !== 'ProductVariant' || !clean.allowedVariants.includes(node.id)
          || node.taxable !== true || node.requiresComponents !== false || node.inventoryItem?.requiresShipping !== true
          || node.product?.status !== 'ACTIVE' || node.product.requiresSellingPlan !== false
          || !Array.isArray(node.product.sellingPlanGroups?.nodes) || node.product.sellingPlanGroups.nodes.length !== 0)) required();
      const product = await provider.readProduct(clean.productId, binding.accountId, native.deadline);
      if (product.id !== clean.productId || product.accountId !== binding.accountId || product.collectShippingAddress !== true) required();
      const shipping = (await pool.query("SELECT * FROM mulch_app_resources WHERE id=$1 AND store_id=$2 AND kind='shipping'", [clean.shippingResourceId, row.id])).rows[0];
      if (!shipping || shipping.version !== clean.shippingVersion || !['draft', 'configured', 'active'].includes(shipping.status)) required();
      const config = validateConfig('shipping', shipping.config, row.plan);
      if (!config.zones.length || (!data.shop.taxShipping && config.zones.some(zone => zone.rateMinor !== '0'))) {
        fail('shopper_shipping_tax_unsupported', 'Use supported shipping zones. Tax-exempt charged shipping is not implemented.', 409);
      }
      await context.assertCurrent();
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT id FROM mulch_app_stores WHERE id=$1 FOR UPDATE', [row.id]);
        const fresh = await context.assertCurrent();
        if (fresh.binding.accountId !== binding.accountId || native.deadline <= Date.now() || Date.parse(clean.expiresAt) <= Date.now()) required();
        if (fresh.binding.taxRemittedBy === 'none') {
          fail('shopper_tax_remitter_required', 'Configure Whop tax calculation (whop or self) on this store Whop account before approving checkout.', 409);
        }
        const admin = await client.query("SELECT id FROM mulch_users WHERE id=$1 AND email=$2 AND auth_provider='email' AND email_verified_at IS NOT NULL FOR SHARE", [OWNER_ADMIN_USER_ID, OWNER_ADMIN_EMAIL]);
        if (admin.rows.length !== 1) fail('shopper_review_admin_required', 'The verified owner administrator approval expired before publication.', 403);
        const pinned = (await client.query("SELECT * FROM mulch_app_resources WHERE id=$1 AND store_id=$2 AND kind='shipping' FOR SHARE", [shipping.id, row.id])).rows[0];
        if (!pinned || pinned.version !== shipping.version || JSON.stringify(pinned.config) !== JSON.stringify(shipping.config) || pinned.status !== shipping.status) required();
        await client.query('UPDATE mulch_shopper_checkout_reviews SET enabled=false WHERE store_id=$1 AND enabled', [row.id]);
        const saved = (await client.query(`INSERT INTO mulch_shopper_checkout_reviews
          (id,store_id,owner_id,shop_domain,shop_id,account_id,product_id,tax_code_id,tax_mode,allowed_variants,shipping_resource_id,shipping_version,expires_at,approved_by,enabled)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,true) RETURNING *`,
        [randomUUID(), row.id, row.owner_id, binding.shopDomain, binding.shopId, binding.accountId, clean.productId,
          product.taxCodeId, clean.taxMode, clean.allowedVariants, shipping.id, shipping.version, clean.expiresAt, user.id])).rows[0];
        await client.query('COMMIT'); return { review: publicReview(saved), paymentsActivated: false };
      } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
    });
  }
  async function revoke(user, input) {
    await requireAdministrator(user); object(input, ['storeId'], ['storeId']); uuid(input.storeId);
    if (!(await schemaReady(pool))) fail('shopper_schema_required', 'Checkout review schema is not installed.', 503);
    await pool.query('UPDATE mulch_shopper_checkout_reviews SET enabled=false WHERE store_id=$1 AND enabled', [input.storeId]);
    return { revoked: true, paymentsActivated: false };
  }
  return Object.freeze({ current, verify, status, approve, revoke });
}
