import { isComplimentaryStore } from './complimentary-access.js';
import { fail, uuid } from './security.js';
import { OWNER_ADMIN_USER_ID, OWNER_ADMIN_EMAIL } from './owner-admin.js';
import { SHOP_QUERY, shopIdentity } from './shopify-provider.js';
import { SCOPES, shopifyConfiguration } from './shopify-security.js';
import { NATIVE_CHECKOUT_AUTHORITY_MS } from './checkout-authority-policy.js';

const changed = () => fail('shopper_binding_changed', 'The checkout store ownership changed. No mapping was reassigned.', 409);
const remaining = deadline => {
  if (!Number.isFinite(deadline) || deadline <= Date.now()) fail('shopper_authority_expired', 'The current checkout ownership proof expired.', 409);
};
const administrator = (row, user) => row.owner_admin_access === true
  && user.id === OWNER_ADMIN_USER_ID && user.email === OWNER_ADMIN_EMAIL;
function storeDeadline(row, user, bound) {
  const deadline = administrator(row, user) || isComplimentaryStore(row, user) ? bound : Math.min(bound,
    new Date(row.verification_expires_at).getTime(), new Date(row.paid_until).getTime());
  remaining(deadline);
  return deadline;
}
function sameStore(row, original) {
  if (!row || row.id !== original.id || row.owner_id !== original.owner_id || row.shop_domain !== original.shop_domain
    || row.country !== original.country) changed();
  if (row.consent !== true) fail('consent_required', 'Current store policy consent is required for checkout.', 409);
}
function sameBinding(a, b) {
  for (const key of ['storeId', 'ownerId', 'shopDomain', 'shopId', 'parentAccountId', 'accountId', 'email', 'registeredCountry', 'taxRemittedBy']) {
    if (a?.[key] !== b?.[key]) changed();
  }
}

/** Private checkout authority. A public store ID resolves its durable owner;
 * neither a shopper identity nor a merchant session is accepted or manufactured.
 * Entitlements.access uses the existing billing lease, never forced enumeration.
 */
export function createShopperAuthority({ pool, models, entitlements, shopify, merchantOnboarding, env = {} } = {}) {
  if (!pool?.query || !models?.storeRow || !entitlements?.access) {
    throw new TypeError('Durable store models and leased owner entitlements are required.');
  }
  // Trusted environment only selects the existing scope policy; it cannot
  // grant shopper authority or choose an owner/account.
  const scopes = shopifyConfiguration(env).scopes || SCOPES;
  async function durable(storeId) {
    const result = await pool.query('SELECT id,owner_id,shop_domain,country FROM mulch_app_stores WHERE id=$1', [storeId]);
    if (result.rows.length !== 1) fail('not_found', 'Store not found.', 404);
    const row = result.rows[0]; uuid(row.owner_id);
    return row;
  }
  async function verified(ownerId) {
    const result = await pool.query(`SELECT id,email FROM mulch_users WHERE id=$1
      AND auth_provider='email' AND email_verified_at IS NOT NULL`, [ownerId]);
    if (result.rows.length !== 1 || result.rows[0].id !== ownerId
      || typeof result.rows[0].email !== 'string' || !result.rows[0].email) {
      fail('shopper_owner_unverified', 'The store owner must retain verified email access.', 409);
    }
    return Object.freeze({ id: result.rows[0].id, email: result.rows[0].email });
  }
  async function context(storeId) {
    uuid(storeId);
    const original = await durable(storeId);
    const user = await verified(original.owner_id);
    if ((await entitlements.access(user))?.hasAccess !== true) {
      fail('subscription_required', 'Current store owner access is required.', 402);
    }
    const row = await models.storeRow(user.id, storeId);
    sameStore(row, original);
    // Re-read after all refresh/model awaits. A verified owner/domain at entry
    // cannot authorize a store reassigned or email revoked while awaiting I/O.
    const [latest, currentUser] = await Promise.all([durable(storeId), verified(user.id)]);
    sameStore({ ...latest, consent: row.consent }, original);
    if (currentUser.email !== user.email) changed();
    const deadline = storeDeadline(row, user, Date.now() + NATIVE_CHECKOUT_AUTHORITY_MS);
    return Object.freeze({ row: Object.freeze({ ...row }), user, deadline });
  }
  async function withStore(storeId, work) {
    if (typeof work !== 'function' || typeof shopify?.withCheckoutOwnership !== 'function'
      || typeof merchantOnboarding?.checkoutPaymentBinding !== 'function') {
      throw new TypeError('Server-only checkout ownership and payment binding operations are required.');
    }
    const initial = await context(storeId);
    let deadline = initial.deadline;
    let active = true;
    const authorize = async () => {
      if (!active) remaining(NaN);
      remaining(deadline);
      const fresh = await context(initial.row.id);
      sameStore(fresh.row, initial.row);
      if (fresh.user.id !== initial.user.id || fresh.user.email !== initial.user.email) changed();
      // Refresh can shorten authority, never extend this operation's paid lease.
      deadline = Math.min(deadline, fresh.deadline);
      remaining(deadline);
      return Object.freeze({ row: fresh.row, user: initial.user, deadline });
    };
    try {
      return await shopify.withCheckoutOwnership(initial.row, authorize, async native => {
        if (native?.shop !== initial.row.shop_domain || !/^gid:\/\/shopify\/Shop\/[1-9][0-9]*$/.test(native?.shopId || '')) changed();
        deadline = Math.min(deadline, native.deadline); remaining(deadline);
        const binding = await merchantOnboarding.checkoutPaymentBinding(initial.row, native, authorize);
        if (binding?.storeId !== initial.row.id || binding.ownerId !== initial.user.id
          || binding.shopDomain !== native.shop || binding.shopId !== native.shopId) changed();
        deadline = Math.min(deadline, binding.expiresAt); remaining(deadline);
        const assertCurrent = async () => {
          await authorize();
          // Verify native identity/scopes again before consequential downstream
          // work. This read is guarded by the same lock/generation/deadline.
          const identity = shopIdentity(await native.read(SHOP_QUERY, {}), native.shop, scopes);
          if (identity.id !== native.shopId) changed();
          const fresh = await merchantOnboarding.checkoutPaymentBinding(initial.row, native, authorize);
          sameBinding(binding, fresh);
          deadline = Math.min(deadline, fresh.expiresAt); remaining(deadline);
          return Object.freeze({ row: (await authorize()).row, user: initial.user, native,
            binding: Object.freeze({ ...fresh, expiresAt: deadline }) });
        };
        const result = await work(Object.freeze({ row: initial.row, user: initial.user, native,
          binding: Object.freeze({ ...binding, expiresAt: deadline }), assertCurrent }));
        await authorize();
        return result;
      });
    } finally { active = false; }
  }
  return Object.freeze({ context, withStore });
}
