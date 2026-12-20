import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createCheckoutDomainRenderProvider, createCheckoutDomainProbe,
  CHECKOUT_DOMAIN_RENDER_SERVICE as SERVICE, CHECKOUT_DOMAIN_RENDER_OWNER as OWNER } from '../src/checkout-domains-provider.js';

// All transports are synthetic. No provider credential or external DNS/TLS call.
const HOST = 'checkout.domains-fixture.com', PRIMARY = 'domains-fixture.com';
const TARGET = 'mulch-domains-fixture.onrender.com', IP = '216.24.57.1';
const ENV = { MULCH_CHECKOUT_DOMAINS_RENDER_API_KEY: 'synthetic-domains-read-key',
  MULCH_CHECKOUT_DOMAINS_RENDER_TARGET: TARGET, MULCH_CHECKOUT_DOMAINS_RENDER_KEY_SERVICE_ID: SERVICE,
  MULCH_CHECKOUT_DOMAINS_RENDER_READ_ONLY_CONFIRMED: 'yes' };
const service = () => ({ id: SERVICE, ownerId: OWNER, type: 'web_service', suspended: 'not_suspended', serviceDetails: { url: `https://${TARGET}` } });
const domain = () => ({ id: 'cdm_synthetic_domains', name: HOST, domainType: 'subdomain', verificationStatus: 'verified', redirectForName: '', server: { id: SERVICE, name: 'PRIVATE_SERVER' }, privateField: 'PRIVATE_PROVIDER_OBJECT' });
const unavailable = { code: 'checkout_domain_provider_unavailable', status: 503 };
function adapter(handler, env = ENV, timeout = 30) {
  const calls = [];
  const provider = createCheckoutDomainRenderProvider({ env, requestTimeoutMs: timeout, fetchImpl: async (url, options) => {
    calls.push({ url, options }); return handler(url, options, calls.length);
  } });
  return { provider, calls };
}

