import { Resolver } from 'node:dns/promises';
import { isIP } from 'node:net';
import tls from 'node:tls';
import { fail } from './security.js';

// Official contracts, read 2026-12-10:
// https://api-docs.render.com/reference/create-custom-domain.md
// https://api-docs.render.com/reference/retrieve-custom-domain.md
// https://api-docs.render.com/reference/refresh-custom-domain
// https://render.com/docs/custom-domains
// https://render.com/docs/configure-other-dns
export const CHECKOUT_DOMAIN_RENDER_SERVICE = 'srv-dc3mffl9el5s738v1960';
export const CHECKOUT_DOMAIN_RENDER_OWNER = 'tea-dbtall6k1f9s73bbkdog';
const unavailable = () => fail('checkout_domain_provider_unavailable', 'Checkout domain provider verification is unavailable. No native success is implied.', 503);

export function checkoutDomainHostname(value) {
  if (typeof value !== 'string' || value.length > 253 || value !== value.trim() || /[^a-zA-Z0-9.-]/.test(value)) {
    fail('invalid_checkout_domain', 'Use an ASCII checkout hostname, not a URL, wildcard, IP address or port.');
  }
  const host = value.toLowerCase();
  const parts = host.split('.');
  if (parts.length < 2 || parts.some(part => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))
    || !/^[a-z]{2,63}$/.test(parts.at(-1)) || isIP(host)
    || /(?:^|\.)(?:localhost|local|internal|invalid|test|example|home|lan|onion)$/.test(host)
    || /(?:^|\.)(?:localtest\.me|lvh\.me|nip\.io|sslip\.io)$/.test(host)) {
    fail('invalid_checkout_domain', 'Use a public, non-reserved DNS hostname.');
  }
  return host;
}
export function checkoutDomainRenderTarget(value) {
  try {
    const host = checkoutDomainHostname(value);
    return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.onrender\.com$/.test(host) ? host : null;
  } catch { return null; }
}
export function checkoutDomainPublicIPv4(value) {
  if (isIP(value) !== 4) return false;
  const octets = value.split('.').map(Number);
  const [a, b, c] = octets;
  // Reject special-use, documentation, multicast, metadata and private ranges.
  return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
    || (a === 192 && b === 0) || (a === 192 && b === 88 && c === 99)
    || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)))
    || (a === 203 && b === 0 && c === 113));
}

/** No constructor I/O. Only the fixed service can be read or modified. No delete,
 * service update, DNS write, plan purchase or financial operation exists here.
 * A scoped Render key with service read and custom-domain permissions is enough;
 * registration may incur Render domain overage, so approval is separately pinned.
 */
