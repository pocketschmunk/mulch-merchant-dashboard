import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { EventEmitter } from 'node:events';
import { Pool } from 'pg';
import { createCheckoutDomains, checkoutDomainProvisioningSchemaReady } from '../src/checkout-domains.js';
import { createCheckoutDomainRenderProvider, createCheckoutDomainProbe, CHECKOUT_DOMAIN_RENDER_SERVICE as SERVICE,
  CHECKOUT_DOMAIN_RENDER_OWNER as OWNER } from '../src/checkout-domains-provider.js';
import { errorResponse, fail } from '../src/security.js';

// This suite exercises the real controller, real SQL and concrete Render HTTP
// adapter. Shopify/DNS/TLS facts are explicitly synthetic: NEVER native proof.
const DATABASE = process.env.TEST_DATABASE_URL;
const APP = 'https://merchant.mulchcheckout.com', PRIMARY = 'domains-postgres.com';
const TARGET = 'mulch-domains-postgres.onrender.com';
const ENV = { APP_ORIGIN: APP, MULCH_CHECKOUT_DOMAINS_ENABLED: 'yes', MULCH_CHECKOUT_DOMAINS_RENDER_TARGET: TARGET,
  MULCH_CHECKOUT_DOMAINS_RENDER_API_KEY: 'isolated-domain-read-key', MULCH_CHECKOUT_DOMAINS_RENDER_KEY_SERVICE_ID: SERVICE,
  MULCH_CHECKOUT_DOMAINS_RENDER_READ_ONLY_CONFIRMED: 'yes', MULCH_CHECKOUT_DOMAINS_RENDER_PROVISION_API_KEY: 'isolated-domain-provision-key',
  MULCH_CHECKOUT_DOMAINS_RENDER_PROVISION_KEY_SERVICE_ID: SERVICE, MULCH_CHECKOUT_DOMAINS_RENDER_PROVISION_PERMISSIONS_CONFIRMED: 'yes',
  MULCH_CHECKOUT_DOMAINS_RENDER_CAPACITY_EXCLUSIVE_WRITER_CONFIRMED: 'yes',
  MULCH_CHECKOUT_DOMAINS_PROVIDER_MUTATIONS_APPROVED: 'yes', MULCH_CHECKOUT_DOMAINS_COST_APPROVED: 'yes' };
