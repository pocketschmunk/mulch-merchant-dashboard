import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { TEST_ACCESS_IDENTITIES } from './test-access-identities.mjs';
import { OWNER_ADMIN_IDENTITY, COMPLIMENTARY_IDENTITY, accessExceptionSqlLiteral } from '../src/access-exceptions-config.js';
import { OWNER_ADMIN_USER_ID, OWNER_ADMIN_EMAIL, OWNER_ADMIN_SQL } from '../src/owner-admin.js';
import { COMPLIMENTARY_USER_ID, COMPLIMENTARY_EMAIL, COMPLIMENTARY_BINDING, COMPLIMENTARY_SQL,
  complimentaryPremiumAccess, isComplimentaryStore } from '../src/complimentary-access.js';

const fixture = TEST_ACCESS_IDENTITIES;
const configUrl = new URL('../src/access-exceptions-config.js', import.meta.url).href;
const ownerUrl = new URL('../src/owner-admin.js', import.meta.url).href;
const complimentaryUrl = new URL('../src/complimentary-access.js', import.meta.url).href;
const preloadUrl = new URL('./test-access-identities.mjs', import.meta.url).href;

function isolatedScript(expected = [false, false], before = '') {
  return `
    import assert from 'node:assert/strict';
    ${before}
    const config = await import(${JSON.stringify(configUrl)});
    const owner = await import(${JSON.stringify(ownerUrl)});
    const complimentary = await import(${JSON.stringify(complimentaryUrl)});
    const expected = ${JSON.stringify(expected)};
    assert.equal(Boolean(config.OWNER_ADMIN_IDENTITY), expected[0]);
    assert.equal(Boolean(config.COMPLIMENTARY_IDENTITY), expected[1]);
    let queries = 0;
    const pool = { query() { queries++; throw new Error('Disabled exception must not query or write'); } };
    const candidates = [null, {}, { id: null, email: null },
      { id: ${JSON.stringify(fixture.MULCH_OWNER_ADMIN_USER_ID)}, email: ${JSON.stringify(fixture.MULCH_OWNER_ADMIN_EMAIL)}, role: 'admin' },
      { id: ${JSON.stringify(fixture.MULCH_COMPLIMENTARY_USER_ID)}, email: ${JSON.stringify(fixture.MULCH_COMPLIMENTARY_EMAIL)}, role: 'admin' }];
    if (!expected[0]) {
      assert.equal(owner.OWNER_ADMIN_SQL, 'FALSE');
      assert.equal(owner.OWNER_ADMIN_USER_ID, null);
      assert.equal(owner.OWNER_ADMIN_EMAIL, null);
      for (const user of candidates) assert.equal(await owner.ownerAdministratorAccess(pool, user), null);
    } else {
      assert.notEqual(owner.OWNER_ADMIN_SQL, 'FALSE');
      assert.equal(owner.OWNER_ADMIN_USER_ID, config.OWNER_ADMIN_IDENTITY.userId);
      assert.equal(owner.OWNER_ADMIN_EMAIL, config.OWNER_ADMIN_IDENTITY.email);
    }
    if (!expected[1]) {
      assert.equal(complimentary.COMPLIMENTARY_SQL, 'FALSE');
      assert.equal(complimentary.COMPLIMENTARY_USER_ID, null);
      assert.equal(complimentary.COMPLIMENTARY_EMAIL, null);
      assert.equal(complimentary.COMPLIMENTARY_BINDING, null);
      for (const user of candidates) {
        assert.equal(await complimentary.complimentaryPremiumAccess(pool, user), null);
        assert.equal(complimentary.isComplimentaryStore({ complimentary_access: true, owner_id: user?.id }, user), false);
      }
      assert.equal(complimentary.isComplimentaryStore({ complimentary_access: true, owner_id: null }), false);
    } else {
      assert.notEqual(complimentary.COMPLIMENTARY_SQL, 'FALSE');
      assert.equal(complimentary.COMPLIMENTARY_USER_ID, config.COMPLIMENTARY_IDENTITY.userId);
      assert.equal(complimentary.COMPLIMENTARY_EMAIL, config.COMPLIMENTARY_IDENTITY.email);
    }
    assert.equal(queries, 0);
  `;
}

