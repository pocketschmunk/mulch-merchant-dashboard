import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { TEST_ACCESS_IDENTITIES } from './test-access-identities.mjs';

const scopedFixture = Object.freeze({
  MULCH_TEST_COMPLIMENTARY_USER_ID: '00000000-0000-4000-8000-000000000030',
  MULCH_TEST_COMPLIMENTARY_EMAIL: 'test-complimentary-fixture@example.invalid',
  MULCH_TEST_COMPLIMENTARY_SHOP_DOMAIN: 'complimentary-scoped-fixture.myshopify.com'
});
const configUrl = new URL('../src/access-exceptions-config.js', import.meta.url).href;
const accessUrl = new URL('../src/complimentary-access.js', import.meta.url).href;
const ownerUrl = new URL('../src/owner-admin.js', import.meta.url).href;
const legacyUser = { id: TEST_ACCESS_IDENTITIES.MULCH_COMPLIMENTARY_USER_ID, email: TEST_ACCESS_IDENTITIES.MULCH_COMPLIMENTARY_EMAIL };
const scopedUser = { id: scopedFixture.MULCH_TEST_COMPLIMENTARY_USER_ID, email: scopedFixture.MULCH_TEST_COMPLIMENTARY_EMAIL };
const shopDomain = scopedFixture.MULCH_TEST_COMPLIMENTARY_SHOP_DOMAIN;

