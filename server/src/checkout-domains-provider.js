import { Resolver } from 'node:dns/promises';
import { isIP } from 'node:net';
import tls from 'node:tls';
import { fail } from './security.js';

// Official contracts checked 2026-12-20 (no native requests were made):
// https://api-docs.render.com/reference/retrieve-service.md
// https://api-docs.render.com/reference/retrieve-custom-domain.md
// https://render.com/docs/api-keys
// https://render.com/docs/custom-domains
// https://render.com/docs/configure-other-dns
// https://api-docs.render.com/reference/create-custom-domain.md (201: array)
// https://api-docs.render.com/reference/refresh-custom-domain (202: accepted)
export const CHECKOUT_DOMAIN_RENDER_SERVICE = 'srv-dc3mffl9el5s738v1960';
export const CHECKOUT_DOMAIN_RENDER_OWNER = 'tea-dbtall6k1f9s73bbkdog';
const unavailable = () => fail('checkout_domain_provider_unavailable', 'Checkout domain provider verification is unavailable. No native success is implied.', 503);
const boundedMs = (value, maximum) => Number.isInteger(value) && value > 0 && value <= maximum ? value : maximum;
async function abortable(work, signal) {
  signal.throwIfAborted();
  let abort;
  try {
    return await Promise.race([Promise.resolve().then(work), new Promise((_, reject) => {
      abort = () => reject(new Error('Domain verification interrupted'));
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    })]);
  } finally { signal.removeEventListener('abort', abort); }
}
function linkedSignal(signal, ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return { signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
    close() { clearTimeout(timer); controller.abort(); } };
}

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
  const [a, b, c] = value.split('.').map(Number);
  return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
    || (a === 192 && b === 0) || (a === 192 && b === 88 && c === 99)
    || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)))
    || (a === 203 && b === 0 && c === 113));
}

/** Read-only unless provisioning credentials are explicitly configured. Existing
 * native credentials may be deliberately reviewed and configured under separate
 * domain settings; their value is never discovered or used as an implicit fallback.
 * Render's documented scopes are workspace/resource-type, not per-service.
 * Application transport pins every path and checks service ownership; operator
 * confirmation is not native scope proof. No broad/deployment key fallback,
 * service mutation, domain purchase/deletion, DNS edits or secret discovery.
 */
