import { createHash, createHmac, randomUUID } from 'node:crypto';
import { minor } from '@mulch/merchant-fees/src/policy.js';
import { object, uuid, readBody, send, fail, errorResponse } from './security.js';
import { CustomerTrackingRepository } from './customer-tracking-repository.js';
import { createCustomerTrackingCapi, trackingProviderConsent, validateTrackingDestination, createTrackingDestinationVault, trackingBrowserCommand } from './customer-tracking-capi.js';
import { renderCustomerTrackingScript } from './customer-tracking-script.js';

export const CUSTOMER_TRACKING_POLICY = 'mulch-tracking-2026-12-10';
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const PUBLIC_ROUTE = new RegExp(`^/api/tracking/stores/(${UUID})/(script\\.js|consent|events|revoke|receipt)$`, 'i');
const PRIVATE_ROUTE = new RegExp(`^/api/stores/(${UUID})/customer-tracking(?:/(statistics|destinations)(?:/(${UUID})(?:/(verify|disconnect))?)?)?$`, 'i');
export const isCustomerTrackingPublicPath = pathname => typeof pathname === 'string' && PUBLIC_ROUTE.test(pathname);
const hash = value => createHash('sha256').update(value).digest('hex');
const time = value => new Date(value).getTime();
const token = req => {
  const value = req.headers['x-mulch-tracking-token'];
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value)) fail('tracking_capability_required', 'Genuine tracking-session access is required.', 403);
  return value;
};
function exactOrigin(value) {
  try { const url = new URL(value); return url.protocol === 'https:' && url.origin === value && !url.username && !url.password && !url.port
    && !/^(localhost|127\.|0\.|10\.|192\.168\.|169\.254\.|\[)/i.test(url.hostname) ? value : null; } catch { return null; }
}
function consentInput(input) {
  object(input, ['requestId','policyVersion','analytics','googleAnalytics','metaAds','adUserData','adPersonalization','googleAds','browserTags'],
    ['requestId','policyVersion','analytics','googleAnalytics','metaAds','adUserData','adPersonalization']);
  uuid(input.requestId);
  if (input.browserTags !== undefined && typeof input.browserTags !== 'boolean') fail('invalid_input','Browser tags require an explicit boolean choice.');
  if (input.googleAds !== undefined && typeof input.googleAds !== 'boolean') fail('invalid_input','Google Ads requires an explicit boolean choice.');
  if (input.googleAds === true && input.adUserData !== true) fail('invalid_input','Google Ads requires advertising-data consent.');
  if (input.policyVersion !== CUSTOMER_TRACKING_POLICY || input.analytics !== true) fail('tracking_consent_required', 'Explicit acceptance of the current analytics policy is required.', 403);
  for (const key of ['googleAnalytics','metaAds','adUserData','adPersonalization']) if (typeof input[key] !== 'boolean') fail('invalid_input', 'Each tracking purpose requires an explicit boolean choice.');
  if (input.adPersonalization && !input.adUserData) fail('invalid_input', 'Advertising personalization requires advertising-data consent.');
  return input;
}
function activeConsent(session, now = Date.now()) {
  return session?.analytics === true && !session.revoked_at && Number.isFinite(time(session.expires_at)) && time(session.expires_at) > now;
}
function safeAgent(req, consent) {
  if (!consent.metaAds) return null;
  const value = req.headers['user-agent'];
  return typeof value === 'string' && Buffer.byteLength(value) <= 512 && /^[\x20-\x7e]+$/.test(value) ? value : null;
}

/** Only immutable checkout/ledger evidence may supply conversion money. Inclusive
 * tax has no authoritative per-item net allocation: keep that purchase count-only in GA4. */
export function verifiedTrackingPurchase(proof) {
  try {
    if (!proof || proof.status !== 'succeeded' || !/^pay_[A-Za-z0-9]{1,100}$/.test(proof.payment_id || '')
      || proof.gross_minor !== proof.checkout_gross_minor || proof.tax_minor !== proof.checkout_tax_minor
      || proof.actual_fee_minor !== proof.fee_minor || proof.refunded_minor !== '0'
      || minor(proof.gross_minor) <= 0n || minor(proof.tax_minor) > minor(proof.gross_minor)
      || minor(proof.fee_minor) <= 0n || minor(proof.fee_minor) >= minor(proof.gross_minor)) return null;
    const summary = proof.summary;
    if (summary?.currency !== 'usd' || !Array.isArray(summary.items) || summary.items.length < 1 || summary.items.length > 10) return null;
    const seen = new Set();
    const items = summary.items.map(item => {
      if (!/^gid:\/\/shopify\/ProductVariant\/[1-9][0-9]{0,19}$/.test(item.variantId || '') || seen.has(item.variantId)
        || !Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 20) throw new Error('Invalid item');
      seen.add(item.variantId); return { variantId: item.variantId, quantity: item.quantity };
    });
    const result = { currency: 'USD', gross_minor: proof.gross_minor, items, net_goods_verified: false };
    const monetary = ['goodsMinor','shippingMinor','priceMinor','grossMinor','taxMinor','taxMode'];
    // Older receipts may have verified gross money only. Never invent their net item prices.
    if (!monetary.some(key => Object.hasOwn(summary, key))) return result;
    if (summary.grossMinor !== proof.gross_minor || summary.taxMinor !== proof.tax_minor || !['exclusive','inclusive'].includes(summary.taxMode)) return null;
    if ((proof.checkout_price_minor !== undefined && proof.checkout_price_minor !== summary.priceMinor)
      || (proof.checkout_tax_mode !== undefined && proof.checkout_tax_mode !== summary.taxMode)) return null;
    const goods = minor(summary.goodsMinor), shipping = minor(summary.shippingMinor), price = minor(summary.priceMinor), tax = minor(summary.taxMinor);
    const itemTotal = summary.items.reduce((sum, item) => sum + minor(item.unitPriceMinor) * BigInt(item.quantity), 0n);
    const discounted = Object.hasOwn(summary, 'discountMinor') || Object.hasOwn(summary, 'originalGoodsMinor');
    const discount = discounted ? minor(summary.discountMinor) : 0n;
    if ((discounted && minor(summary.originalGoodsMinor) !== itemTotal) || itemTotal !== goods + discount
      || goods + shipping !== price || price + (summary.taxMode === 'exclusive' ? tax : 0n) !== minor(proof.gross_minor)
      || (summary.addedBuyerFeeMinor !== undefined && summary.addedBuyerFeeMinor !== '0')) return null;
    // An order-level discount is not an authoritative discounted unit price.
    const net = (summary.taxMode === 'exclusive' || tax === 0n) && discount === 0n;
    return { ...result, goods_minor: summary.goodsMinor, shipping_minor: summary.shippingMinor, tax_minor: summary.taxMinor,
      net_goods_verified: net, items: items.map((item, index) => ({ ...item, ...(net ? { unitPriceMinor: summary.items[index].unitPriceMinor } : {}) })) };
  } catch { return null; }
}

/** Integration contracts:
 * storefront.publishedStore(storeId) -> {storeId, publicationId:UUID, origin:exact HTTPS,
 *   published:true, verified:true, paidAccess:true, expiresAt}. This SERVER-ONLY resolver
 *   must verify exact current publication/owned paid store (including existing admin exception).
 * shopperCheckout.authorize(checkoutId, bearer) -> the genuine original checkout row.
 * models.storeRow(userId,storeId) rechecks the existing merchant paid/owned lease.
 * provider = createCustomerTrackingCapi(...) or injected {configured,canSend(target),send(target,event,session)}.
 * repository is optional for isolated tests; production uses only pool-backed PostgreSQL below.
 * Parent invokes public matcher before generic auth, and retains session/CSRF/paid-owned
 * gates before protected handle(...,{session,row}). No general auth bypass is exported.
 */
export function createCustomerTracking({ pool, env = {}, models, storefront, shopperCheckout, provider,
  secrets, fetchImpl, repository: suppliedRepository } = {}) {
  const settings = Object.freeze({ ...env });
  const repository = suppliedRepository ?? new CustomerTrackingRepository(pool);
  const destinationVault = createTrackingDestinationVault(settings.PAYLOAD_ENCRYPTION_KEY);
  const destinationSecrets = secrets ?? { async resolveTrackingDestination(target) {
    if (!destinationVault || !(await repository.destinationsSchemaReady())) return null;
    const rows = await repository.destinationRows(target.storeId);
    const row = rows.find(value => value.provider === target.provider && value.destination_id === target.destinationId
      && (!target.id || value.id === target.id) && value.enabled && (target.verification === true || ['local_valid','verified_read','payload_valid'].includes(value.validation_state)));
    if (!row) return null;
    return { ...target, approved: true, mode: row.mode, ...row.config,
      ...(row.credentials_ciphertext ? { secret: destinationVault.open(row) } : {}) };
  } };
  const capi = provider ?? createCustomerTrackingCapi({ env: settings, secrets: destinationSecrets, fetchImpl });
  const appOrigin = exactOrigin(settings.APP_ORIGIN);
  const configured = settings.MULCH_CUSTOMER_TRACKING_ENABLED === 'yes' && !!appOrigin
    && /^[a-fA-F0-9]{64}$/.test(settings.MULCH_TRACKING_RATE_KEY || '') && !/^0{64}$/.test(settings.MULCH_TRACKING_RATE_KEY)
    && typeof storefront?.publishedStore === 'function' && (suppliedRepository || (pool?.query && pool?.connect));
  async function ready() {
    if (!configured || !(await repository.schemaReady())) fail('tracking_unavailable', 'Consent-aware tracking requires its configured exact-store authority and installed schema.', 503);
  }
  async function published(storeId, expected) {
    let proof;
    try { proof = await storefront.publishedStore(storeId); } catch { /* Fail closed, never expose underlying provider or SQL errors. */ }
    if (!proof || proof.storeId !== storeId || proof.published !== true || proof.verified !== true || proof.paidAccess !== true
      || !exactOrigin(proof.origin) || !Number.isFinite(time(proof.expiresAt)) || time(proof.expiresAt) <= Date.now()) fail('tracking_publication_unavailable', 'This exact store has no current published tracking authority.', 503);
    uuid(proof.publicationId);
    if (expected && (proof.publicationId !== expected.publication_id || proof.origin !== expected.origin)) fail('tracking_publication_changed', 'The original published store changed. Renew consent on its current storefront.', 409);
    return proof;
  }
  function cors(res, origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Mulch-Tracking-Token, X-Mulch-Checkout-Token');
    res.setHeader('Access-Control-Max-Age', '300');
  }
  async function limited(req, storeId, scope, limit) {
    const peer = req.socket?.remoteAddress || 'unknown'; // Never trust forwarded headers; no raw IP persistence.
    const key = createHmac('sha256', Buffer.from(settings.MULCH_TRACKING_RATE_KEY, 'hex'))
      .update(`tracking-security:${storeId}:${scope}:${peer}`).digest('hex');
    await repository.rateLimit(key, limit);
  }
  async function queue(repo, event, session) {
    let queued = 0;
    if (!capi?.configured || typeof capi.canSend !== 'function') return queued;
    for (const target of await repo.targets(event.store_id)) {
      if (!trackingProviderConsent(target.provider, session)) continue;
      const bound = { ...target, storeId: event.store_id };
      let available = false; try { available = await capi.canSend(bound); } catch { /* Secret resolution must not discard first-party evidence. */ }
      if (available && await repo.enqueue(event, target)) queued += 1;
    }
    return queued;
  }
  async function record(repo, session, kind, eventKey, extra = {}) {
    if (repo.ensureFunnel) await repo.ensureFunnel(session,kind,extra.checkout_id);
    const event = await repo.insertEvent({ id: randomUUID(), store_id: session.store_id, session_id: session.id,
      kind, source: kind === 'payment' ? 'verified-fee-ledger' : 'browser', event_key: eventKey,
      occurred_at: new Date().toISOString(), ...extra });
    if (!event) return { recorded: false, duplicate: true };
    return { recorded: true, duplicate: false, queued: await queue(repo, event, session),
      ...(kind !== 'payment' ? { browserCommands: await browserCommands(repo,event,session) } : {}) };
  }
  async function browserCommands(repo, event, session) {
    const commands = [];
    if (session.browser_tags !== true || !repo.reserveBrowser || typeof capi?.canUseBrowser !== 'function') return commands;
    for (const target of await repo.targets(event.store_id)) {
      if (!trackingProviderConsent(target.provider,session)) continue;
      let available = false;
      try { available = await capi.canUseBrowser({ ...target,storeId:event.store_id }); } catch { /* No provider/configuration errors leak. */ }
      if (!available) continue;
      const current = repo.destination ? await repo.destination(event.store_id,target.id,true) : null;
      if (repo.destination && (!current || current.disconnected_at || !current.enabled)) continue;
      let command;
      try { command = trackingBrowserCommand(target,event,session); } catch { continue; }
      // SQL failures must roll back; never report a browser reservation that did not commit.
      if (command && await repo.reserveBrowser(event,target)) commands.push({ ...command, expiresAt: new Date(Math.min(time(session.expires_at),Date.now()+30000)).toISOString() });
    }
    return commands;
  }
  async function consent(req, storeId, proof) {
    const input = consentInput(await readBody(req)); const capability = token(req);
    await limited(req, storeId, 'consent', 30);
    await repository.rateLimit(hash(`tracking-store-consent:${storeId}`), 300);
    return repository.transaction(async repo => {
      const now = Date.now();
      const session = await repo.createSession({ id: randomUUID(), store_id: storeId, request_id: input.requestId,
        token_hash: hash(capability), origin: proof.origin, publication_id: proof.publicationId, policy_version: CUSTOMER_TRACKING_POLICY,
        analytics: true, google_analytics: input.googleAnalytics, meta_ads: input.metaAds,
        ad_user_data: input.adUserData, ad_personalization: input.adPersonalization,
        user_agent: safeAgent(req, input), consent_at: new Date(now).toISOString(), expires_at: new Date(now + 86400000).toISOString() });
      if (!activeConsent(session)) fail('tracking_consent_expired', 'Renew consent with a new session capability.', 403);
      if (repo.saveAdsConsent) await repo.saveAdsConsent(session,input.googleAds === true,input.browserTags === true);
      const result = await record(repo, session, 'session', `session:${session.id}`);
      await published(storeId, session);
      return { sessionId: session.id, expiresAt: new Date(session.expires_at).toISOString(), policyVersion: CUSTOMER_TRACKING_POLICY, collection: 'first-party-consented', browserCommands: result.browserCommands ?? [] };
    });
  }
  async function collect(req, storeId) {
    const input = await readBody(req);
    object(input, ['kind','cartId','checkoutId'], ['kind']);
    if (!['cart','checkout','payment_attempt'].includes(input.kind)) fail('tracking_event_forbidden', 'Browser events cannot assert captured payments, revenue, fees or imported orders.', 403);
    const id = uuid(input.kind === 'cart' ? input.cartId : input.checkoutId);
    if ((input.kind === 'cart' && Object.hasOwn(input,'checkoutId')) || (input.kind !== 'cart' && Object.hasOwn(input,'cartId'))) fail('invalid_input', 'Supply only the opaque identifier for this event kind.');
    const capability = token(req); await limited(req, storeId, 'events', 120);
    return repository.transaction(async repo => {
      let session = await repo.sessionByToken(storeId, hash(capability));
      if (repo.adsConsent) session = await repo.adsConsent(session);
      if (!activeConsent(session) || req.headers.origin !== session.origin) fail('tracking_capability_required', 'An active consenting session on its exact origin is required.', 403);
      await published(storeId, session);
      if (input.kind !== 'cart') {
        const checkoutToken = req.headers['x-mulch-checkout-token'];
        if (typeof shopperCheckout?.authorize !== 'function' || typeof checkoutToken !== 'string') fail('tracking_checkout_unavailable', 'Genuine buyer checkout access is required.', 403);
        const checkout = await shopperCheckout.authorize(id, checkoutToken);
        if (checkout?.id !== id || checkout.store_id !== storeId) fail('tracking_checkout_mismatch', 'Buyer checkout access belongs to another store.', 403);
        await repo.bindCheckout(id, session);
      }
      const key = input.kind === 'cart' ? `cart:${session.id}:${id}` : `${input.kind}:${id}`;
      const result = await record(repo, session, input.kind, key, input.kind === 'cart' ? {} : { checkout_id: id });
      await published(storeId, session); return result;
    });
  }
  async function revoke(req, storeId) {
    object(await readBody(req), []); const capability = token(req);
    return repository.transaction(async repo => {
      let session = await repo.sessionByToken(storeId, hash(capability));
      if (repo.adsConsent) session = await repo.adsConsent(session);
      // Revocation remains available after unpublish, paid-access expiry or consent expiry.
      if (!session || req.headers.origin !== session.origin) fail('tracking_capability_required', 'The original session capability and origin are required.', 403);
      await repo.revokeSession(session.id); return { revoked: true };
    });
  }
  async function status(row) {
    const schemaReady = await repository.schemaReady();
    let available = !!configured && schemaReady;
    if (available) { try { await published(row.id); } catch { available = false; } }
    const destinations = [];
    if (schemaReady) for (const target of (await repository.targets(row.id)).filter(value => value.provider !== 'google_ads' && value.mode !== 'browser')) {
      const bound = { ...target, storeId: row.id }; let diagnostic = { ready: false, issue: 'credentials_unavailable' };
      try {
        if (typeof capi?.diagnose === 'function') diagnostic = await capi.diagnose(bound);
        else if (capi?.configured === true && await capi.canSend(bound)) diagnostic = { ready: true, issue: null };
      } catch { /* Never return secret resolver errors. */ }
      const issues = ['delivery_disabled','approval_missing','destination_invalid','credentials_unavailable'];
      destinations.push({ provider: target.provider, destinationId: /^[A-Za-z0-9_-]{1,100}$/.test(target.destinationId || '') ? target.destinationId : '',
        configured: diagnostic.ready === true, nativeVerified: false,
        issue: diagnostic.ready === true ? null : issues.includes(diagnostic.issue) ? diagnostic.issue : 'credentials_unavailable',
        protocol: target.provider === 'meta' ? 'meta-conversions-api' : 'ga4-measurement-protocol',
        receiptMeaning: target.provider === 'meta' ? 'provider-event-acceptance-not-attribution' : 'http-receipt-not-validation-or-reporting' });
    }
    const destinationSchemaReady = typeof repository.destinationsSchemaReady === 'function' && await repository.destinationsSchemaReady();
    const configuration = destinationSchemaReady ? await destinationConfiguration(row) : [];
    return { implemented: true, nativeVerified: false, destinationSchemaReady, configuration, credentialStorageReady: !!destinationVault, firstParty: { available, schemaReady,
      ...(!available ? { reason: 'Tracking is disabled, its exact-store authority is absent, or migration 013 is not installed.' } : {}) },
      policyVersion: CUSTOMER_TRACKING_POLICY, destinations, delivery: schemaReady ? await repository.deliveryStatistics(row.id) : [],
      receiptMeaning: 'received is transport/provider acceptance, not attributed analytics reporting',
      deliveryPolicy: { unknownOutcomeReplay: false, metaMaximumAttempts: 5, googleMaximumAttempts: 1,
        googleDestination: 'GA4 only; not a Google Ads conversion action', googleRevenue: 'Net goods value only with verified item prices; tax-inclusive or order-discounted receipts without net allocation are count-only' },
      scriptPath: `/api/tracking/stores/${row.id}/script.js`, retention: 'Consent expires after 24 hours; Mulch collects no contact details or addresses; consented provider browser tags may use cookies.' };
  }
  async function statistics(row, period = '30d') {
    await ready(); const days = { '7d': 7, '30d': 30, '90d': 90 }[period];
    if (!days) fail('invalid_input', 'Tracking period must be 7d, 30d or 90d.');
    return { period, source: 'consented-first-party-and-verified-fee-ledger', analytics: await repository.statistics(row.id, days),
      importedShopifyOrdersIncluded: false, browserPaymentsAuthoritative: false };
  }
  /** Server completion queue integration: call after original ledger reconciliation.
   * Caller supplies checkout UUID only, NEVER revenue, fees, consent booleans or payment status.
   * No financial/native calls here. Missing tracking must not change an already captured payment.
   */
  async function recordPaymentCompletion({ checkoutId } = {}) {
    uuid(checkoutId);
    if (!configured || !(await repository.schemaReady())) return { recorded: false, reason: 'tracking_unavailable' };
    return repository.transaction(async repo => {
      const binding = await repo.checkoutBinding(checkoutId);
      if (!binding) return { recorded: false, reason: 'consent_missing' };
      const session = await repo.sessionById(binding.session_id);
      if (!activeConsent(session) || session.store_id !== binding.store_id) return { recorded: false, reason: 'consent_missing' };
      const proof = await repo.verifiedPayment(checkoutId);
      if (!proof || proof.checkout_id !== checkoutId || proof.store_id !== session.store_id || proof.status !== 'succeeded'
        || !/^pay_[A-Za-z0-9]{1,100}$/.test(proof.payment_id || '') || !Number.isFinite(time(proof.counted_at))
        || time(proof.counted_at) < time(session.consent_at) || time(proof.counted_at) > Date.now() + 60000
        || proof.gross_minor !== proof.checkout_gross_minor || proof.tax_minor !== proof.checkout_tax_minor
        || proof.actual_fee_minor !== proof.fee_minor || proof.refunded_minor !== '0') return { recorded: false, reason: 'payment_unverified' };
      const purchase = verifiedTrackingPurchase(proof);
      if (!purchase) return { recorded: false, reason: 'payment_unverified' };
      const items = purchase.items.map(({ variantId, quantity }) => ({ variantId, quantity }));
      try { await published(session.store_id, session); } catch { return { recorded: false, reason: 'publication_unavailable' }; }
      const result = await record(repo, session, 'payment', `payment:${proof.payment_id}`, { checkout_id: checkoutId,
        payment_id: proof.payment_id, gross_minor: proof.gross_minor, fee_minor: proof.fee_minor, items, occurred_at: new Date(proof.counted_at).toISOString() });
      await published(session.store_id, session); return result;
    });
  }
  async function dispatchOutbox({ limit = 5 } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 10) fail('invalid_input', 'Outbox batch size must be 1 to 10.');
    if (!configured || !(await repository.schemaReady()) || !capi?.configured) return { processed: 0, reason: 'tracking_delivery_unavailable' };
    let processed = 0;
    for (let index = 0; index < limit; index += 1) {
      const claimed = await repository.claim(); if (!claimed) break;
      await repository.transaction(async repo => {
        // Serialize sends and revocation on the original consent row. Never hold an auth bypass.
        const session = await repo.sessionById(claimed.session_id);
        const job = await repo.job(claimed.id); if (!job || job.state !== 'sending') return;
        if (!activeConsent(session) || session.store_id !== job.store_id || !trackingProviderConsent(job.provider, session)) {
          await repo.finishJob(job.id, 'cancelled', 'consent_revoked'); return;
        }
        let event = await repo.event(job.event_id);
        if (!event || event.session_id !== session.id || event.store_id !== job.store_id) { await repo.finishJob(job.id, 'rejected', 'provider_rejected'); return; }
        if (event.kind === 'payment') {
          const proof = await repo.verifiedPayment(event.checkout_id), purchase = verifiedTrackingPurchase(proof);
          if (!purchase || proof.checkout_id !== event.checkout_id || proof.store_id !== job.store_id || proof.payment_id !== event.payment_id
            || proof.gross_minor !== event.gross_minor || proof.fee_minor !== event.fee_minor || time(proof.counted_at) !== time(event.occurred_at)
            || event.source !== 'verified-fee-ledger'
            || JSON.stringify(purchase.items.map(({ variantId, quantity }) => ({ variantId, quantity }))) !== JSON.stringify(event.items?.map(({variantId,quantity}) => ({variantId,quantity})))) {
            await repo.finishJob(job.id, 'rejected', 'provider_rejected'); return;
          }
          event = { ...event, ...purchase };
        }
        try { await published(job.store_id, session); } catch { await repo.finishJob(job.id, 'cancelled', 'publication_unavailable'); return; }
        const target = { provider: job.provider, destinationId: job.destination_id, storeId: job.store_id, ...(job.destination_record_id ? { id: job.destination_record_id } : {}) };
        const currentTargets = await repo.targets(job.store_id);
        if (!currentTargets.some(value => value.provider === target.provider && value.destinationId === target.destinationId
            && (!value.id || value.id === job.destination_record_id))
          || !(await capi.canSend(target))) { await repo.finishJob(job.id, 'cancelled', 'destination_unavailable'); return; }
        // Disconnect/replacement waits for an already-started delivery; no send may begin after it returns.
        if (repo.destination && target.id) {
          const original = await repo.destination(job.store_id,target.id,true);
          if (!original || original.disconnected_at || !original.enabled || !['local_valid','verified_read','payload_valid'].includes(original.validation_state)) { await repo.finishJob(job.id,'cancelled','destination_unavailable'); return; }
        }
        let outcome;
        try { outcome = await capi.send(target, event, session); }
        catch { outcome = { state: 'unknown', issue: 'provider_unknown' }; }
        const allowedIssues = ['destination_unavailable','expired','provider_rejected','provider_unknown','provider_retry'];
        const issue = allowedIssues.includes(outcome?.issue) ? outcome.issue : null;
        // Only explicit retryable Meta responses can be retried, with the same event_id.
        if (outcome?.state === 'retry' && job.provider === 'meta' && issue === 'provider_retry') await repo.finishJob(job.id, job.attempts < 5 ? 'pending' : 'exhausted',
          job.attempts < 5 ? (issue ?? 'provider_retry') : 'retry_exhausted', Math.min(3600, 30 * 2 ** job.attempts));
        else await repo.finishJob(job.id, ['received','rejected','unknown'].includes(outcome?.state) ? outcome.state : 'unknown', issue ?? (outcome?.state === 'received' ? null : 'provider_unknown'));
      });
      processed += 1;
    }
    return { processed };
  }
  function publicDestination(row) {
    return { id: row.id, provider: row.provider, destinationId: row.destination_id, mode: row.mode,
      credentialPresent: !!row.credentials_ciphertext, enabled: row.enabled === true && !row.disconnected_at,
      validationState: row.validation_state, checkedAt: row.checked_at ? new Date(row.checked_at).toISOString() : null,
      nativeVerified: false, verificationMeaning: row.validation_state === 'verified_read' ? 'pixel-read-access-not-event-acceptance'
        : row.validation_state === 'payload_valid' ? 'payload-only-api-secret-not-validated' : 'local-format-only-not-provider-proof' };
  }
  async function destinationConfiguration(row) {
    return (await repository.destinationRows(row.id,row.owner_id)).map(publicDestination);
  }
  async function destinationMutation(req,row, id, action) {
    if (!destinationVault || !(await repository.destinationsSchemaReady())) fail('tracking_configuration_unavailable','Destination configuration requires installed migration 028 and the existing payload encryption key.',503);
    if (req.headers.origin !== settings.APP_ORIGIN || typeof req.headers['x-csrf-token'] !== 'string' || !req.headers['x-csrf-token']) fail('csrf_invalid','Use the existing authenticated application CSRF API.',403);
    await repository.rateLimit(hash(`tracking-destination:${row.id}:${row.owner_id}`),60,60);
    if (!id) {
      const input = validateTrackingDestination(await readBody(req));
      const value = { id: randomUUID(), store_id: row.id, owner_id: row.owner_id, request_id: input.requestId,
        provider: input.provider, destination_id: input.destinationId, mode: input.mode, config: input.config,
        config_hash: destinationVault.fingerprint(input) };
      value.credentials_ciphertext = input.secret ? destinationVault.seal(input.secret,value) : null;
      return repository.transaction(async repo => {
        const saved = await repo.saveDestination(value); await models.storeRow(row.owner_id,row.id);
        return { destination: publicDestination(saved), nativeVerified: false };
      });
    }
    object(await readBody(req), []);
    return repository.transaction(async repo => {
      const target = await repo.destination(row.id,id,true);
      if (!target || target.owner_id !== row.owner_id) fail('not_found','Destination not found.',404);
      if (action === 'disconnect') { const result = await repo.disconnectDestination(row.id,id); await models.storeRow(row.owner_id,row.id); return result; }
      if (action !== 'verify' || target.disconnected_at) fail('not_found','Destination operation not found.',404);
      const result = await capi.verify({ id: target.id, provider: target.provider, destinationId: target.destination_id, storeId: row.id });
      await repo.verification(row.id,id,result.state); await models.storeRow(row.owner_id,row.id);
      return { destination: { ...publicDestination(target), validationState: result.state, verificationMeaning: result.meaning }, nativeVerified: false };
    });
  }
  async function browserReceipt(req,storeId) {
    const input = object(await readBody(req),['checkoutId'],['checkoutId']); uuid(input.checkoutId);
    const access = token(req), checkoutToken = req.headers['x-mulch-checkout-token']; await limited(req,storeId,'receipt',60);
    return repository.transaction(async repo => {
      let session = await repo.sessionByToken(storeId,hash(access)); if (repo.adsConsent) session = await repo.adsConsent(session);
      if (!activeConsent(session) || req.headers.origin !== session.origin) fail('tracking_capability_required','Active original consenting session required.',403);
      await published(storeId,session);
      if (typeof shopperCheckout?.authorize !== 'function' || typeof checkoutToken !== 'string') fail('tracking_checkout_unavailable','Genuine buyer checkout access is required.',403);
      const checkout = await shopperCheckout.authorize(input.checkoutId,checkoutToken), binding = await repo.checkoutBinding(input.checkoutId);
      if (checkout?.id !== input.checkoutId || checkout.store_id !== storeId || binding?.session_id !== session.id || binding?.store_id !== storeId) fail('tracking_checkout_mismatch','Original checkout consent binding required.',403);
      const event = await repo.checkoutEvent(input.checkoutId,'payment'), proof = await repo.verifiedPayment(input.checkoutId), purchase = verifiedTrackingPurchase(proof);
      if (!event || !purchase || event.session_id !== session.id || proof.store_id !== storeId || proof.payment_id !== event.payment_id
        || proof.gross_minor !== event.gross_minor || proof.fee_minor !== event.fee_minor || time(proof.counted_at) !== time(event.occurred_at)
        || event.source !== 'verified-fee-ledger'
        || JSON.stringify(purchase.items.map(({variantId,quantity}) => ({variantId,quantity}))) !== JSON.stringify(event.items?.map(({variantId,quantity}) => ({variantId,quantity})))) return { recorded: false,reason: 'payment_unverified',browserCommands: [] };
      const commands = await browserCommands(repo,{...event,...purchase},session); await published(storeId,session);
      return { recorded: commands.length > 0, browserCommands: commands, nativeVerified: false };
    });
  }
  async function handle(req, res, url, context = {}) {
    const publicMatch = PUBLIC_ROUTE.exec(url.pathname); const protectedMatch = PRIVATE_ROUTE.exec(url.pathname);
    if (!publicMatch && !protectedMatch) return false;
    try {
      if (publicMatch) {
        const [, storeId, action] = publicMatch;
        if (url.search) fail('invalid_input', 'Tracking accepts no query parameters.');
        if (action === 'revoke') {
          if (!(await repository.schemaReady())) fail('tracking_unavailable', 'The installed consent schema is required for revocation.', 503);
        } else await ready();
        const origin = req.method === 'GET' && action === 'script.js' && !req.headers.origin
          ? (() => { try { return new URL(req.headers.referer).origin; } catch { return null; } })() : req.headers.origin;
        if (!exactOrigin(origin)) fail('tracking_origin_invalid', 'The exact published storefront origin is required.', 403);
        let proof;
        if (action !== 'revoke') { proof = await published(storeId); if (origin !== proof.origin) fail('tracking_origin_invalid', 'Tracking is bound to the exact published storefront origin.', 403); }
        if (action === 'revoke' && !(await repository.knownOrigin(storeId, origin))) fail('tracking_origin_invalid', 'The original consenting storefront origin is required.', 403);
        cors(res, origin);
        if (req.method === 'OPTIONS') { res.writeHead(204, { 'Cache-Control': 'private, no-store' }); res.end(); return true; }
        if (action === 'script.js' && req.method === 'GET') {
          const script = renderCustomerTrackingScript({ storeId, appOrigin, publishedOrigin: proof.origin });
          res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' }); res.end(script); return true;
        }
        if (req.method !== 'POST' || action === 'script.js') fail('not_found', 'Tracking route not found.', 404);
        send(res, 200, action === 'consent' ? await consent(req, storeId, proof) : action === 'events' ? await collect(req, storeId) : action === 'receipt' ? await browserReceipt(req,storeId) : await revoke(req, storeId)); return true;
      }
      const [, storeId, section, destinationId, destinationAction] = protectedMatch;
      if (section !== 'destinations' && destinationId) fail('not_found','Tracking route not found.',404);
      if (req.method !== 'GET' && !(section === 'destinations' && req.method === 'POST')) fail('not_found', 'Tracking route not found.', 404);
      if (!context.session?.user || !context.row || context.row.id !== storeId || context.row.owner_id !== context.session.user.id
        || typeof models?.storeRow !== 'function') fail('unauthenticated', 'The existing paid-owned merchant context is required.', 401);
      const row = await models.storeRow(context.session.user.id, storeId);
      for (const key of url.searchParams.keys()) if (section !== 'statistics' || key !== 'period') fail('invalid_input', 'Only the statistics period query is supported.');
      if (url.searchParams.getAll('period').length > 1) fail('invalid_input', 'Supply one statistics period.');
      const result = section === 'destinations' ? req.method === 'GET' && !destinationId ? { destinations: await destinationConfiguration(row), nativeVerified: false }
        : req.method === 'POST' ? await destinationMutation(req,row,destinationId,destinationAction) : (() => { fail('not_found','Destination route not found.',404); })()
        : section === 'statistics' ? await statistics(row, url.searchParams.get('period') || '30d') : await status(row);
      await models.storeRow(context.session.user.id, storeId); send(res, 200, result); return true;
    } catch (error) { errorResponse(res, error); return true; }
  }
  return Object.freeze({ configured: !!configured, handle, status, statistics, destinationConfiguration, recordPaymentCompletion, dispatchOutbox,
    schemaReady: () => repository.schemaReady(), isPublicPath: isCustomerTrackingPublicPath });
}
export default createCustomerTracking;