function runIsolated(env, script) {
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', `
    import assert from 'node:assert/strict';
    const config = await import(${JSON.stringify(configUrl)});
    const access = await import(${JSON.stringify(accessUrl)});
    const owner = await import(${JSON.stringify(ownerUrl)});
    const legacy = ${JSON.stringify(legacyUser)};
    const scoped = ${JSON.stringify(scopedUser)};
    const shopDomain = ${JSON.stringify(shopDomain)};
    ${script}
  `], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8', timeout: 10000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || 'Isolated scoped complimentary assertion failed');
}

const configured = { ...TEST_ACCESS_IDENTITIES, ...scopedFixture };
const disabledAssertions = `
  assert.equal(config.TEST_COMPLIMENTARY_IDENTITY, null);
  assert.deepEqual(config.COMPLIMENTARY_IDENTITIES, [config.COMPLIMENTARY_IDENTITY]);
  assert.equal(access.COMPLIMENTARY_USER_ID, legacy.id);
  assert.equal(access.COMPLIMENTARY_EMAIL, legacy.email);
  assert.equal(owner.OWNER_ADMIN_USER_ID, ${JSON.stringify(TEST_ACCESS_IDENTITIES.MULCH_OWNER_ADMIN_USER_ID)});
  assert.equal(owner.OWNER_ADMIN_EMAIL, ${JSON.stringify(TEST_ACCESS_IDENTITIES.MULCH_OWNER_ADMIN_EMAIL)});
  assert.equal(access.complimentaryStoreDomainAllowed(legacy, 'other-fixture.myshopify.com'), true);
  assert.equal(access.complimentaryStoreDomainAllowed(scoped, shopDomain), false);
  assert.equal(access.isComplimentaryStore({ owner_id: scoped.id, shop_domain: shopDomain, complimentary_access: true }, scoped), false);
  assert.ok(access.COMPLIMENTARY_SQL.includes(legacy.id));
  assert.ok(!access.COMPLIMENTARY_SQL.includes(scoped.id));
  assert.ok(!access.COMPLIMENTARY_SQL.includes('complimentary_store'));
  const pool = { query() { throw new Error('Disabled test identity must not query'); } };
  assert.equal(await access.complimentaryPremiumAccess(pool, scoped), null);
`;

test('two immutable complimentary identities preserve legacy exports and exact scoped SQL', () => {
  runIsolated(configured, `
    assert.deepEqual(config.COMPLIMENTARY_IDENTITY, { userId: legacy.id, email: legacy.email });
    assert.deepEqual(config.TEST_COMPLIMENTARY_IDENTITY, { userId: scoped.id, email: scoped.email, shopDomain });
    assert.deepEqual(config.COMPLIMENTARY_IDENTITIES, [config.COMPLIMENTARY_IDENTITY, config.TEST_COMPLIMENTARY_IDENTITY]);
    for (const value of [config.COMPLIMENTARY_IDENTITIES, ...config.COMPLIMENTARY_IDENTITIES]) assert.equal(Object.isFrozen(value), true);
    assert.equal(access.COMPLIMENTARY_BINDING, 'mulch-complimentary-premium:' + legacy.id);
    assert.ok(access.COMPLIMENTARY_SQL.startsWith('(('));
    assert.ok(access.COMPLIMENTARY_SQL.endsWith('))'));
    assert.match(access.COMPLIMENTARY_SQL, /\\) OR \\(e\\.id=/);
    assert.match(access.COMPLIMENTARY_SQL, /e\\.store_id IS NULL OR EXISTS/);
    assert.match(access.COMPLIMENTARY_SQL, /complimentary_store\\.id=e\\.store_id AND complimentary_store\\.owner_id=e\\.user_id/);
    assert.ok(access.COMPLIMENTARY_SQL.includes("complimentary_store.shop_domain='" + shopDomain + "'"));
    for (const identity of config.COMPLIMENTARY_IDENTITIES) {
      assert.ok(access.COMPLIMENTARY_SQL.includes("e.id='" + identity.userId + "'::uuid"));
      assert.ok(access.COMPLIMENTARY_SQL.includes("e.user_id='" + identity.userId + "'::uuid"));
      assert.ok(access.COMPLIMENTARY_SQL.includes("complimentary_user.email='" + identity.email + "'"));
      assert.ok(access.COMPLIMENTARY_SQL.includes("e.provider_membership_id='mulch-complimentary-premium:" + identity.userId + "'"));
    }
    for (const clause of ["e.provider_member_id=''", "e.provider_user_id=''", "e.provider_account_id=''", "e.provider_variant_id=''", "e.payment_id=''", "e.plan='premium'", "e.status='complimentary'", 'e.active=true', "complimentary_user.auth_provider='email'", 'complimentary_user.email_verified_at IS NOT NULL']) {
      assert.equal(access.COMPLIMENTARY_SQL.split(clause).length - 1, 2);
    }
    assert.doesNotMatch(access.COMPLIMENTARY_SQL, /paid_until>|verification_expires_at>|owner_admin|role=/);
  `);
});

test('the scoped identity works independently when legacy complimentary configuration is absent', () => {
  runIsolated(scopedFixture, `
    assert.equal(config.COMPLIMENTARY_IDENTITY, null);
    assert.equal(access.COMPLIMENTARY_USER_ID, null);
    assert.equal(access.COMPLIMENTARY_EMAIL, null);
    assert.equal(access.COMPLIMENTARY_BINDING, null);
    assert.deepEqual(config.COMPLIMENTARY_IDENTITIES, [config.TEST_COMPLIMENTARY_IDENTITY]);
    assert.notEqual(access.COMPLIMENTARY_SQL, 'FALSE');
    assert.equal(access.complimentaryStoreDomainAllowed(scoped, shopDomain), true);
    assert.equal(access.complimentaryStoreDomainAllowed(legacy, shopDomain), false);
  `);
});

test('incomplete, malformed and noncanonical test trios disable only the new grant', async t => {
  const cases = [
    ['unset trio', { MULCH_TEST_COMPLIMENTARY_USER_ID: '', MULCH_TEST_COMPLIMENTARY_EMAIL: '', MULCH_TEST_COMPLIMENTARY_SHOP_DOMAIN: '' }],
    ['missing UUID', { MULCH_TEST_COMPLIMENTARY_USER_ID: '' }],
    ['missing email', { MULCH_TEST_COMPLIMENTARY_EMAIL: '' }],
    ['missing domain', { MULCH_TEST_COMPLIMENTARY_SHOP_DOMAIN: '' }],
    ['invalid UUID', { MULCH_TEST_COMPLIMENTARY_USER_ID: 'not-a-uuid' }],
    ['UUID suffix newline', { MULCH_TEST_COMPLIMENTARY_USER_ID: scopedUser.id + '\n' }],
    ['UUID SQL injection', { MULCH_TEST_COMPLIMENTARY_USER_ID: scopedUser.id + "' OR TRUE --" }],
    ['invalid email', { MULCH_TEST_COMPLIMENTARY_EMAIL: 'not-an-email' }],
    ['email SQL injection', { MULCH_TEST_COMPLIMENTARY_EMAIL: "fixture@example.invalid' OR TRUE --" }],
    ...['https://fixture.myshopify.com', 'fixture.myshopify.com/', 'fixture.myshopify.com:443',
      'fixture.myshopify.com/path', 'fixture.myshopify.com?x=1', 'fixture.myshopify.com#part',
      ' fixture.myshopify.com', 'fixture.myshopify.com ', 'fixture.myshopify.com\n',
      'Fixture.myshopify.com', 'fixture.MYSHOPIFY.COM', 'fixture.myshopify.com.', 'fixture..myshopify.com',
      'nested.fixture.myshopify.com', 'fixture.myshopify.com.example.invalid', 'myshopify.com',
      '*.myshopify.com', '-fixture.myshopify.com', 'fixture-.myshopify.com', 'fixture_name.myshopify.com',
      'a'.repeat(64) + '.myshopify.com', "fixture.myshopify.com' OR TRUE --", 'fixture@example.invalid'
    ].map(value => [JSON.stringify(value), { MULCH_TEST_COMPLIMENTARY_SHOP_DOMAIN: value }])
  ];
  for (const [label, changes] of cases) await t.test(label, () => runIsolated({ ...configured, ...changes }, disabledAssertions));
});

test('duplicate IDs or normalized emails collide closed only for the new grant', async t => {
  for (const prefix of ['MULCH_OWNER_ADMIN', 'MULCH_COMPLIMENTARY']) {
    for (const field of ['USER_ID', 'EMAIL']) {
      const value = TEST_ACCESS_IDENTITIES[prefix + '_' + field];
      await t.test(prefix + '_' + field, () => runIsolated({ ...configured,
        ['MULCH_TEST_COMPLIMENTARY_' + field]: field === 'EMAIL' ? '  ' + value.toUpperCase() + '  ' : value
      }, disabledAssertions));
    }
  }
});

test('normalization and later environment changes cannot reassign the startup test grant', () => {
  runIsolated({ ...configured, MULCH_TEST_COMPLIMENTARY_EMAIL: '  ' + scopedUser.email.toUpperCase() + '  ' }, `
    assert.equal(config.TEST_COMPLIMENTARY_IDENTITY.email, scoped.email);
    const sql = access.COMPLIMENTARY_SQL;
    process.env.MULCH_TEST_COMPLIMENTARY_USER_ID = legacy.id;
    process.env.MULCH_TEST_COMPLIMENTARY_EMAIL = 'changed-fixture@example.invalid';
    process.env.MULCH_TEST_COMPLIMENTARY_SHOP_DOMAIN = 'changed-fixture.myshopify.com';
    assert.equal((await import(${JSON.stringify(configUrl)})).TEST_COMPLIMENTARY_IDENTITY.shopDomain, shopDomain);
    assert.equal(access.COMPLIMENTARY_SQL, sql);
    assert.equal(access.complimentaryStoreDomainAllowed(scoped, shopDomain), true);
    assert.equal(access.complimentaryStoreDomainAllowed(scoped, process.env.MULCH_TEST_COMPLIMENTARY_SHOP_DOMAIN), false);
    assert.throws(() => { config.TEST_COMPLIMENTARY_IDENTITY.shopDomain = 'changed-fixture.myshopify.com'; }, TypeError);
    assert.throws(() => { config.COMPLIMENTARY_IDENTITIES.pop(); }, TypeError);
  `);
});

test('domain helper and store recognition require exact scoped identity and domain without broadening legacy', () => {
  runIsolated(configured, `
    assert.equal(access.complimentaryStoreDomainAllowed(legacy, 'any-fixture.myshopify.com'), true);
    assert.equal(access.complimentaryStoreDomainAllowed(scoped, shopDomain), true);
    const row = { owner_id: scoped.id, shop_domain: shopDomain, complimentary_access: true };
    assert.equal(access.isComplimentaryStore(row, scoped), true);
    assert.equal(access.isComplimentaryStore(row), true);
    for (const domain of [undefined, null, '', 'other-fixture.myshopify.com', shopDomain.toUpperCase(), 'https://' + shopDomain, shopDomain + '/']) {
      assert.equal(access.complimentaryStoreDomainAllowed(scoped, domain), false);
      assert.equal(access.isComplimentaryStore({ ...row, shop_domain: domain }, scoped), false);
      assert.equal(access.isComplimentaryStore({ ...row, shop_domain: domain }), false);
    }
    for (const user of [null, {}, { ...scoped, id: legacy.id }, { ...scoped, email: legacy.email },
      { ...scoped, email: scoped.email.toUpperCase() }, { ...scoped, id: '00000000-0000-4000-8000-000000000099', role: 'admin' }]) {
      assert.equal(access.complimentaryStoreDomainAllowed(user, shopDomain), false);
      if (user) assert.equal(access.isComplimentaryStore(row, user), false);
    }
    assert.equal(access.isComplimentaryStore({ ...row, complimentary_access: false }, scoped), false);
    assert.equal(access.isComplimentaryStore({ ...row, owner_id: legacy.id }, scoped), false);
  `);
});

test('both grants provision one stable binding and look up only the current user, bound or unbound', () => {
  runIsolated(configured, `
    for (const user of [legacy, scoped]) {
      for (const storeId of [null, '00000000-0000-4000-8000-000000000040']) {
        const queries = [];
        const pool = { async query(sql, values) {
          queries.push({ sql, values });
          if (sql.startsWith('INSERT')) {
            assert.deepEqual(values, [user.id, user.email, 'mulch-complimentary-premium:' + user.id]);
            assert.match(sql, /SELECT id,id,\\$3/);
            assert.match(sql, /auth_provider='email' AND email_verified_at IS NOT NULL/);
            assert.match(sql, /ON CONFLICT DO NOTHING/);
            assert.doesNotMatch(sql, /DO UPDATE|SET store_id|now\\(\\)\\s*\\+/);
            return { rows: [] };
          }
          assert.deepEqual(values, [user.id]);
          assert.match(sql, /WHERE e\\.user_id=\\$1 AND \\(\\(/);
          assert.match(sql, /e\\.store_id IS NULL OR s\\.id IS NOT NULL/);
          return { rows: [{ id: user.id, store_id: storeId }] };
        } };
        const result = await access.complimentaryPremiumAccess(pool, user);
        assert.equal(queries.length, 2);
        assert.equal(result.accessSource, 'complimentary');
        assert.equal(result.hasAccess, true);
        assert.deepEqual(result.entitlements, [{ id: user.id, storeId, plan: 'premium', status: 'active', source: 'complimentary' }]);
        assert.match(result.verification.message, /no expiry/);
        assert.equal(await owner.ownerAdministratorAccess({ query() { throw new Error('No admin grant'); } }, user), null);
      }
    }
    const pool = { query() { throw new Error('Mismatched identity cannot query'); } };
    for (const user of [null, {}, { ...scoped, id: legacy.id }, { ...scoped, email: legacy.email },
      { ...scoped, id: '00000000-0000-4000-8000-000000000099', role: 'admin' }]) {
      assert.equal(await access.complimentaryPremiumAccess(pool, user), null);
    }
  `);
});

test('missing or revoked entitlement lookup fails closed without updating or reassigning it', () => {
  runIsolated(configured, `
    for (const user of [legacy, scoped]) {
      const queries = [];
      const pool = { async query(sql, values) { queries.push({ sql, values }); return { rows: [] }; } };
      assert.equal(await access.complimentaryPremiumAccess(pool, user), null);
      assert.equal(queries.length, 2);
      assert.match(queries[0].sql, /ON CONFLICT DO NOTHING/);
      assert.doesNotMatch(queries.map(query => query.sql).join(' '), /DO UPDATE|SET active|SET store_id/);
    }
  `);
});

test('second store-scoped test complimentary identity works independently and blocks duplicates', () => {
  const secondFixture = {
    MULCH_TEST_COMPLIMENTARY_2_USER_ID: '00000000-0000-4000-8000-000000000031',
    MULCH_TEST_COMPLIMENTARY_2_EMAIL: 'test-complimentary-2-fixture@example.invalid',
    MULCH_TEST_COMPLIMENTARY_2_SHOP_DOMAIN: 'second-scoped-fixture.myshopify.com'
  };
  runIsolated({ ...configured, ...secondFixture }, `
    assert.deepEqual(config.TEST_COMPLIMENTARY_2_IDENTITY, {
      userId: '00000000-0000-4000-8000-000000000031',
      email: 'test-complimentary-2-fixture@example.invalid',
      shopDomain: 'second-scoped-fixture.myshopify.com'
    });
    assert.deepEqual(config.COMPLIMENTARY_IDENTITIES, [
      config.COMPLIMENTARY_IDENTITY, config.TEST_COMPLIMENTARY_IDENTITY, config.TEST_COMPLIMENTARY_2_IDENTITY
    ]);
    const secondUser = { id: '00000000-0000-4000-8000-000000000031', email: 'test-complimentary-2-fixture@example.invalid' };
    assert.equal(access.complimentaryStoreDomainAllowed(secondUser, 'second-scoped-fixture.myshopify.com'), true);
    assert.equal(access.complimentaryStoreDomainAllowed(secondUser, shopDomain), false);
    assert.equal(access.complimentaryStoreDomainAllowed(scoped, 'second-scoped-fixture.myshopify.com'), false);
  `);
  runIsolated({ ...configured, ...secondFixture, MULCH_TEST_COMPLIMENTARY_2_EMAIL: scopedUser.email }, `
    assert.equal(config.TEST_COMPLIMENTARY_2_IDENTITY, null);
    assert.deepEqual(config.COMPLIMENTARY_IDENTITIES, [config.COMPLIMENTARY_IDENTITY, config.TEST_COMPLIMENTARY_IDENTITY]);
  `);
});
