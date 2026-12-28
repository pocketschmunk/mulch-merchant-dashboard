const isolationError = () => new Error('Only an explicitly opted-in disposable loopback PostgreSQL fixture with a declared port and no URI options is permitted.');
const disposableUri = /^postgres(?:ql)?:\/\/(?:[^@/?#\s]*@)?(?:127\.0\.0\.1|localhost|\[::1\]):[0-9]+\/(?:mulch_fee_test|mulch_app_test)$/;

export function createIsolatedTestPool(Pool, database, optIn) {
  // Check the literal URI too: URL parsing can normalize ambiguous paths or controls.
  if (optIn !== 'yes' || typeof database !== 'string' || !disposableUri.test(database)
    || /\s/.test(database)) throw isolationError();
  let url;
  try { url = new URL(database); } catch { throw isolationError(); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol)
    || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    || !['/mulch_fee_test', '/mulch_app_test'].includes(url.pathname)
    || !/^[0-9]+$/.test(url.port) || Number(url.port) < 1 || Number(url.port) > 65535
    || url.search || url.hash) throw isolationError();
  // No pool may be constructed (and no connection/SQL can occur) before all checks pass.
  return new Pool({ connectionString: database, max: 8 });
}