test('default domain provider requires a separate explicitly pinned read credential and never reads broad keys', async () => {
  for (const patch of [
    { MULCH_CHECKOUT_DOMAINS_RENDER_API_KEY: undefined },
    { MULCH_CHECKOUT_DOMAINS_RENDER_API_KEY: 'with whitespace' },
    { MULCH_CHECKOUT_DOMAINS_RENDER_TARGET: 'https://unrelated.onrender.com' },
    { MULCH_CHECKOUT_DOMAINS_RENDER_KEY_SERVICE_ID: 'srv_unrelated' },
    { MULCH_CHECKOUT_DOMAINS_RENDER_READ_ONLY_CONFIRMED: undefined },
    { RENDER_API_KEY: ENV.MULCH_CHECKOUT_DOMAINS_RENDER_API_KEY },
    { MULCH_RENDER_DEPLOYMENT_API_KEY: ENV.MULCH_CHECKOUT_DOMAINS_RENDER_API_KEY }
  ]) {
    const { provider, calls } = adapter(() => { throw new Error('No request expected'); }, { ...ENV, ...patch });
    assert.equal(provider.configured, false); assert.equal(provider.mutationsApproved, false);
    await assert.rejects(provider.service(), unavailable); assert.equal(calls.length, 0);
    assert.ok(provider.requirements.length); assert.doesNotMatch(JSON.stringify(provider), /synthetic-domains-read-key/);
  }
  const broadOnly = adapter(() => { throw new Error('No request'); }, { ...ENV, MULCH_CHECKOUT_DOMAINS_RENDER_API_KEY: undefined, RENDER_API_KEY: 'broad-fixture-key' });
  assert.equal(broadOnly.provider.configured, false);
});
test('default Render adapter ignores mutation options, uses only fixed official GET paths, and projects no provider objects', async () => {
  const { provider, calls } = adapter(url => Response.json(url.endsWith(`/services/${SERVICE}`) ? service() : domain()), {
    ...ENV, MULCH_CHECKOUT_DOMAINS_PROVIDER_MUTATIONS_APPROVED: 'yes', MULCH_CHECKOUT_DOMAINS_COST_APPROVED: 'yes'
  });
  assert.equal(calls.length, 0); assert.equal(provider.configured, true);
  const value = await provider.domain(HOST, { method: 'DELETE', body: { name: 'attacker.com' } });
  assert.deepEqual(value, { id: 'cdm_synthetic_domains', name: HOST, domainType: 'subdomain', redirectForName: '', verificationStatus: 'verified', server: { id: SERVICE } });
  assert.equal(calls.length, 3); assert.equal(provider.register, undefined); assert.equal(provider.verify, undefined);
  for (const { url, options } of calls) {
    assert.ok([`https://api.render.com/v1/services/${SERVICE}`, `https://api.render.com/v1/services/${SERVICE}/custom-domains/${HOST}`].includes(url));
    assert.equal(options.method, 'GET'); assert.equal(options.redirect, 'error'); assert.equal(options.body, undefined);
    assert.equal(options.headers.Authorization, `Bearer ${ENV.MULCH_CHECKOUT_DOMAINS_RENDER_API_KEY}`);
  }
  assert.doesNotMatch(JSON.stringify(value), /PRIVATE_|synthetic-domains-read-key/);
});
test('Render domain missing is not service missing; every domain read rechecks exact service ownership', async () => {
  const missing = adapter(url => url.endsWith(`/services/${SERVICE}`) ? Response.json(service()) : new Response('PRIVATE_MISSING', { status: 404 }));
  assert.equal(await missing.provider.domain(HOST), null); assert.equal(missing.calls.length, 3);
  const missingService = adapter(() => new Response('PRIVATE_SERVICE', { status: 404 }));
  await assert.rejects(missingService.provider.domain(HOST), unavailable); assert.equal(missingService.calls.length, 1);
  const rebound = adapter((url, options, n) => Response.json(url.endsWith(`/services/${SERVICE}`) ? { ...service(), ownerId: n === 3 ? 'tea_attacker' : OWNER } : domain()));
  await assert.rejects(rebound.provider.domain(HOST), unavailable); assert.equal(rebound.calls.length, 3);
});
test('Render service shape and canonical origin changes are refused without exposing upstream data', async () => {
  for (const patch of [{ id: 'srv_attacker' }, { ownerId: 'tea_attacker' }, { suspended: 'suspended' }, { type: 'static_site' },
    { serviceDetails: { url: 'https://attacker.onrender.com' } }, { serviceDetails: { url: `http://${TARGET}` } },
    { serviceDetails: { url: `https://${TARGET}:8443` } }, { serviceDetails: { url: `https://user:PRIVATE_KEY@${TARGET}` } },
    { serviceDetails: { url: `https://${TARGET}/private?secret=yes` } }]) {
    const { provider } = adapter(() => Response.json({ ...service(), ...patch }));
    await assert.rejects(provider.service(), error => error.code === unavailable.code && !/PRIVATE_|attacker|secret/.test(error.message));
  }
});
test('Render domain alias, service, hostname and verification shape cannot escape the exact permanent binding', async () => {
  for (const patch of [{ name: 'attacker.com' }, { domainType: 'apex' }, { redirectForName: 'attacker.com' },
    { verificationStatus: 'healthy' }, { server: { id: 'srv_attacker' } }, { server: null }, { id: '../private' }, { id: '' }, { redirectForName: null }]) {
    const { provider } = adapter(url => Response.json(url.endsWith(`/services/${SERVICE}`) ? service() : { ...domain(), ...patch }));
    await assert.rejects(provider.domain(HOST), unavailable);
  }
});
test('Render errors, redirects, wrong success statuses, malformed and oversized bodies are sanitized and never retried', async () => {
  for (const status of [201, 202, 301, 302, 400, 401, 403, 410, 429, 500, 503]) {
    const { provider, calls } = adapter(() => new Response('PRIVATE_PROVIDER_CREDENTIAL', { status }));
    await assert.rejects(provider.service(), error => error.code === unavailable.code && !error.message.includes('PRIVATE_'));
    assert.equal(calls.length, 1);
  }
  for (const text of ['PRIVATE_NOT_JSON', JSON.stringify({ ...service(), private: 'A'.repeat(70000) })]) {
    const { provider, calls } = adapter(() => new Response(text));
    await assert.rejects(provider.service(), unavailable); assert.equal(calls.length, 1);
  }
});
test('Render headers and streaming body waits are bounded even when the synthetic transport ignores AbortSignal', async () => {
  for (const handler of [() => new Promise(() => {}), () => new Response(new ReadableStream({ start() {} }))]) {
    const { provider, calls } = adapter(handler, ENV, 20);
    const before = Date.now(); await assert.rejects(provider.service(), unavailable);
    assert.ok(Date.now() - before < 500); assert.equal(calls.length, 1); assert.equal(calls[0].options.signal.aborted, true);
  }
});