function guard(value) {
  const u = new URL(value);
  assert.ok(['postgres:', 'postgresql:'].includes(u.protocol) && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)
    && /(test|isolated|temp)/i.test(u.pathname) && !u.search && !u.hash, 'Only an explicit loopback test-named database is permitted');
}
async function listen(server) { await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); return `http://127.0.0.1:${server.address().port}`; }
async function close(server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
const service = () => ({ id: SERVICE, ownerId: OWNER, type: 'web_service', suspended: 'not_suspended', serviceDetails: { url: `https://${TARGET}` } });
const nativeDomain = hostname => ({ id: `cdm_${hostname.split('.')[0]}`, name: hostname, domainType: 'subdomain', redirectForName: '',
  publicSuffix: 'com', createdAt: new Date().toISOString(), verificationStatus: 'unverified', server: { id: SERVICE } });

test('isolated domain provisioning: controller/HTTP/SQL ownership, receipts, uncertainty and free capacity',
  { skip: !DATABASE ? 'Run with tools/test-isolated.sh and TEST_DATABASE_URL.' : false }, async t => {
    guard(DATABASE);
    const schema = `mulch_domain_provision_${randomUUID().replaceAll('-', '')}`;
    const admin = new Pool({ connectionString: DATABASE, max: 1 });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const pool = new Pool({ connectionString: DATABASE, max: 12, options: `-c search_path=${schema}` });
    let providerServer, appServer;
    t.after(async () => { if (appServer) await close(appServer); if (providerServer) await close(providerServer);
      await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
    await pool.query(await readFile(new URL('../migrations/000_auth.sql', import.meta.url), 'utf8'));
    await pool.query(await readFile(new URL('../migrations/001_entitlements.sql', import.meta.url), 'utf8'));
    await pool.query('CREATE TABLE mulch_schema_migrations(version integer PRIMARY KEY)');
    await pool.query(await readFile(new URL('../migrations/002_app.sql', import.meta.url), 'utf8'));
    await pool.query(await readFile(new URL('../migrations/015_checkout_domains.sql', import.meta.url), 'utf8'));
    const migration = await readFile(new URL('../migrations/029_customer_domain_provisioning.sql', import.meta.url), 'utf8');
    await pool.query(migration); await pool.query(migration);
    assert.equal(await checkoutDomainProvisioningSchemaReady(pool), true);
    const calls = [], native = new Map(), sessions = new Map();
    const state = { uncertainAdd: false, uncertainVerify: false, capacityDomains: 0, ownedTxt: true, dnsChangedAfterFirst: false, dnsChecks: 0, certificateValid: true };
    providerServer = createServer(async (req, res) => {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString('utf8');
      calls.push({ method: req.method, url: req.url, body, authorization: req.headers.authorization });
      const u = new URL(req.url, 'http://provider-fixture.invalid');
      const respond = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(value === undefined ? undefined : JSON.stringify(value)); };
      if (u.pathname === '/v1/services') return respond(200, [{ service: service(), cursor: 'exact-service' }]);
      if (u.pathname === `/v1/services/${SERVICE}`) return respond(200, service());
      if (u.pathname === `/v1/services/${SERVICE}/custom-domains` && req.method === 'GET') {
        return respond(200, [...native.values(), ...Array.from({ length: state.capacityDomains }, (_, i) => ({ ...nativeDomain(`capacity-${i}.${PRIMARY}`), id: `cdm_capacity_${i}` }))]
          .map(d => ({ customDomain: d, cursor: d.id })));
      }
      if (u.pathname === `/v1/services/${SERVICE}/custom-domains` && req.method === 'POST') {
        assert.equal(req.headers.authorization, `Bearer ${ENV.MULCH_CHECKOUT_DOMAINS_RENDER_PROVISION_API_KEY}`);
        const input = JSON.parse(body); assert.deepEqual(Object.keys(input), ['name']);
        if (state.uncertainAdd) { req.socket.destroy(); return; }
        const d = nativeDomain(input.name); native.set(d.name, d); return respond(201, [d]);
      }
      const match = new RegExp(`^/v1/services/${SERVICE}/custom-domains/([^/]+)(/verify)?$`).exec(u.pathname);
      if (match) {
        const d = native.get(match[1]); if (!d) return respond(404);
        if (match[2] && req.method === 'POST') { if (state.uncertainVerify) { req.socket.destroy(); return; } return respond(202); }
        return respond(200, d);
      }
      respond(404);
    });
    const providerBase = await listen(providerServer);
    function provider() { return createCheckoutDomainRenderProvider({ env: ENV, fetchImpl: (url, options) => {
      assert.ok(url.startsWith('https://api.render.com/v1/'));
      return fetch(providerBase + new URL(url).pathname + new URL(url).search, options);
    } }); }
    const models = { async storeRow(owner, id, client = pool, lock = false) {
      const row = (await client.query(`SELECT s.*,e.paid_until,e.verification_expires_at,false AS owner_admin_access,
        EXISTS(SELECT 1 FROM mulch_app_consents c WHERE c.store_id=s.id AND c.user_id=s.owner_id) AS consent
        FROM mulch_app_stores s JOIN mulch_entitlements e ON e.store_id=s.id AND e.user_id=s.owner_id AND e.active=true
        WHERE s.id=$1 AND s.owner_id=$2 ${lock ? 'FOR UPDATE OF s' : ''}`, [id, owner])).rows[0];
      if (!row) fail('not_found', 'Owned store unavailable.', 404);
      return row;
    } };
    const shopify = { async withCheckoutOwnership(row, authorize, work) {
      await authorize(); return work({ shop: row.shop_domain, shopId: 'gid://shopify/Shop/987654', deadline: Date.now() + 24000,
        async read(query) { assert.match(query, /myshopifyDomain primaryDomain/); return { shop: { id: 'gid://shopify/Shop/987654',
          myshopifyDomain: row.shop_domain, primaryDomain: { host: PRIMARY } } }; } });
    } };
    const resolver = {
      async resolveTxt(name) { state.dnsChecks++;
        if (!state.ownedTxt || (state.dnsChangedAfterFirst && state.dnsChecks > 1)) return [['unowned']];
        const host = name.replace(/^_mulch-checkout\./, '');
        const saved = (await pool.query('SELECT challenge FROM mulch_checkout_domains WHERE hostname=$1', [host])).rows[0];
        return saved ? [[saved.challenge]] : [];
      },
      async resolve6() { return []; }, async resolveCname() { return [TARGET]; }, async resolve4() { return ['216.24.57.1']; }, async resolveCaa() { return []; }
    };
    const probe = createCheckoutDomainProbe({ resolver, connect(options) {
      assert.equal(options.host, '216.24.57.1'); assert.equal(options.rejectUnauthorized, true);
      const socket = new EventEmitter(); socket.authorized = state.certificateValid;
      socket.destroy = () => {}; socket.setTimeout = () => {};
      socket.getPeerCertificate = () => ({ subjectaltname: `DNS:${options.servername}`, valid_from: new Date(Date.now() - 60000).toUTCString(),
        valid_to: new Date(Date.now() + 86400000).toUTCString(), fingerprint256: Array(32).fill('AA').join(':') });
      setImmediate(() => socket.emit('secureConnect')); return socket;
    } });
    const entitlements = { async access(user) { return { hasAccess: (await pool.query(`SELECT 1 FROM mulch_entitlements WHERE user_id=$1 AND active=true
      AND paid_until>clock_timestamp() AND verification_expires_at>clock_timestamp()`, [user.id])).rows.length > 0 }; } };
    let runtime = createCheckoutDomains({ pool, env: ENV, models, shopify, entitlements, provider: provider(), probe });
    appServer = createServer(async (req, res) => {
      try {
        const url = new URL(req.url, APP);
        const session = sessions.get(req.headers['x-test-session']);
        const id = /^\/api\/stores\/([^/]+)\//.exec(url.pathname)?.[1];
        const row = session && id ? await models.storeRow(session.user.id, id) : null;
        // Parent-owned session/CSRF boundary represented without auth bypass.
        if (req.method === 'POST' && session && req.headers['x-csrf-token'] !== session.csrf) {
          res.writeHead(403); res.end(JSON.stringify({ error: 'csrf_invalid' })); return;
        }
        if (!(await runtime.handle(req, res, url, { session, row }))) { res.writeHead(404); res.end('{}'); }
      } catch (e) { errorResponse(res, e); }
    });
    const appBase = await listen(appServer);
    async function merchant(label) {
      const owner = randomUUID(), id = randomUUID(), session = { user: { id: owner, email: `${label}@${PRIMARY}` }, csrf: `csrf-${label}` };
      await pool.query(`INSERT INTO mulch_users(id,email,name,auth_provider,email_verified_at) VALUES($1,$2,$3,'email',clock_timestamp())`, [owner, session.user.email, label]);
      await pool.query('INSERT INTO mulch_app_stores(id,owner_id,name,shop_domain,country) VALUES($1,$2,$3,$4,\'US\')', [id, owner, label, `${label}.myshopify.com`]);
      await pool.query(`INSERT INTO mulch_entitlements(id,user_id,provider_membership_id,provider_member_id,provider_user_id,provider_account_id,
        provider_variant_id,payment_id,plan,status,active,store_id,paid_until,verified_at,verification_expires_at)
        VALUES($1,$2,$3,'member','user','biz_Isolated','variant','payment','standard','active',true,$4,clock_timestamp()+interval '1 day',clock_timestamp(),clock_timestamp()+interval '1 hour')`, [randomUUID(), owner, `mem_${label}`, id]);
      await pool.query('INSERT INTO mulch_app_consents(id,store_id,user_id,policy_version) VALUES($1,$2,$3,\'isolated-policy\')', [randomUUID(), id, owner]);
      sessions.set(label, session); return { label, id, session, row: await models.storeRow(owner, id), hostname: `${label}.${PRIMARY}` };
    }
    async function request(m, action = '', body, { session = m.label, origin = APP, host = 'merchant.mulchcheckout.com', csrf = m.session.csrf } = {}) {
      const path = `/api/stores/${m.id}/checkout-domain${action ? '/' + action : ''}`;
      return new Promise((resolve, reject) => {
        const req = httpRequest(appBase + path, { method: body === undefined ? 'GET' : 'POST', headers: { Host: host, Origin: origin,
          'X-Test-Session': session, 'X-CSRF-Token': csrf, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) } }, res => {
          const chunks = []; res.on('data', c => chunks.push(c)); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
        }); req.on('error', reject); req.end(body === undefined ? undefined : JSON.stringify(body));
      });
    }
    const cooldown = async m => pool.query('UPDATE mulch_checkout_domains SET next_check_at=clock_timestamp() WHERE store_id=$1', [m.id]);
    const claim = m => request(m, 'claim', { hostname: m.hostname, confirmed: true });
    const provision = async m => { await cooldown(m); return request(m, 'provision', { confirmed: true, costAcknowledged: true }); };
    const saved = async m => (await pool.query('SELECT * FROM mulch_checkout_domains WHERE store_id=$1', [m.id])).rows[0];
    const posts = () => calls.filter(c => c.method === 'POST');
    const first = await merchant('first');

    await t.test('chosen-host setup is owned, authenticated, CSRF-protected and never mutates Render on claim or Verify', async () => {
      assert.equal((await claim(first)).status, 201);
      assert.equal((await request(first, 'provision', { confirmed: true, costAcknowledged: true }, { origin: 'https://attacker.com' })).status, 403);
      assert.equal((await request(first, 'provision', { confirmed: true, costAcknowledged: true }, { csrf: 'forged' })).status, 403);
      assert.equal((await request(first, 'provision', { confirmed: false, costAcknowledged: true })).status, 409);
      assert.equal((await request(first, 'provision', { confirmed: true, costAcknowledged: true, hostname: 'attacker.com' })).status, 400);
      const result = await request(first, 'verify', {}); assert.equal(result.status, 200);
      assert.equal(result.body.domain.issue, 'domain_registration_required'); assert.equal(result.body.nativeVerified, false);
      assert.equal(posts().length, 0);
      assert.equal((await request(first, '', undefined, { session: 'unknown' })).status, 404);
      const other = await merchant('foreign');
      assert.equal((await request(first, '', undefined, { session: other.label })).status, 404);
      const collision = await request(other, 'claim', { hostname: first.hostname, confirmed: true });
      assert.equal(collision.status, 409); assert.equal(await saved(other), undefined);
    });
    await t.test('actual provision performs exact-service HTTP calls after durable SQL intents, records acceptance, and never claims TLS from 202', async () => {
      const result = await provision(first); assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.equal(result.body.domain.issue, 'render_unverified'); assert.equal(result.body.available, false); assert.equal(result.body.nativeVerified, false);
      assert.equal(posts().length, 2); assert.equal(posts()[0].url, `/v1/services/${SERVICE}/custom-domains`);
      assert.equal(posts()[1].url, `/v1/services/${SERVICE}/custom-domains/${first.hostname}/verify`);
      const d = await saved(first); assert.ok(d.registration_started_at); assert.equal(d.provider_domain_id, 'cdm_first');
      const ops = (await pool.query('SELECT * FROM mulch_checkout_domain_provisioning_operations WHERE store_id=$1 ORDER BY operation', [first.id])).rows;
      const receipts = (await pool.query('SELECT * FROM mulch_checkout_domain_provisioning_receipts WHERE store_id=$1 ORDER BY operation', [first.id])).rows;
      assert.deepEqual(ops.map(o => o.operation), ['register', 'verify']); assert.deepEqual(receipts.map(r => r.outcome), ['registered', 'verification_triggered']);
      assert.ok(ops.every(o => o.owner_id === first.session.user.id && o.hostname === first.hostname && /^[a-f0-9]{64}$/.test(o.claim_hash) && o.merchant_confirmed && o.cost_acknowledged));
      assert.ok(ops.every(o => receipts.find(r => r.operation_id === o.id).observed_at >= o.started_at));
      assert.equal(d.verified_until, null); await assert.rejects(runtime.resolveHost(first.hostname), { code: 'not_found' });
      await provision(first); assert.equal(posts().length, 2, 'Native verification is not blindly retried');
    });
    await t.test('immutable native receipts and exact ownership constraints reject changes, deletes and foreign binding', async () => {
      const d = await saved(first);
      await assert.rejects(pool.query('UPDATE mulch_checkout_domain_provisioning_operations SET owner_id=$1 WHERE domain_id=$2', [randomUUID(), d.id]), { code: '23514' });
      await assert.rejects(pool.query('DELETE FROM mulch_checkout_domain_provisioning_receipts WHERE domain_id=$1', [d.id]), { code: '23514' });
      await assert.rejects(pool.query('UPDATE mulch_checkout_domains SET hostname=$1 WHERE id=$2', ['hijacked.domains-postgres.com', d.id]), { code: '23514' });
      await assert.rejects(pool.query('UPDATE mulch_checkout_domains SET registration_started_at=NULL WHERE id=$1', [d.id]), { code: '23514' });
      const other = await merchant('constraint');
      assert.equal((await claim(other)).status, 201); const otherDomain = await saved(other);
      await assert.rejects(pool.query(`INSERT INTO mulch_checkout_domain_provisioning_operations
        (id,domain_id,store_id,owner_id,shop_domain,hostname,render_service_id,render_owner_id,canonical_target,operation,claim_hash,dns_proof_hash,merchant_confirmed,cost_acknowledged)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'verify',$10,$10,true,true)`, [randomUUID(), otherDomain.id,first.id,first.session.user.id,first.row.shop_domain,
        'wrong.domains-postgres.com',SERVICE,OWNER,TARGET,'a'.repeat(64)]), { code: '23503' });
    });
    await t.test('valid native fixture plus DNS/TLS grants only bounded exact-store routing; stale/unknown/cross-store hosts and paid expiry are rejected', async () => {
      native.get(first.hostname).verificationStatus = 'verified'; state.certificateValid = false;
      await cooldown(first); const bad = await request(first, 'verify', {}); assert.equal(bad.body.domain.issue, 'tls_unhealthy');
      state.certificateValid = true; await cooldown(first); const good = await request(first, 'verify', {});
      assert.equal(good.body.nativeVerified, true, 'Synthetic certificate only: this assertion is NOT live native proof');
      const binding = await runtime.resolveHost(first.hostname); assert.equal(binding.storeId, first.id);
      await assert.rejects(runtime.guardHost({ headers: { host: first.hostname, 'x-forwarded-host': 'attacker.com' } }, new URL(`/checkout/store/${randomUUID()}`, APP)), { code: 'not_found' });
      await assert.rejects(runtime.guardHost({ headers: { host: 'unknown.domains-postgres.com', 'x-forwarded-host': first.hostname } }, new URL('/checkout', APP)), { code: 'not_found' });
      await pool.query("UPDATE mulch_entitlements SET paid_until=clock_timestamp()-interval '1 second' WHERE store_id=$1", [first.id]);
      await assert.rejects(runtime.resolveHost(first.hostname), { code: 'subscription_required' });
      await pool.query("UPDATE mulch_entitlements SET paid_until=clock_timestamp()+interval '1 day' WHERE store_id=$1", [first.id]);
      await pool.query("UPDATE mulch_checkout_domains SET state='blocked',issue='verification_unavailable',verified_until=NULL WHERE store_id=$1", [first.id]);
      await assert.rejects(runtime.resolveHost(first.hostname), { code: 'not_found' });
      assert.equal((await request(first, 'disable', { confirmed: true })).status, 200);
      assert.equal((await saved(first)).state, 'disabled'); assert.equal(posts().length, 2);
    });
    await t.test('unknown native add survives restart and cannot be retried; original marker remains immutable', async () => {
      const m = await merchant('uncertain'); assert.equal((await claim(m)).status, 201);
      state.uncertainAdd = true;
      const before = posts().length, result = await provision(m); assert.equal(result.body.domain.issue, 'registration_unknown');
      assert.equal(result.body.available, false); assert.equal(posts().length, before + 1);
      const original = await saved(m); assert.ok(original.registration_started_at);
      assert.equal((await pool.query('SELECT 1 FROM mulch_checkout_domain_provisioning_receipts WHERE store_id=$1', [m.id])).rows.length, 0);
      runtime = createCheckoutDomains({ pool, env: ENV, models, shopify, entitlements, provider: provider(), probe });
      const again = await provision(m); assert.equal(again.body.domain.issue, 'registration_unknown'); assert.equal(posts().length, before + 1);
      assert.equal((await saved(m)).registration_started_at.toISOString(), original.registration_started_at.toISOString());
      state.uncertainAdd = false;
    });
    await t.test('unknown native verification keeps the original domain ID and durable attempt; a replaced domain is never accepted', async () => {
      const m = await merchant('verifyunknown'); assert.equal((await claim(m)).status, 201);
      native.set(m.hostname, nativeDomain(m.hostname)); state.uncertainVerify = true;
      const before = posts().length, result = await provision(m);
      assert.equal(result.body.domain.issue, 'registration_unknown'); assert.equal(posts().length, before + 1);
      assert.equal((await saved(m)).provider_domain_id, 'cdm_verifyunknown');
      assert.equal((await pool.query('SELECT 1 FROM mulch_checkout_domain_provisioning_operations WHERE store_id=$1 AND operation=\'verify\'', [m.id])).rows.length, 1);
      assert.equal((await pool.query('SELECT 1 FROM mulch_checkout_domain_provisioning_receipts WHERE store_id=$1', [m.id])).rows.length, 0);
      state.uncertainVerify = false; await provision(m); assert.equal(posts().length, before + 1);
      native.get(m.hostname).id = 'cdm_replacement'; native.get(m.hostname).verificationStatus = 'verified';
      await cooldown(m); const replaced = await request(m, 'verify', {}); assert.equal(replaced.body.domain.issue, 'binding_changed');
      assert.equal(replaced.body.nativeVerified, false); assert.equal((await saved(m)).provider_domain_id, 'cdm_verifyunknown');
      native.delete(m.hostname); // Isolated synthetic provider state, not a live deletion.
    });
    await t.test('unowned or rebound DNS creates no native attempt or receipt', async () => {
      for (const label of ['unowned', 'rebound']) {
        const m = await merchant(label); assert.equal((await claim(m)).status, 201); state.dnsChecks = 0;
        state.ownedTxt = label !== 'unowned'; state.dnsChangedAfterFirst = label === 'rebound';
        const before = posts().length, result = await provision(m); assert.equal(result.body.nativeVerified, false);
        assert.equal(posts().length, before); assert.equal((await saved(m)).registration_started_at, null);
        assert.equal((await pool.query('SELECT 1 FROM mulch_checkout_domain_provisioning_operations WHERE store_id=$1', [m.id])).rows.length, 0);
        state.ownedTxt = true; state.dnsChangedAfterFirst = false;
      }
    });
    await t.test('native free-capacity exhaustion and another workspace writer block before provider mutation', async () => {
      const m = await merchant('capacity'); assert.equal((await claim(m)).status, 201); state.capacityDomains = 2;
      const before = posts().length, result = await provision(m); assert.equal(result.status, 409);
      assert.equal(result.body.error, 'checkout_domain_free_capacity_exhausted'); assert.equal(posts().length, before);
      assert.equal((await saved(m)).registration_started_at, null);
      assert.equal((await pool.query('SELECT 1 FROM mulch_checkout_domain_provisioning_operations WHERE store_id=$1', [m.id])).rows.length, 0);
      state.capacityDomains = 0;
      const locked = await pool.connect();
      try {
        await locked.query('SELECT pg_advisory_lock(hashtext($1))', [`mulch-domains:${OWNER}`]);
        const busy = await provision(m); assert.equal(busy.status, 409); assert.equal(busy.body.error, 'checkout_domain_provisioning_busy');
        assert.equal(posts().length, before);
      } finally { await locked.query('SELECT pg_advisory_unlock(hashtext($1))', [`mulch-domains:${OWNER}`]); locked.release(); }
    });
  });