export function createCheckoutDomainRenderProvider({ env = {}, fetchImpl = globalThis.fetch } = {}) {
  const key = env.MULCH_CHECKOUT_DOMAINS_RENDER_API_KEY;
  const target = checkoutDomainRenderTarget(env.MULCH_CHECKOUT_DOMAINS_RENDER_TARGET);
  const configured = typeof key === 'string' && key.length > 0 && !!target && typeof fetchImpl === 'function';
  const mutationsApproved = env.MULCH_CHECKOUT_DOMAINS_PROVIDER_MUTATIONS_APPROVED === 'yes'
    && env.MULCH_CHECKOUT_DOMAINS_COST_APPROVED === 'yes';
  const prefix = `/services/${CHECKOUT_DOMAIN_RENDER_SERVICE}`;
  async function request(path, { method = 'GET', body, signal, missing = false } = {}) {
    if (!configured || (method !== 'GET' && !mutationsApproved)) unavailable();
    try {
      const response = await fetchImpl(`https://api.render.com/v1${prefix}${path}`, {
        method, redirect: 'error', signal: signal || AbortSignal.timeout(5000),
        headers: { Authorization: `Bearer ${key}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {})
      });
      if (missing && response.status === 404) return null;
      if (![200, 201, 202].includes(response.status)) unavailable();
      if (response.status === 202) { await response.body?.cancel(); return { triggered: true }; }
      // Bounded response; never return upstream error bodies or credentials.
      const reader = response.body?.getReader();
      if (!reader) unavailable();
      const chunks = []; let size = 0;
      try {
        while (true) {
          const part = await reader.read(); if (part.done) break;
          size += part.value.length; if (size > 65536) { await reader.cancel(); unavailable(); }
          chunks.push(Buffer.from(part.value));
        }
      } finally { reader.releaseLock(); }
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch { unavailable(); }
  }
  async function service(options) {
    const value = await request('', options);
    if (value?.id !== CHECKOUT_DOMAIN_RENDER_SERVICE || value.ownerId !== CHECKOUT_DOMAIN_RENDER_OWNER
      || value.type !== 'web_service' || value.suspended !== 'not_suspended') unavailable();
    let url; try { url = new URL(value.serviceDetails?.url); } catch { unavailable(); }
    if (url.protocol !== 'https:' || url.hostname !== target || url.port || url.username || url.password
      || url.pathname !== '/' || url.search || url.hash) unavailable();
    return { id: value.id, ownerId: value.ownerId, target, type: value.type, suspended: value.suspended };
  }
  const path = hostname => `/custom-domains/${encodeURIComponent(checkoutDomainHostname(hostname))}`;
  async function domain(hostname, options = {}) {
    await service(options);
    return request(path(hostname), { ...options, missing: true });
  }
  async function register(hostname, options = {}) {
    if (!mutationsApproved) unavailable();
    await service(options);
    const name = checkoutDomainHostname(hostname);
    const value = await request('/custom-domains', { ...options, method: 'POST', body: { name } });
    // Render creates arrays and can implicitly pair apex/www domains. The
    // controller admits only a non-www subdomain and never routes an alias.
    if (!Array.isArray(value) || value.length !== 1 || value[0]?.name !== name) unavailable();
    return value[0];
  }
  async function verify(hostname, options = {}) {
    if (!mutationsApproved) unavailable();
    await service(options);
    return request(`${path(hostname)}/verify`, { ...options, method: 'POST' });
  }
  return Object.freeze({ configured, mutationsApproved, service, domain, register, verify });
}

/** DNS only until an exact canonical-target CNAME and TXT challenge are proved.
 * TLS connects to a pinned public IPv4 of that canonical target, NEVER the
 * user-supplied hostname's IP. No HTTP redirects, ports, URLs or forwarding are
 * followed. The SNI/certificate identity is still the exact claimed hostname.
 */
export function createCheckoutDomainProbe({ resolver = new Resolver({ timeout: 2000, tries: 1 }), connect = tls.connect } = {}) {
  async function records(method, name, signal) {
    signal?.throwIfAborted();
    try {
      const values = await resolver[method](name);
      signal?.throwIfAborted();
      if (!Array.isArray(values) || values.length > 32) unavailable();
      return values;
    } catch (error) {
      if (['ENODATA', 'ENOTFOUND'].includes(error?.code)) return [];
      throw error;
    }
  }
  async function dns({ hostname, challenge, target, signal }) {
    hostname = checkoutDomainHostname(hostname);
    if (checkoutDomainRenderTarget(target) !== target) unavailable();
    const txt = await records('resolveTxt', `_mulch-checkout.${hostname}`, signal);
    if (txt.some(record => !Array.isArray(record) || record.some(part => typeof part !== 'string') || record.join('').length > 4096)) unavailable();
    const ownership = txt.some(record => record.join('') === challenge);
    if (!ownership) return { ownership: false, target: false, addresses: [] };
    if ((await records('resolve6', hostname, signal)).length) return { ownership: true, target: false, addresses: [] };
    let current = hostname; const seen = new Set([hostname]);
    for (let step = 0; step < 4 && current !== target; step++) {
      const next = await records('resolveCname', current, signal);
      if (next.length !== 1) return { ownership: true, target: false, addresses: [] };
      current = checkoutDomainHostname(next[0].replace(/\.$/, ''));
      if (seen.has(current)) return { ownership: true, target: false, addresses: [] };
      seen.add(current);
    }
    if (current !== target) return { ownership: true, target: false, addresses: [] };
    const addresses = [...new Set(await records('resolve4', target, signal))];
    const hostAddresses = await records('resolve4', hostname, signal);
    if (!addresses.length || !hostAddresses.length || addresses.some(ip => !checkoutDomainPublicIPv4(ip))
      || hostAddresses.some(ip => !addresses.includes(ip) || !checkoutDomainPublicIPv4(ip))) {
      return { ownership: true, target: false, addresses: [] };
    }
    return { ownership: true, target: true, addresses };
  }
  async function certificate({ hostname, addresses, signal }) {
    hostname = checkoutDomainHostname(hostname);
    if (!Array.isArray(addresses) || !addresses.length || addresses.length > 32 || addresses.some(ip => !checkoutDomainPublicIPv4(ip))) unavailable();
    return new Promise((resolve, reject) => {
      let socket; let done = false;
      const finish = (error, value) => {
        if (done) return; done = true;
        signal?.removeEventListener('abort', abort); socket?.destroy();
        error ? reject(error) : resolve(value);
      };
      const abort = () => finish(new Error('Domain verification aborted'));
      try {
        signal?.throwIfAborted();
        socket = connect({ host: addresses[0], port: 443, servername: hostname, rejectUnauthorized: true,
          minVersion: 'TLSv1.2', checkServerIdentity: tls.checkServerIdentity });
        signal?.addEventListener('abort', abort, { once: true });
        socket.setTimeout(5000, () => finish(new Error('TLS verification timeout')));
        socket.once('error', error => finish(error));
        socket.once('close', () => { if (!done) finish(new Error('TLS connection closed')); });
        socket.once('secureConnect', () => {
          const cert = socket.getPeerCertificate();
          if (socket.authorized !== true || tls.checkServerIdentity(hostname, cert)) return finish(new Error('TLS identity unavailable'));
          finish(null, { authorized: true, hostname, notBefore: new Date(cert.valid_from).toISOString(),
            notAfter: new Date(cert.valid_to).toISOString(), fingerprint: cert.fingerprint256 });
        });
      } catch (error) { finish(error); }
    });
  }
  return Object.freeze({ dns, certificate });
}