function runIsolated(env = {}, script = isolatedScript()) {
  // Deliberately do not inherit NODE_TEST_CONTEXT, NODE_OPTIONS, database URLs,
  // credentials or real access configuration from the runner's environment.
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
    env: { PATH: process.env.PATH, ...env }, encoding: 'utf8', timeout: 10000
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || 'Isolated configuration assertion failed');
}

test('synthetic preloader supplies exact reserved test IDs and example.invalid emails', () => {
  assert.equal(OWNER_ADMIN_USER_ID, fixture.MULCH_OWNER_ADMIN_USER_ID);
  assert.equal(OWNER_ADMIN_EMAIL, fixture.MULCH_OWNER_ADMIN_EMAIL);
  assert.equal(COMPLIMENTARY_USER_ID, fixture.MULCH_COMPLIMENTARY_USER_ID);
  assert.equal(COMPLIMENTARY_EMAIL, fixture.MULCH_COMPLIMENTARY_EMAIL);
  assert.equal(Object.isFrozen(OWNER_ADMIN_IDENTITY), true);
  assert.equal(Object.isFrozen(COMPLIMENTARY_IDENTITY), true);
  assert.match(OWNER_ADMIN_SQL, /admin_user\.auth_provider='email'/);
  assert.match(OWNER_ADMIN_SQL, /email_verified_at IS NOT NULL/);
  assert.match(COMPLIMENTARY_SQL, /e\.id=.*::uuid/);
  assert.match(COMPLIMENTARY_SQL, /e\.user_id=.*::uuid/);
  assert.match(COMPLIMENTARY_SQL, /e\.status='complimentary' AND e\.active=true/);
  assert.match(COMPLIMENTARY_SQL, /complimentary_user\.auth_provider='email'/);
  assert.match(COMPLIMENTARY_SQL, /email_verified_at IS NOT NULL/);
});

test('unset configuration fails closed without queries, writes or null-identity grants', () => runIsolated());

test('partial and invalid pairs fail closed in fresh isolated processes', async t => {
  for (const prefix of ['MULCH_OWNER_ADMIN', 'MULCH_COMPLIMENTARY']) {
    const idKey = `${prefix}_USER_ID`; const emailKey = `${prefix}_EMAIL`;
    const validId = fixture[idKey]; const validEmail = fixture[emailKey];
    const cases = [
      ['ID only', { [idKey]: validId }],
      ['email only', { [emailKey]: validEmail }],
      ['empty email', { [idKey]: validId, [emailKey]: '' }],
      ['blank email', { [idKey]: validId, [emailKey]: '   ' }],
      ['malformed UUID', { [idKey]: 'not-a-uuid', [emailKey]: validEmail }],
      ['noncanonical UUID', { [idKey]: validId.replaceAll('-', ''), [emailKey]: validEmail }],
      ['whitespace UUID', { [idKey]: ` ${validId}`, [emailKey]: validEmail }],
      ['SQL injection UUID', { [idKey]: `${validId}'::uuid OR TRUE --`, [emailKey]: validEmail }],
      ['malformed email', { [idKey]: validId, [emailKey]: 'not-an-email' }],
      ['SQL injection email', { [idKey]: validId, [emailKey]: "fixture@example.invalid' OR TRUE --" }],
      ['overlong email', { [idKey]: validId, [emailKey]: `${'a'.repeat(240)}@example.invalid` }],
      ['overlong local part', { [idKey]: validId, [emailKey]: `${'a'.repeat(65)}@example.invalid` }],
      ['consecutive local dots', { [idKey]: validId, [emailKey]: 'fixture..owner@example.invalid' }],
      ['invalid domain label', { [idKey]: validId, [emailKey]: 'fixture@-example.invalid' }],
      ['embedded newline', { [idKey]: validId, [emailKey]: 'fixture\n@example.invalid' }]
    ];
    for (const [label, env] of cases) await t.test(`${prefix}: ${label}`, () => runIsolated(env));
  }
});

test('pairs are independent: a complete pair never enables the other partial exception', () => {
  runIsolated({ ...fixture, MULCH_COMPLIMENTARY_EMAIL: '' }, isolatedScript([true, false]));
  runIsolated({ ...fixture, MULCH_OWNER_ADMIN_USER_ID: '' }, isolatedScript([false, true]));
});

