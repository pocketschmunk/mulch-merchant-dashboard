import { OWNER_ADMIN_IDENTITY, accessExceptionSqlLiteral } from './access-exceptions-config.js';

// Owner-authorized subscription exemption, not Whop payment evidence.
// Pin the existing durable identity: a newly registered/recreated same-email
// account, client role field or another merchant never receives this grant.
export const OWNER_ADMIN_USER_ID = OWNER_ADMIN_IDENTITY?.userId ?? null;
export const OWNER_ADMIN_EMAIL = OWNER_ADMIN_IDENTITY?.email ?? null;
export const OWNER_ADMIN_SQL = OWNER_ADMIN_IDENTITY ? `e.user_id=${accessExceptionSqlLiteral(OWNER_ADMIN_USER_ID)}::uuid AND EXISTS (
  SELECT 1 FROM mulch_users admin_user WHERE admin_user.id=e.user_id
    AND admin_user.email=${accessExceptionSqlLiteral(OWNER_ADMIN_EMAIL)} AND admin_user.auth_provider='email'
    AND admin_user.email_verified_at IS NOT NULL)` : 'FALSE';

export async function ownerAdministratorAccess(pool, user) {
  if (!OWNER_ADMIN_IDENTITY || user?.id !== OWNER_ADMIN_USER_ID || user?.email !== OWNER_ADMIN_EMAIL) return null;
  // The retained entitlement is only a store binding, not a synthetic payment.
  // No lease, paid date, active flag, provider ID or billing check is changed.
  const { rows } = await pool.query(`SELECT e.id,e.store_id FROM mulch_entitlements e
    JOIN mulch_app_stores s ON s.id=e.store_id AND s.owner_id=e.user_id
    WHERE ${OWNER_ADMIN_SQL} ORDER BY s.created_at,s.id`);
  if (!rows.length) return null;
  return { hasAccess: true, accessSource: 'owner-admin',
    entitlements: rows.map(row => ({ id: row.id, storeId: row.store_id,
      plan: 'premium', status: 'active', source: 'owner-admin' })),
    verification: { configured: true,
      message: 'Owner administrator access. Subscription payment is not required; no paid subscription is claimed.' } };
}