function dnsFixture() {
  const state = { txt: [['challenge-', 'fixture']], cname: [`${TARGET}.`], v6: [], targetIPs: [IP], hostIPs: [IP], caa: [], primaryCAA: [], error: null };
  const calls = [];
  const resolver = Object.fromEntries(['resolveTxt', 'resolveCname', 'resolve6', 'resolve4', 'resolveCaa'].map(method => [method, async name => {
    calls.push({ method, name }); if (state.error) throw state.error;
    if (method === 'resolveTxt') return state.txt;
    if (method === 'resolveCname') return state.cname;
    if (method === 'resolve6') return state.v6;
    if (method === 'resolve4') return name === TARGET ? state.targetIPs : state.hostIPs;
    return name === PRIMARY ? state.primaryCAA : state.caa;
  }]));
  const probe = createCheckoutDomainProbe({ resolver, connect() { throw new Error('No TLS expected'); }, dnsTimeoutMs: 20 });
  const check = signal => probe.dns({ hostname: HOST, target: TARGET, challenge: 'challenge-fixture', primaryDomain: PRIMARY, signal });
  return { state, calls, probe, check };
}
test('DNS ownership proof, direct target and public address overlap are required before any TLS connection', async () => {
  const f = dnsFixture(); assert.equal((await f.check()).target, true);
  f.state.txt = [['wrong']]; assert.equal((await f.check()).ownership, false);
  for (const [key, values, reason] of [
    ['v6', ['2606:4700::1'], 'aaaa_present'], ['cname', ['unrelated.onrender.com'], 'cname_mismatch'],
    ['cname', ['alias.domains-fixture.com'], 'cname_mismatch'], ['cname', [TARGET, TARGET], 'cname_mismatch'],
    ['cname', [HOST], 'cname_mismatch'], ['cname', ['http://127.0.0.1'], 'cname_mismatch'],
    ['targetIPs', ['169.254.169.254'], 'address_mismatch'], ['hostIPs', ['127.0.0.1'], 'address_mismatch'],
    ['hostIPs', ['216.24.57.2'], 'address_mismatch'], ['hostIPs', [], 'address_mismatch']
  ]) {
    const check = dnsFixture(); check.state[key] = values;
    const result = await check.check(); assert.equal(result.target, false); assert.equal(result.reason, reason); assert.deepEqual(result.addresses, []);
  }
});
test('DNS CAA readiness accepts unrestricted/both Render authorities and blocks restrictive or critical policies', async () => {
  const f = dnsFixture(); assert.equal((await f.check()).target, true);
  f.state.caa = [{ critical: 0, issue: 'letsencrypt.org' }, { critical: 0, issue: 'pki.goog' }];
  f.state.primaryCAA = [{ critical: 0, iodef: 'mailto:security@domains-fixture.com' }]; assert.equal((await f.check()).target, true);
  for (const policy of [[{ critical: 0, issue: 'other-ca.com' }], [{ critical: 0, issue: '' }],
    [{ critical: 0, issue: 'letsencrypt.org' }], [{ critical: 128, unknown: 'critical-policy' }]]) {
    const check = dnsFixture(); check.state.primaryCAA = policy;
    const result = await check.check(); assert.equal(result.target, false); assert.equal(result.reason, 'caa_restricted');
  }
});
test('DNS malformed records, resolver outages, missing answers, explicit abort and noncooperative resolver are bounded', async () => {
  for (const patch of [{ txt: ['not-an-array'] }, { txt: [['A'.repeat(4097)]] }, { targetIPs: Array(33).fill(IP) },
    { caa: [{ critical: 0, issue: 'letsencrypt.org', iodef: 'ambiguous' }] }, { caa: [{ critical: '0', issue: 'pki.goog' }] },
    { error: Object.assign(new Error('PRIVATE_RESOLVER_CONFIG'), { code: 'ESERVFAIL' }) }]) {
    const f = dnsFixture(); Object.assign(f.state, patch); await assert.rejects(f.check(), unavailable);
  }
  const missing = dnsFixture(); missing.state.error = Object.assign(new Error('Missing'), { code: 'ENODATA' });
  assert.equal((await missing.check()).ownership, false);
  const aborted = dnsFixture(), controller = new AbortController(); controller.abort();
  await assert.rejects(aborted.check(controller.signal), unavailable); assert.equal(aborted.calls.length, 0);
  const never = createCheckoutDomainProbe({ resolver: { resolveTxt() { return new Promise(() => {}); } }, dnsTimeoutMs: 20 });
  const before = Date.now(); await assert.rejects(never.dns({ hostname: HOST, target: TARGET, challenge: 'challenge' }), unavailable);
  assert.ok(Date.now() - before < 500);
});