export function createCheckoutDomainRenderProvider({ env = {}, fetchImpl = globalThis.fetch, requestTimeoutMs = 5000 } = {}) {
  const key = env.MULCH_CHECKOUT_DOMAINS_RENDER_API_KEY;
  const target = checkoutDomainRenderTarget(env.MULCH_CHECKOUT_DOMAINS_RENDER_TARGET);
  const keyValid = typeof key === 'string' && /^[\x21-\x7e]{1,4096}$/.test(key);
  const readAndProvision = env.MULCH_CHECKOUT_DOMAINS_RENDER_READ_AND_PROVISION_CONFIRMED === 'yes';
  const existingKeyApproved = readAndProvision && env.MULCH_CHECKOUT_DOMAINS_RENDER_EXISTING_KEY_APPROVED === 'yes';
  const reused = keyValid && Object.entries(env).some(([name, value]) => name !== 'MULCH_CHECKOUT_DOMAINS_RENDER_API_KEY'
    && /RENDER.*KEY/.test(name) && typeof value === 'string' && value === key);
  const provisionKey = env.MULCH_CHECKOUT_DOMAINS_RENDER_PROVISION_API_KEY;
  const provisionKeyValid = typeof provisionKey === 'string' && /^[\x21-\x7e]{1,4096}$/.test(provisionKey);
  const provisionKeyReused = provisionKeyValid && Object.entries(env).some(([name, value]) => name !== 'MULCH_CHECKOUT_DOMAINS_RENDER_PROVISION_API_KEY'
    && /RENDER.*KEY/.test(name) && typeof value === 'string' && value === provisionKey);
  const requirements = Object.freeze([
    ...(!target ? ['render_target_required'] : []),
    ...(!keyValid ? ['separate_render_read_key_required'] : []),
    ...(reused && !existingKeyApproved ? ['deployment_key_reuse_forbidden'] : []),
    ...(env.MULCH_CHECKOUT_DOMAINS_RENDER_KEY_SERVICE_ID !== CHECKOUT_DOMAIN_RENDER_SERVICE ? ['exact_service_key_pin_required'] : []),
    ...(env.MULCH_CHECKOUT_DOMAINS_RENDER_READ_ONLY_CONFIRMED !== 'yes' && !readAndProvision ? ['read_only_key_confirmation_required'] : [])
  ]);
  const configured = requirements.length === 0 && typeof fetchImpl === 'function';
  const provisioningRequirements = Object.freeze([
    ...(!provisionKeyValid ? ['separate_render_provision_key_required'] : []),
    ...(provisionKeyReused && !existingKeyApproved ? ['provision_key_reuse_forbidden'] : []),
    ...(env.MULCH_CHECKOUT_DOMAINS_RENDER_PROVISION_KEY_SERVICE_ID !== CHECKOUT_DOMAIN_RENDER_SERVICE ? ['exact_provision_service_pin_required'] : []),
    ...(env.MULCH_CHECKOUT_DOMAINS_RENDER_PROVISION_PERMISSIONS_CONFIRMED !== 'yes' ? ['provision_permissions_confirmation_required'] : []),
    ...(env.MULCH_CHECKOUT_DOMAINS_RENDER_CAPACITY_EXCLUSIVE_WRITER_CONFIRMED !== 'yes' ? ['domain_capacity_exclusive_writer_required'] : []),
    ...(env.MULCH_CHECKOUT_DOMAINS_PROVIDER_MUTATIONS_APPROVED !== 'yes' ? ['domain_mutations_approval_required'] : []),
    ...(env.MULCH_CHECKOUT_DOMAINS_COST_APPROVED !== 'yes' ? ['domain_cost_approval_required'] : [])
  ]);
  const mutationsApproved = configured && provisioningRequirements.length === 0;
  const prefix = `/services/${CHECKOUT_DOMAIN_RENDER_SERVICE}`;
  const timeoutMs = boundedMs(requestTimeoutMs, 5000);
  async function request(path, { signal: parentSignal, missing = false, method = 'GET', body, status = 200, inventory = false } = {}) {
    if (!configured || (method !== 'GET' && !mutationsApproved)) unavailable();
    const deadline = linkedSignal(parentSignal, timeoutMs), signal = deadline.signal;
    let response;
    try {
      response = await abortable(() => fetchImpl(`https://api.render.com/v1${inventory ? path : prefix + path}`, {
        method, redirect: 'error', signal,
        headers: { Authorization: `Bearer ${method === 'GET' ? key : provisionKey}`, Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      }), signal);
      if (missing && response.status === 404) { void response.body?.cancel().catch(() => {}); return null; }
      if (response.status !== status) { void response.body?.cancel().catch(() => {}); unavailable(); }
      // 202 is only acceptance, not DNS or TLS verification. Render does not
      // document a response JSON contract here; never infer readiness from it.
      if (status === 202) { void response.body?.cancel().catch(() => {}); signal.throwIfAborted(); return null; }
      const reader = response.body?.getReader();
      if (!reader) unavailable();
      const chunks = []; let size = 0;
      try {
        while (true) {
          const part = await abortable(() => reader.read(), signal); if (part.done) break;
          size += part.value.length; if (size > 65536) unavailable();
          chunks.push(Buffer.from(part.value));
        }
      } finally { void reader.cancel().catch(() => {}); reader.releaseLock(); }
      const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      signal.throwIfAborted(); return value;
    } catch { unavailable(); } finally { deadline.close(); }
  }
  async function service(options = {}) {
    const value = await request('', { signal: options.signal });
    if (value?.id !== CHECKOUT_DOMAIN_RENDER_SERVICE || value.ownerId !== CHECKOUT_DOMAIN_RENDER_OWNER
      || value.type !== 'web_service' || value.suspended !== 'not_suspended') unavailable();
    let url; try { url = new URL(value.serviceDetails?.url); } catch { unavailable(); }
    if (url.protocol !== 'https:' || url.hostname !== target || url.port || url.username || url.password
      || url.pathname !== '/' || url.search || url.hash) unavailable();
    return { id: value.id, ownerId: value.ownerId, target, type: value.type, suspended: value.suspended };
  }
  function project(value, name) {
    if (!value || value.name !== name || value.domainType !== 'subdomain' || value.redirectForName !== ''
      || typeof value.id !== 'string' || !/^[a-zA-Z0-9_-]{1,200}$/.test(value.id)
      || !['verified', 'unverified'].includes(value.verificationStatus)
      || (value.server !== undefined && value.server?.id !== CHECKOUT_DOMAIN_RENDER_SERVICE)) unavailable();
    // Do not return provider configuration, dashboard URLs, account objects or errors.
    return { id: value.id, name, domainType: value.domainType, redirectForName: '', verificationStatus: value.verificationStatus,
      ...(value.server ? { server: { id: CHECKOUT_DOMAIN_RENDER_SERVICE } } : {}) };
  }
  async function domain(hostname, options = {}) {
    const name = checkoutDomainHostname(hostname);
    await service(options);
    const value = await request(`/custom-domains/${encodeURIComponent(name)}`, { signal: options.signal, missing: true });
    await service(options); // Do not accept a service/owner rebind during the read.
    return value === null ? null : project(value, name);
  }
  function provisionName(hostname) {
    const name = checkoutDomainHostname(hostname);
    // Never permit apex/www pairing, service aliases, wildcards or URL paths.
    if (name.split('.').length < 3 || name.startsWith('www.') || name.endsWith('.onrender.com') || name.endsWith('.myshopify.com')) unavailable();
    return name;
  }
  async function capacity(options = {}) {
    // Render documents 2/15/25 included workspace domains (Hobby/Pro/Scale),
    // but the owner API does NOT expose the plan or an atomic no-overage flag.
    // Use the minimum documented allowance (2), never an asserted larger plan.
    // Count all native domains, including apex/www aliases and unverified ones.
    // An operator must control all other workspace writers; DB serialization
    // only coordinates this application's writers, not the Render Dashboard.
    const pageSize = 50, maxCalls = 60, maxPages = 20, maxServices = 100, maxDomains = 2000;
    const deadline = linkedSignal(options.signal, 20000), signal = deadline.signal;
    let calls = 0;
    const readPage = async path => {
      if (++calls > maxCalls) unavailable();
      return request(path, { signal, inventory: true });
    };
    const pages = async (path, label, maximum, allowEmpty = false) => {
      const values = []; const seenCursors = new Set(); let cursor = null;
      for (let page = 0; page < maxPages; page++) {
        const suffix = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
        const batch = await readPage(`${path}${path.includes('?') ? suffix : `?limit=${pageSize}${suffix}`}`);
        if (!Array.isArray(batch) || batch.length > pageSize) unavailable();
        if (!batch.length) { if (!values.length && !allowEmpty) unavailable(); return values; }
        for (const item of batch) {
          if (typeof item?.cursor !== 'string' || !item.cursor || seenCursors.has(item.cursor)) unavailable();
          seenCursors.add(item.cursor); values.push(item);
          if (values.length > maximum) unavailable();
        }
        if (batch.length < pageSize) return values;
        cursor = batch.at(-1).cursor;
      }
      unavailable();
    };
    try {
      await service({ signal });
      const services = await pages(`/services?ownerId=${CHECKOUT_DOMAIN_RENDER_OWNER}&includePreviews=true&limit=${pageSize}`, 'services', maxServices);
      const ids = new Set(), domainIds = new Set(); let used = 0;
      for (const entry of services) {
        const value = entry?.service;
        if (value?.ownerId !== CHECKOUT_DOMAIN_RENDER_OWNER || typeof value.id !== 'string'
          || !/^srv-[a-z0-9]{20}$/.test(value.id) || ids.has(value.id)
          || !['web_service','static_site','private_service','background_worker','cron_job'].includes(value.type)) unavailable();
        ids.add(value.id);
        if (!['web_service','static_site'].includes(value.type)) continue;
        const domains = await pages(`/services/${value.id}/custom-domains?limit=${pageSize}`, 'domains', maxDomains, true);
        for (const item of domains) {
          const d = item?.customDomain;
          if (typeof d?.id !== 'string' || !/^[a-zA-Z0-9_-]{1,200}$/.test(d.id)
            || domainIds.has(d.id) || typeof d.name !== 'string' || !['apex','subdomain'].includes(d.domainType)
            || (d.server !== undefined && d.server?.id !== value.id)) unavailable();
          domainIds.add(d.id); used++;
          if (used > maxDomains) unavailable();
        }
      }
      if (!ids.has(CHECKOUT_DOMAIN_RENDER_SERVICE)) unavailable();
      await service({ signal });
      return Object.freeze({ includedLimit: 2, used, canAdd: used < 2, scope: 'workspace', conservative: true,
        inventoryComplete: true, checkedAt: new Date().toISOString() });
    } finally { deadline.close(); }
  }
  async function register(hostname, options = {}) {
    if (!mutationsApproved) unavailable();
    const name = provisionName(hostname);
    await service(options);
    if (!(await capacity(options)).canAdd) {
      fail('checkout_domain_free_capacity_exhausted', 'The conservative included custom-domain allowance is exhausted. No domain was added and no paid overage is authorized.', 409);
    }
    await service(options);
    if (options.beforeMutation) await options.beforeMutation();
    options.signal?.throwIfAborted();
    const values = await request('/custom-domains', { signal: options.signal, method: 'POST', body: { name }, status: 201 });
    // The OFFICIAL create response is an array, not a domain object. A dedicated
    // non-www subdomain must produce exactly one domain, never a paired alias.
    if (!Array.isArray(values) || values.length !== 1) unavailable();
    const created = project(values[0], name);
    if (typeof values[0].publicSuffix !== 'string' || !values[0].publicSuffix
      || typeof values[0].createdAt !== 'string' || !Number.isFinite(Date.parse(values[0].createdAt))) unavailable();
    await service(options);
    const observed = await domain(name, options);
    if (observed?.id !== created.id) unavailable();
    return observed;
  }
  async function verify(hostname, options = {}) {
    if (!mutationsApproved) unavailable();
    const name = provisionName(hostname);
    const prior = await domain(name, options);
    if (!prior || (options.domainId && options.domainId !== prior.id)) unavailable();
    if (options.beforeMutation) await options.beforeMutation();
    options.signal?.throwIfAborted();
    await request(`/custom-domains/${encodeURIComponent(name)}/verify`, { signal: options.signal, method: 'POST', status: 202 });
    await service(options);
    return Object.freeze({ triggered: true, domainId: prior.id });
  }
  return Object.freeze({ configured, requirements, provisioningRequirements, mutationsApproved, service, domain, capacity,
    ...(mutationsApproved ? { register, verify } : {}) });
}

/** DNS/TLS read-only probes. Exact direct CNAME, retained TXT, no AAAA, and public
 * canonical-target addresses are mandatory. TLS never resolves/connects to the
 * claimed hostname; it pins every observed canonical IPv4 and uses exact SNI.
 */
export function createCheckoutDomainProbe({ resolver = new Resolver({ timeout: 2000, tries: 1 }), connect = tls.connect,
  dnsTimeoutMs = 2000, tlsTimeoutMs = 5000 } = {}) {
  async function records(method, name, parentSignal) {
    const deadline = linkedSignal(parentSignal, boundedMs(dnsTimeoutMs, 2000)), signal = deadline.signal;
    try {
      const values = await abortable(() => resolver[method](name), signal);
      signal.throwIfAborted();
      if (!Array.isArray(values) || values.length > 32) unavailable();
      return values;
    } catch (error) {
      if (!signal.aborted && ['ENODATA', 'ENOTFOUND'].includes(error?.code)) return [];
      unavailable();
    } finally { deadline.close(); }
  }
  // A CNAME resolver follows the alias for the requested RR type. Also inspect
  // the merchant primary's restrictions conservatively for actionable renewal
  // readiness; no attempt is made to edit CAA or to override an issuing CA.
  async function caaAllowed(name, signal) {
    const values = await records('resolveCaa', name, signal);
    if (!values.length) return true;
    const issuers = [];
    for (const value of values) {
      if (!value || !Number.isInteger(value.critical) || value.critical < 0 || value.critical > 255) unavailable();
      const tags = Object.keys(value).filter(key => key !== 'critical');
      if (tags.length !== 1 || typeof value[tags[0]] !== 'string' || value[tags[0]].length > 4096) unavailable();
      const tag = tags[0];
      if (!['issue', 'issuewild', 'iodef'].includes(tag) && (value.critical & 128)) return false;
      if (tag === 'issue') issuers.push(value.issue.trim().toLowerCase());
    }
    return !issuers.length || ['letsencrypt.org', 'pki.goog'].every(authority => issuers.includes(authority));
  }
  async function dns({ hostname, challenge, target, primaryDomain, signal }) {
    hostname = checkoutDomainHostname(hostname);
    if (checkoutDomainRenderTarget(target) !== target || typeof challenge !== 'string' || !challenge || challenge.length > 4096) unavailable();
    if (primaryDomain !== undefined) {
      primaryDomain = checkoutDomainHostname(primaryDomain);
      if (!hostname.endsWith(`.${primaryDomain}`)) unavailable();
    }
    const txt = await records('resolveTxt', `_mulch-checkout.${hostname}`, signal);
    if (txt.some(record => !Array.isArray(record) || record.some(part => typeof part !== 'string') || record.join('').length > 4096)) unavailable();
    if (!txt.some(record => record.join('') === challenge)) return { ownership: false, target: false, addresses: [], reason: 'ownership_required' };
    const blocked = reason => ({ ownership: true, target: false, addresses: [], reason });
    if ((await records('resolve6', hostname, signal)).length) return blocked('aaaa_present');
    const cname = await records('resolveCname', hostname, signal);
    if (cname.length !== 1 || typeof cname[0] !== 'string') return blocked('cname_mismatch');
    let canonical; try { canonical = checkoutDomainHostname(cname[0].replace(/\.$/, '')); } catch { return blocked('cname_mismatch'); }
    if (canonical !== target) return blocked('cname_mismatch');
    const addresses = [...new Set(await records('resolve4', target, signal))];
    const hostAddresses = [...new Set(await records('resolve4', hostname, signal))];
    if (!addresses.length || !hostAddresses.length || addresses.some(ip => !checkoutDomainPublicIPv4(ip))
      || hostAddresses.some(ip => !addresses.includes(ip) || !checkoutDomainPublicIPv4(ip))) return blocked('address_mismatch');
    if (!(await caaAllowed(hostname, signal)) || (primaryDomain && !(await caaAllowed(primaryDomain, signal)))) return blocked('caa_restricted');
    return { ownership: true, target: true, addresses, reason: null };
  }
  async function certificate({ hostname, addresses, signal: parentSignal }) {
    hostname = checkoutDomainHostname(hostname);
    if (!Array.isArray(addresses) || !addresses.length || addresses.length > 32 || addresses.some(ip => !checkoutDomainPublicIPv4(ip))) unavailable();
    const controller = new AbortController();
    const deadline = linkedSignal(parentSignal ? AbortSignal.any([parentSignal, controller.signal]) : controller.signal, boundedMs(tlsTimeoutMs, 5000));
    const signal = deadline.signal;
    const handshake = address => new Promise((resolve, reject) => {
      let socket; let done = false;
      const finish = (error, value) => {
        if (done) return; done = true;
        signal.removeEventListener('abort', abort); socket?.destroy();
        error ? reject(error) : resolve(value);
      };
      const abort = () => finish(new Error('Domain verification interrupted'));
      try {
        signal.throwIfAborted();
        socket = connect({ host: address, port: 443, servername: hostname, rejectUnauthorized: true,
          minVersion: 'TLSv1.2', checkServerIdentity: tls.checkServerIdentity });
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) { abort(); return; }
        socket.setTimeout(boundedMs(tlsTimeoutMs, 5000), abort);
        socket.once('error', error => finish(error));
        socket.once('close', () => { if (!done) finish(new Error('TLS connection closed')); });
        socket.once('secureConnect', () => {
          try {
            const cert = socket.getPeerCertificate();
            const before = new Date(cert.valid_from).getTime(), after = new Date(cert.valid_to).getTime();
            if (socket.authorized !== true || tls.checkServerIdentity(hostname, cert)
              || !Number.isFinite(before) || before > Date.now() || !Number.isFinite(after) || after <= Date.now() + 300000
              || !/^([0-9A-Fa-f]{2}:){31}[0-9A-Fa-f]{2}$/.test(cert.fingerprint256 || '')) return finish(new Error('TLS identity unavailable'));
            finish(null, { notBefore: before, notAfter: after, fingerprint: cert.fingerprint256 });
          } catch (error) { finish(error); }
        });
      } catch (error) { finish(error); }
    });
    try {
      const values = await Promise.all([...new Set(addresses)].map(handshake));
      signal.throwIfAborted();
      return { authorized: true, hostname, notBefore: new Date(Math.max(...values.map(value => value.notBefore))).toISOString(),
        notAfter: new Date(Math.min(...values.map(value => value.notAfter))).toISOString(), fingerprint: values[0].fingerprint };
    } catch { unavailable(); } finally { controller.abort(); deadline.close(); }
  }
  return Object.freeze({ dns, certificate });
}
