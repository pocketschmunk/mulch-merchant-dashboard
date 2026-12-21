// Server-only startup configuration for existing, explicitly approved identities.
// There are no fallback identities or NODE_ENV-based grants. An incomplete or
// malformed pair disables only that exception until the process is restarted.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOCAL_EMAIL = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/;
const DOMAIN_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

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

// Existing consumers embed predicates in larger queries with their own parameter
// numbering. Quote validated values safely without changing those interfaces.
export const accessExceptionSqlLiteral = value => `'${value.replaceAll("'", "''")}'`;
