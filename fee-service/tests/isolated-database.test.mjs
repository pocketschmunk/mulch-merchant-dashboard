import test from 'node:test';
import assert from 'node:assert/strict';
import { createIsolatedTestPool } from './isolated-database.mjs';

const allowed = 'postgresql://127.0.0.1:55434/mulch_fee_test';
const errorMessage = 'Only an explicitly opted-in disposable loopback PostgreSQL fixture with a declared port and no URI options is permitted.';
function fixturePool() {
  const calls = { constructed: 0, connected: 0, queried: 0 };
  class Pool {
    constructor(options) { calls.constructed++; this.options = options; }
    connect() { calls.connected++; assert.fail('No database connections in guard fixtures'); }
    query() { calls.queried++; assert.fail('No SQL in guard fixtures'); }
  }
  return { Pool, calls };
}

const rejected = [
  ['absent opt-in', allowed, undefined],
  ['incorrect opt-in', allowed, 'true'],
  ['case-sensitive opt-in', allowed, 'YES'],
  ['empty opt-in', allowed, ''],
  ['remote hostname', 'postgresql://db.example.test:55434/mulch_fee_test', 'yes'],
  ['remote IPv4', 'postgresql://192.0.2.1:55434/mulch_fee_test', 'yes'],
  ['remote IPv6', 'postgresql://[2001:db8::1]:55434/mulch_fee_test', 'yes'],
  ['other loopback IPv4', 'postgresql://127.0.0.2:55434/mulch_fee_test', 'yes'],
  ['encoded loopback hostname', 'postgresql://%6cocalhost:55434/mulch_fee_test', 'yes'],
  ['substring test database', 'postgresql://127.0.0.1:55434/production_test_backup', 'yes'],
  ['undeclared disposable database', 'postgresql://127.0.0.1:55434/mulch_other_test', 'yes'],
  ['ambiguous suffix', 'postgresql://127.0.0.1:55434/mulch_fee_test_production', 'yes'],
  ['ambiguous path', 'postgresql://127.0.0.1:55434/production/../mulch_fee_test', 'yes'],
  ['encoded database name', 'postgresql://127.0.0.1:55434/mulch_fee_%74est', 'yes'],
  ['trailing slash', `${allowed}/`, 'yes'],
  ['missing database', 'postgresql://127.0.0.1:55434/', 'yes'],
  ['missing port', 'postgresql://127.0.0.1/mulch_fee_test', 'yes'],
  ['empty port', 'postgresql://127.0.0.1:/mulch_fee_test', 'yes'],
  ['non-numeric port', 'postgresql://127.0.0.1:fixture/mulch_fee_test', 'yes'],
  ['zero port', 'postgresql://127.0.0.1:0/mulch_fee_test', 'yes'],
  ['out-of-range port', 'postgresql://127.0.0.1:65536/mulch_fee_test', 'yes'],
  ['URI SQL options', `${allowed}?options=-c%20search_path%3Dpublic`, 'yes'],
  ['URI host override', `${allowed}?host=db.example.test`, 'yes'],
  ['URI database override', `${allowed}?dbname=production`, 'yes'],
  ['URI port override', `${allowed}?port=5432`, 'yes'],
  ['URI empty query', `${allowed}?`, 'yes'],
  ['URI fragment', `${allowed}#fixture`, 'yes'],
  ['URI empty fragment', `${allowed}#`, 'yes'],
  ['non-PostgreSQL protocol', 'https://127.0.0.1:55434/mulch_fee_test', 'yes'],
  ['socket-style URI', 'postgresql:///mulch_fee_test', 'yes'],
  ['malformed URI', 'not a URI', 'yes'],
  ['absent DSN', undefined, 'yes'],
  ['non-string DSN', {}, 'yes'],
  ['newline normalization', 'postgresql://local\nhost:55434/mulch_fee_test', 'yes'],
  ['trailing newline', `${allowed}\n`, 'yes'],
  ['whitespace normalization', ` ${allowed}`, 'yes'],
  ['credential-bearing remote DSN redaction', 'postgresql://fixture_user:fixture_secret@db.example.test:55434/mulch_fee_test', 'yes'],
  ['malformed credential-bearing DSN redaction', 'postgresql://fixture_user:fixture_secret@[::1:55434/mulch_fee_test', 'yes'],
];

for (const [name, database, optIn] of rejected) {
  test(`isolated database guard rejects ${name} before pool/connect/SQL`, () => {
    const { Pool, calls } = fixturePool();
    assert.throws(() => createIsolatedTestPool(Pool, database, optIn), error => {
      assert.equal(error.message, errorMessage);
      assert.equal(error.cause, undefined);
      assert.equal(error.message.includes('fixture_user'), false);
      assert.equal(error.message.includes('fixture_secret'), false);
      return true;
    });
    assert.deepEqual(calls, { constructed: 0, connected: 0, queried: 0 });
  });
}

for (const protocol of ['postgres', 'postgresql']) {
  for (const host of ['127.0.0.1', 'localhost', '[::1]']) {
    for (const databaseName of ['mulch_fee_test', 'mulch_app_test']) {
      test(`isolated database guard accepts ${protocol} ${host} ${databaseName} with explicit opt-in and port`, () => {
        const { Pool, calls } = fixturePool();
        const database = `${protocol}://${host}:55434/${databaseName}`;
        const pool = createIsolatedTestPool(Pool, database, 'yes');
        assert.equal(pool.options.connectionString, database);
        assert.equal(pool.options.max, 8);
        assert.deepEqual(calls, { constructed: 1, connected: 0, queried: 0 });
      });
    }
  }
}

test('isolated database guard accepts runner-style username without exposing credentials', () => {
  const { Pool, calls } = fixturePool();
  const database = 'postgresql://fixture_user@127.0.0.1:55434/mulch_fee_test';
  const pool = createIsolatedTestPool(Pool, database, 'yes');
  assert.equal(pool.options.connectionString, database);
  assert.deepEqual(calls, { constructed: 1, connected: 0, queried: 0 });
});
