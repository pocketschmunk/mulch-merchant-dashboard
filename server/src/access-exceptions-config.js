// Server-only startup configuration for existing, explicitly approved identities.
// There are no fallback identities or NODE_ENV-based grants. An incomplete or
// malformed configuration disables only that exception until process restart.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOCAL_EMAIL = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/;
const DOMAIN_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const SHOP_DOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/;

function identity(userId, rawEmail) {
  if (typeof userId !== 'string' || !UUID.test(userId) ||
      typeof rawEmail !== 'string' || rawEmail.length > 254) return null;
  const email = rawEmail.trim().toLowerCase();
  const parts = email.split('@');
  if (parts.length !== 2) return null;
  const [local, domain] = parts;
  const labels = domain.split('.');
  if (!local || local.length > 64 || !LOCAL_EMAIL.test(local) ||
      local.startsWith('.') || local.endsWith('.') || local.includes('..') ||
      labels.length < 2 || labels.some(label => !DOMAIN_LABEL.test(label)) ||
      !/^[a-z]{2,63}$/.test(labels.at(-1))) return null;
  return Object.freeze({ userId: userId.toLowerCase(), email });
}

// Snapshot at module initialization, before the server starts. Request/client
// input and later environment changes cannot select or reassign these identities.
export const OWNER_ADMIN_IDENTITY = identity(
  process.env.MULCH_OWNER_ADMIN_USER_ID, process.env.MULCH_OWNER_ADMIN_EMAIL);
export const COMPLIMENTARY_IDENTITY = identity(
  process.env.MULCH_COMPLIMENTARY_USER_ID, process.env.MULCH_COMPLIMENTARY_EMAIL);

function scopedComplimentaryIdentity(prefix, existingIdentities) {
  const candidate = identity(process.env[`${prefix}_USER_ID`], process.env[`${prefix}_EMAIL`]);
  const shopDomain = process.env[`${prefix}_SHOP_DOMAIN`];
  if (!candidate || candidate.userId.length !== 36 || typeof shopDomain !== 'string' ||
      shopDomain !== shopDomain.trim() || !SHOP_DOMAIN.test(shopDomain)) return null;
  // A duplicate ID or email must not merge grants or alter either existing grant.
  if (existingIdentities.some(existing => existing &&
    (existing.userId === candidate.userId || existing.email === candidate.email))) return null;
  return Object.freeze({ ...candidate, shopDomain });
}

export const TEST_COMPLIMENTARY_IDENTITY = scopedComplimentaryIdentity(
  'MULCH_TEST_COMPLIMENTARY', [OWNER_ADMIN_IDENTITY, COMPLIMENTARY_IDENTITY]);
export const TEST_COMPLIMENTARY_2_IDENTITY = scopedComplimentaryIdentity(
  'MULCH_TEST_COMPLIMENTARY_2', [OWNER_ADMIN_IDENTITY, COMPLIMENTARY_IDENTITY, TEST_COMPLIMENTARY_IDENTITY]);
export const COMPLIMENTARY_IDENTITIES = Object.freeze(
  [COMPLIMENTARY_IDENTITY, TEST_COMPLIMENTARY_IDENTITY, TEST_COMPLIMENTARY_2_IDENTITY].filter(Boolean));

// Existing consumers embed predicates in larger queries with their own parameter
// numbering. Quote validated values safely without changing those interfaces.
export const accessExceptionSqlLiteral = value => `'${value.replaceAll("'", "''")}'`;