test('NODE_ENV=test and importing the preloader outside Node test workers cannot enable access', () => {
  runIsolated({ NODE_ENV: 'test' }, isolatedScript([false, false],
    `await import(${JSON.stringify(preloadUrl)});`));
});

test('email normalization, safe apostrophe quoting and startup snapshot preserve exact configuration', () => {
  const email = "o'fixture@example.invalid";
  runIsolated({
    ...fixture, MULCH_OWNER_ADMIN_EMAIL: `  ${email.toUpperCase()}  `,
    MULCH_COMPLIMENTARY_EMAIL: '  COMPLIMENTARY-FIXTURE@EXAMPLE.INVALID  '
  }, isolatedScript([true, true]) + `
    assert.equal(owner.OWNER_ADMIN_EMAIL, ${JSON.stringify(email)});
    assert.equal(complimentary.COMPLIMENTARY_EMAIL, ${JSON.stringify(fixture.MULCH_COMPLIMENTARY_EMAIL)});
    assert.ok(owner.OWNER_ADMIN_SQL.includes("admin_user.email='o''fixture@example.invalid'"));
    const originalSql = owner.OWNER_ADMIN_SQL;
    process.env.MULCH_OWNER_ADMIN_USER_ID = 'invalid';
    process.env.MULCH_OWNER_ADMIN_EMAIL = 'replacement-fixture@example.invalid';
    assert.equal((await import(${JSON.stringify(ownerUrl)})).OWNER_ADMIN_SQL, originalSql);
    assert.equal((await import(${JSON.stringify(configUrl)})).OWNER_ADMIN_IDENTITY.email, ${JSON.stringify(email)});
  `);
  assert.equal(accessExceptionSqlLiteral(email), "'o''fixture@example.invalid'");
});

test('complimentary synthetic exact identity preserves parameterized, idempotent provisioning', async () => {
  const user = { id: COMPLIMENTARY_USER_ID, email: COMPLIMENTARY_EMAIL };
  const queries = [];
  const pool = { query: async (sql, values) => {
    queries.push({ sql, values });
    if (sql.startsWith('INSERT')) {
      assert.match(sql, /auth_provider='email' AND email_verified_at IS NOT NULL/);
      assert.match(sql, /ON CONFLICT DO NOTHING/);
      assert.doesNotMatch(sql, /DO UPDATE/);
      assert.deepEqual(values, [user.id, user.email, COMPLIMENTARY_BINDING]);
      return { rows: [] };
    }
    assert.match(sql, /s\.owner_id=e\.user_id/);
    assert.match(sql, /e\.store_id IS NULL OR s\.id IS NOT NULL/);
    assert.match(sql, /WHERE e\.user_id=\$1 AND /);
    assert.deepEqual(values, [user.id]);
    return { rows: [{ id: user.id, store_id: null }] };
  } };
  const result = await complimentaryPremiumAccess(pool, user);
  assert.equal(queries.length, 2);
  assert.equal(result.accessSource, 'complimentary');
  assert.deepEqual(result.entitlements, [{ id: user.id, storeId: null, plan: 'premium', status: 'active', source: 'complimentary' }]);
  assert.equal(isComplimentaryStore({ owner_id: user.id, complimentary_access: true }, user), true);
  assert.equal(isComplimentaryStore({ owner_id: user.id, complimentary_access: false }, user), false);
});

test('complimentary wrong ID, wrong email and client roles cannot query, provision or claim a store', async () => {
  const user = { id: COMPLIMENTARY_USER_ID, email: COMPLIMENTARY_EMAIL };
  const pool = { query() { throw new Error('Nonmatching identity must not query'); } };
  const row = { owner_id: user.id, complimentary_access: true };
  for (const candidate of [null, {}, { id: null, email: null },
    { ...user, id: OWNER_ADMIN_USER_ID, role: 'admin' },
    { ...user, email: 'other-complimentary-fixture@example.invalid', role: 'admin' }]) {
    assert.equal(await complimentaryPremiumAccess(pool, candidate), null);
    if (candidate) assert.equal(isComplimentaryStore(row, candidate), false);
  }
  assert.equal(isComplimentaryStore({ ...row, owner_id: OWNER_ADMIN_USER_ID }, user), false);
});
