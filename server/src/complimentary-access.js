import { COMPLIMENTARY_IDENTITY, COMPLIMENTARY_IDENTITIES, accessExceptionSqlLiteral } from './access-exceptions-config.js';

// Owner-approved complimentary Premium access, not a paid Whop subscription.
// Pin both durable identity and verified email. Recreated accounts never inherit it.
const binding = userId => `mulch-complimentary-premium:${userId}`;
export const COMPLIMENTARY_USER_ID = COMPLIMENTARY_IDENTITY?.userId ?? null;
export const COMPLIMENTARY_EMAIL = COMPLIMENTARY_IDENTITY?.email ?? null;
export const COMPLIMENTARY_BINDING = COMPLIMENTARY_IDENTITY ? binding(COMPLIMENTARY_USER_ID) : null;
export const COMPLIMENTARY_SQL = COMPLIMENTARY_IDENTITIES.length ? `(${COMPLIMENTARY_IDENTITIES.map(identity => `(e.id=${accessExceptionSqlLiteral(identity.userId)}::uuid
  AND e.user_id=${accessExceptionSqlLiteral(identity.userId)}::uuid
  AND e.provider_membership_id=${accessExceptionSqlLiteral(binding(identity.userId))}
  AND e.provider_member_id='' AND e.provider_user_id='' AND e.provider_account_id=''
  AND e.provider_variant_id='' AND e.payment_id=''
  AND e.plan='premium' AND e.status='complimentary' AND e.active=true
  AND EXISTS(SELECT 1 FROM mulch_users complimentary_user
    WHERE complimentary_user.id=e.user_id AND complimentary_user.email=${accessExceptionSqlLiteral(identity.email)}
    AND complimentary_user.auth_provider='email' AND complimentary_user.email_verified_at IS NOT NULL)${identity.shopDomain ? `
  AND (e.store_id IS NULL OR EXISTS(SELECT 1 FROM mulch_app_stores complimentary_store
    WHERE complimentary_store.id=e.store_id AND complimentary_store.owner_id=e.user_id
    AND complimentary_store.shop_domain=${accessExceptionSqlLiteral(identity.shopDomain)}))` : ''})`).join(' OR ')})` : 'FALSE';

export function complimentaryStoreDomainAllowed(user, shopDomain) {
  const identity = COMPLIMENTARY_IDENTITIES.find(identity => user?.id === identity.userId && user?.email === identity.email);
  return Boolean(identity && (!identity.shopDomain || shopDomain === identity.shopDomain));
}

export function isComplimentaryStore(row, user) {
  const identity = COMPLIMENTARY_IDENTITIES.find(identity => row?.owner_id === identity.userId);
  return Boolean(identity && row.complimentary_access === true
    && (!user || (user.id === identity.userId && user.email === identity.email))
    && (!identity.shopDomain || row.shop_domain === identity.shopDomain));
}

export async function complimentaryPremiumAccess(pool, user) {
  const identity = COMPLIMENTARY_IDENTITIES.find(identity => user?.id === identity.userId && user?.email === identity.email);
  if (!identity) return null;
  // One stable, non-provider binding. Ordinary refresh cannot duplicate or
  // reactivate a revoked grant. A store binding is never changed by this code.
  await pool.query(`INSERT INTO mulch_entitlements
    (id,user_id,provider_membership_id,provider_member_id,provider_user_id,provider_account_id,
      provider_variant_id,payment_id,plan,status,active,paid_until,verified_at,verification_expires_at)
    SELECT id,id,$3,'','','','','','premium','complimentary',true,
      '1970-01-01T00:00:00Z',now(),'1970-01-01T00:00:00Z'
    FROM mulch_users WHERE id=$1 AND email=$2 AND auth_provider='email' AND email_verified_at IS NOT NULL
    ON CONFLICT DO NOTHING`, [identity.userId, identity.email, binding(identity.userId)]);
  const { rows } = await pool.query(`SELECT e.id,e.store_id FROM mulch_entitlements e
    LEFT JOIN mulch_app_stores s ON s.id=e.store_id AND s.owner_id=e.user_id
    WHERE e.user_id=$1 AND ${COMPLIMENTARY_SQL} AND (e.store_id IS NULL OR s.id IS NOT NULL)`, [identity.userId]);
  if (rows.length !== 1) return null;
  return { hasAccess: true, accessSource: 'complimentary',
    entitlements: [{ id: rows[0].id, storeId: rows[0].store_id,
      plan: 'premium', status: 'active', source: 'complimentary' }],
    verification: { configured: true,
      message: 'Complimentary Premium access for one store. Subscription payment is waived with no expiry. Normal transaction fees still apply; no administrator privileges are granted.' } };
}