const certificate = () => ({ subjectaltname: `DNS:${HOST}`, valid_from: new Date(Date.now() - 60000).toUTCString(),
  valid_to: new Date(Date.now() + 86400000).toUTCString(), fingerprint256: Array(32).fill('AA').join(':') });
function tlsFixture({ alter = () => {}, emit = 'secureConnect', timeout = 30, controller } = {}) {
  const calls = [], sockets = [];
  const probe = createCheckoutDomainProbe({ tlsTimeoutMs: timeout, connect(options) {
    const socket = new EventEmitter(); socket.authorized = true; socket.destroyed = false;
    const cert = certificate(); alter(socket, cert, options);
    socket.getPeerCertificate = () => cert; socket.destroy = () => { socket.destroyed = true; };
    socket.setTimeout = () => {}; calls.push(options); sockets.push(socket);
    if (controller) controller.abort();
    if (emit) setImmediate(() => socket.emit(emit, emit === 'error' ? new Error('PRIVATE_TLS_CONFIG') : undefined));
    return socket;
  } });
  return { probe, calls, sockets };
}
test('TLS authenticates every observed pinned IPv4 with exact SNI and returns the most conservative certificate window', async () => {
  const f = tlsFixture({ alter(socket, cert, options) {
    if (options.host === '216.24.57.2') cert.valid_to = new Date(Date.now() + 3600000).toUTCString();
  } });
  const value = await f.probe.certificate({ hostname: HOST, addresses: [IP, '216.24.57.2', IP] });
  assert.equal(value.authorized, true); assert.equal(value.hostname, HOST); assert.ok(Date.parse(value.notAfter) < Date.now() + 7200000);
  assert.equal(f.calls.length, 2); assert.ok(f.sockets.every(socket => socket.destroyed));
  for (const options of f.calls) {
    assert.ok([IP, '216.24.57.2'].includes(options.host)); assert.equal(options.servername, HOST); assert.equal(options.port, 443);
    assert.equal(options.rejectUnauthorized, true); assert.equal(options.minVersion, 'TLSv1.2'); assert.equal(options.lookup, undefined);
  }
  assert.doesNotMatch(JSON.stringify(value), /subjectaltname|PRIVATE_TLS/);
});
test('TLS rejects wrong identity, untrusted chains, stale/invalid windows or missing fingerprint on any address', async () => {
  for (const alter of [(socket) => { socket.authorized = false; }, (socket, cert) => { cert.subjectaltname = 'DNS:attacker.com'; },
    (socket, cert) => { cert.valid_from = 'invalid'; }, (socket, cert) => { cert.valid_to = 'invalid'; },
    (socket, cert) => { cert.valid_from = new Date(Date.now() + 60000).toUTCString(); },
    (socket, cert) => { cert.valid_to = new Date(Date.now() + 60000).toUTCString(); },
    (socket, cert) => { cert.fingerprint256 = ''; }]) {
    const f = tlsFixture({ alter }); await assert.rejects(f.probe.certificate({ hostname: HOST, addresses: [IP] }), unavailable);
    assert.ok(f.sockets.every(socket => socket.destroyed));
  }
  const failedSecond = tlsFixture({ alter(socket, cert, options) { if (options.host !== IP) socket.authorized = false; } });
  await assert.rejects(failedSecond.probe.certificate({ hostname: HOST, addresses: [IP, '216.24.57.2'] }), unavailable);
  assert.ok(failedSecond.sockets.every(socket => socket.destroyed));
});
test('TLS close, socket error, no callback and abort-during-connect cannot leak sockets or hang verification', async () => {
  for (const emit of ['close', 'error', null]) {
    const f = tlsFixture({ emit, timeout: 20 }); const before = Date.now();
    await assert.rejects(f.probe.certificate({ hostname: HOST, addresses: [IP] }), unavailable);
    assert.ok(Date.now() - before < 500); assert.ok(f.sockets.every(socket => socket.destroyed));
  }
  const controller = new AbortController(), f = tlsFixture({ controller, emit: null });
  await assert.rejects(f.probe.certificate({ hostname: HOST, addresses: [IP], signal: controller.signal }), unavailable);
  assert.ok(f.sockets.every(socket => socket.destroyed));
  const privateIP = tlsFixture();
  await assert.rejects(privateIP.probe.certificate({ hostname: HOST, addresses: ['127.0.0.1'] }), unavailable);
  assert.equal(privateIP.calls.length, 0);
});
