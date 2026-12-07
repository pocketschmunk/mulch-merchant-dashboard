import { createServer } from 'node:http';
import { Models } from './models.js';
import { object, readBody, send, fail, errorResponse } from './security.js';
import { premium } from './validation.js';
import { PLANS, TIERS } from './fees.js';
import { capabilities, setupChecks } from './readiness.js';
import { securityHeaders, serveStatic } from './static.js';
import { createShopify } from './shopify.js';
import { createSandboxCustomerCheckout, verifyCustomerWebhook } from './sandbox-customer-checkout.js';
import { sandboxCustomerEnabled, sandboxWhopConfiguration, SANDBOX_FLOW } from './sandbox-whop.js';
import { createSandboxCartCheckout } from './sandbox-cart-checkout.js';
import { SANDBOX_CART_FLOW, SANDBOX_MERCHANT_CART_FLOW } from './sandbox-cart-whop.js';
import { createSandboxMerchantOnboarding } from './sandbox-merchant-onboarding.js';
import { createSandboxSales } from './sandbox-sales.js';

const MUTATIONS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const AUTH_PATHS = new Set(['signup', 'login', 'logout', 'forgot-password', 'resend-verification', 'verify-email', 'reset-password'].map(value => `/api/auth/${value}`));
const publicUser = user => ({ id: user.id, email: user.email, name: user.name });

function origin(req, env) {
  let expected;
  try {
    const parsed = new URL(env.APP_ORIGIN);
    if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash || parsed.origin !== env.APP_ORIGIN) throw new Error();
    expected = parsed.origin;
  } catch { fail('auth_not_configured', 'A valid exact APP_ORIGIN is required for authenticated mutations.', 503); }
  if (req.headers.origin !== expected) fail('csrf_invalid', 'The request origin does not match this application.', 403);
}
async function csrf(req, session, auth, env) {
  origin(req, env);
  if (!req.headers['x-csrf-token']) fail('csrf_invalid', 'The session CSRF token is required.', 403);
  if (await auth.verifyCsrf(req, session) === false) fail('csrf_invalid', 'The session CSRF token is invalid.', 403);
}

export function createApp({ pool, env = process.env, auth, entitlements, shopify: suppliedShopify, sandboxCart: suppliedSandboxCart, onSandboxReady, onSandboxCartReady, onSandboxMerchantReady }) {
  if (!pool?.query || !pool?.connect || !auth?.session || !auth?.handle || !auth?.verifyCsrf || !entitlements?.access || !entitlements?.refresh) throw new TypeError('A PostgreSQL pool, real authentication interface and entitlement interface are required.');
  const models = new Models(pool, env);
  const shopify = suppliedShopify ?? createShopify({ pool, env, models });
  models.shopify = shopify;
  const merchantOnboarding = createSandboxMerchantOnboarding({ pool, env, models, shopify, entitlements });
  if (merchantOnboarding.configured) models.fees.sandboxMerchantOnboarding = merchantOnboarding;
  const sandboxCheckout = sandboxCustomerEnabled(env) ? createSandboxCustomerCheckout({ pool, env, models, shopify, entitlements }) : null;
  const sandboxCart = sandboxCustomerEnabled(env) ? suppliedSandboxCart ?? createSandboxCartCheckout({ pool, env, models, shopify, entitlements, merchantOnboarding }) : null;
  const sandboxSales = createSandboxSales({ pool, models, enabled: sandboxCart?.merchantFlowEnabled === true && merchantOnboarding.configured === true });
  if (onSandboxReady !== undefined && typeof onSandboxReady !== 'function') throw new TypeError('The internal sandbox hook must be a function.');
  if (onSandboxCartReady !== undefined && typeof onSandboxCartReady !== 'function') throw new TypeError('The internal cart hook must be a function.');
  if (onSandboxMerchantReady !== undefined && typeof onSandboxMerchantReady !== 'function') throw new TypeError('The internal merchant hook must be a function.');
  if (sandboxCheckout) onSandboxReady?.(sandboxCheckout);
  if (sandboxCart) onSandboxCartReady?.(sandboxCart);
  if (merchantOnboarding.configured) onSandboxMerchantReady?.(merchantOnboarding);
  const server = createServer(async (req, res) => {
    securityHeaders(res, env);
    try {
      const url = new URL(req.url, 'http://application.invalid');
      const pathname = url.pathname;
      if (pathname === '/api/shopify/callback') {
        if (req.method !== 'GET') fail('not_found', 'API route not found.', 404);
        // Provider signature verification is independent of browser Origin/CSRF.
        // This route never creates a session or bypasses the purchased-store gate.
        shopify.validateCallback(url);
        const session = await auth.session(req);
        if (!session?.user) fail('unauthenticated', 'Return to Mulch and sign in before authorizing this store.', 401);
        const access = await entitlements.refresh(session.user);
        if (access?.hasAccess !== true) fail('subscription_required', 'An active paid membership is required before claiming a Shopify store.', 402);
        await shopify.callback(req, url, session);
        res.writeHead(303, { Location: '/dashboard/settings/shopify', 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' });
        return res.end();
      }
      if (pathname === '/api/shopify/webhooks') {
        if (req.method !== 'POST') fail('not_found', 'API route not found.', 404);
        await shopify.webhook(req);
        return send(res, 200, { ok: true });
      }
      if (pathname === '/api/sandbox-merchant/webhooks' && sandboxCart?.merchantFlowEnabled) {
        if (req.method !== 'POST') fail('not_found', 'API route not found.', 404);
        const config = { ...sandboxWhopConfiguration(env), webhookSecret: env.MULCH_SANDBOX_MERCHANT_WEBHOOK_SECRET, childResourceEvents: true };
        const event = await verifyCustomerWebhook(req, config, Date.now(), [SANDBOX_MERCHANT_CART_FLOW]);
        if (!event.ignored) await sandboxCart.receiveVerified(event);
        return send(res, 202, { accepted: true });
      }
      if (pathname === '/api/sandbox-customer/webhooks' && sandboxCheckout) {
        if (req.method !== 'POST') fail('not_found', 'API route not found.', 404);
        if (sandboxCart?.configured) {
          const event = await verifyCustomerWebhook(req, sandboxWhopConfiguration(env), Date.now(), [SANDBOX_FLOW, SANDBOX_CART_FLOW]);
          if (!event.ignored) {
            if (event.flow === SANDBOX_CART_FLOW) await sandboxCart.receiveVerified(event);
            else {
              if ((await pool.query('SELECT 1 FROM mulch_sandbox_cart_webhooks WHERE webhook_id=$1', [event.id])).rows.length) fail('sandbox_webhook_conflict', 'Conflicting webhook delivery identifier.', 409);
              await sandboxCheckout.receiveVerified(event);
            }
          }
        } else await sandboxCheckout.receive(req);
        return send(res, 202, { accepted: true });
      }
      if (pathname === '/api/sandbox-cart/start' && sandboxCart?.configured) {
        const testOrigin = 'https://mulch-integration-test.myshopify.com';
        if (req.headers.origin !== testOrigin) fail('sandbox_cart_origin_invalid', 'The sandbox cart handoff requires the exact Shopify test-store origin.', 403);
        res.setHeader('Access-Control-Allow-Origin', testOrigin);
        res.setHeader('Vary', 'Origin');
        if (req.method === 'OPTIONS') {
          if (req.headers['access-control-request-method'] !== 'POST' || (req.headers['access-control-request-headers'] || '').toLowerCase().split(',').map(value => value.trim()).some(value => value && value !== 'content-type')) fail('sandbox_cart_origin_invalid', 'Only a JSON test-cart POST is allowed.', 403);
          res.setHeader('Access-Control-Allow-Methods', 'POST');
          res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
          res.setHeader('Access-Control-Max-Age', '600');
          res.writeHead(204); return res.end();
        }
        if (req.method !== 'POST') fail('not_found', 'API route not found.', 404);
        return send(res, 201, await sandboxCart.start(object(await readBody(req), ['storeId', 'requestId', 'lines'], ['storeId', 'requestId', 'lines'])));
      }
      const buyer = /^\/api\/sandbox-cart\/([^/]+)\/(view|quote|pay|reconcile)$/.exec(pathname);
      if (buyer && sandboxCart?.configured) {
        if (req.method !== 'POST') fail('not_found', 'API route not found.', 404);
        origin(req, env);
        const operation = buyer[2];
        const body = object(await readBody(req), operation === 'quote' ? ['token', 'cart'] : operation === 'pay' ? ['token', 'requestId'] : ['token'], operation === 'quote' ? ['token', 'cart'] : operation === 'pay' ? ['token', 'requestId'] : ['token']);
        const result = operation === 'view' ? await sandboxCart.view(buyer[1], body.token)
          : operation === 'quote' ? await sandboxCart.buyerQuote(buyer[1], body)
          : operation === 'pay' ? await sandboxCart.pay(buyer[1], body) : await sandboxCart.reconcile(buyer[1], body);
        return send(res, 200, result);
      }
      if (req.method === 'GET' && pathname === '/healthz') return send(res, 200, { ok: true, sourceOnly: true });
      if (req.method === 'GET' && pathname === '/api/public-config') return send(res, 200, {
        brand: 'Mulch Checkout', authMode: 'email', authConfigured: auth.configured === true,
        checkoutOrigin: 'https://pay.mulchcheckout.com', policy: { tiers: TIERS, monthlyPlans: { standard: 150, premium: 250 } }, sourceOnly: true
      });
      if (AUTH_PATHS.has(pathname)) {
        if (req.method !== 'POST') fail('not_found', 'API route not found.', 404);
        const body = await readBody(req);
        // Auth owns signup/login/recovery origin enforcement and logout CSRF.
        const handled = await auth.handle(req, res, url, body);
        if (handled === false && !res.writableEnded) fail('not_found', 'API route not found.', 404);
        return;
      }
      if (!pathname.startsWith('/api/')) return await serveStatic(req, res, url, env);
      const session = await auth.session(req);
      if (req.method === 'GET' && pathname === '/api/session') return send(res, 200, {
        authenticated: Boolean(session), ...(session ? { user: publicUser(session.user), csrfToken: session.csrfToken } : {}), authMode: 'email'
      });
      if (!session?.user) fail('unauthenticated', 'Sign in to your verified Mulch account.', 401);
      if (MUTATIONS.has(req.method)) await csrf(req, session, auth, env);
      if (req.method === 'GET' && pathname === '/api/access') return send(res, 200, await entitlements.access(session.user));
      if (req.method === 'POST' && pathname === '/api/access/refresh') {
        object(await readBody(req), []);
        return send(res, 200, await entitlements.refresh(session.user));
      }
      // Authentication alone never unlocks even configuration or store lists.
      const access = await entitlements.access(session.user);
      if (access?.hasAccess !== true) fail('subscription_required', 'Purchase and verify an active paid Standard or Premium membership before opening any dashboard.', 402);
      if (pathname === '/api/stores') {
        if (req.method === 'GET') return send(res, 200, { stores: await models.stores(session.user) });
        if (req.method === 'POST') return send(res, 201, { store: await models.createStore(session.user, await readBody(req)) });
      }
      const match = /^\/api\/stores\/([^/]+)\/([^/]+)(?:\/([^/]+))?(?:\/([^/]+))?(?:\/([^/]+))?$/.exec(pathname);
      if (!match) fail('not_found', 'API route not found.', 404);
      const [, storeId, section, part, resourceId, action] = match;
      const row = await models.storeRow(session.user.id, storeId);
      if (section === 'merchant-onboarding' && merchantOnboarding.configured && !resourceId && !action) {
        if (req.method !== 'GET' || !['return', 'refresh'].includes(part)) fail('not_found', 'API route not found.', 404);
        if ([...url.searchParams.keys()].some(key => key !== 'state') || url.searchParams.getAll('state').length !== 1) fail('invalid_input', 'A single owned onboarding return state is required.');
        await merchantOnboarding.callback(row, { state: url.searchParams.get('state') });
        // A hosted return never sets verification, creates another link or activates checkout.
        res.writeHead(303, { Location: '/dashboard/settings/payments', 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' });
        return res.end();
      }
      if (section === 'onboarding' && !resourceId && !action) {
        if (req.method === 'GET' && !part) return send(res, 200, await models.onboarding(row));
        if (req.method === 'POST' && part === 'correct-domain') return send(res, 200, { store: await models.correctStoreDomain(session.user, storeId, await readBody(req)) });
        fail('not_found', 'API route not found.', 404);
      }
      if (section === 'sandbox-cart' && sandboxCart) {
        if (req.method === 'GET' && part === 'status' && !resourceId && !action) return send(res, 200, await sandboxCart.status(row));
        if (req.method === 'GET' && part === 'catalog' && !resourceId && !action) return send(res, 200, await sandboxCart.catalog(row));
        if (req.method === 'POST' && part === 'quote' && !resourceId && !action) return send(res, 200, await sandboxCart.quote(row, await readBody(req)));
        if (req.method === 'POST' && part === 'create' && !resourceId && !action) return send(res, 201, await sandboxCart.create(row, object(await readBody(req), ['quoteId', 'requestId'], ['quoteId', 'requestId'])));
        if (req.method === 'POST' && part && resourceId === 'process' && !action) {
          object(await readBody(req), []);
          return send(res, 200, await sandboxCart.process(row, part));
        }
        fail('not_found', 'API route not found.', 404);
      }
      if (section === 'sandbox-checkout' && sandboxCheckout) {
        if (req.method === 'GET' && part === 'status' && !resourceId && !action) return send(res, 200, await sandboxCheckout.status(row));
        if (req.method === 'POST' && part === 'create' && !resourceId && !action) {
          const body = object(await readBody(req), ['requestId'], ['requestId']);
          return send(res, 201, await sandboxCheckout.create(row, body.requestId));
        }
        if (req.method === 'POST' && part && resourceId === 'process' && !action) {
          object(await readBody(req), []);
          return send(res, 200, await sandboxCheckout.process(row, part));
        }
        if (req.method === 'POST' && part && resourceId === 'recover-once' && !action) {
          object(await readBody(req), []);
          return send(res, 200, await sandboxCheckout.recoverOnce(row, part));
        }
        if (req.method === 'POST' && part && resourceId === 'diagnose-once' && !action) {
          object(await readBody(req), []);
          return send(res, 200, await sandboxCheckout.diagnoseOnce(row, part));
        }
        fail('not_found', 'API route not found.', 404);
      }
      if (section === 'shopify' && part && !resourceId && !action) {
        if (req.method === 'GET' && part === 'status') return send(res, 200, await shopify.status(row));
        if (req.method === 'GET' && part === 'products') return send(res, 200, await shopify.products(row));
        if (req.method === 'GET' && part === 'orders') return send(res, 200, await shopify.orders(row));
        if (req.method === 'POST' && part === 'sync') {
          object(await readBody(req), []);
          return send(res, 200, await shopify.sync(session, row));
        }
        fail('not_found', 'API route not found.', 404);
      }
      if (section === 'resources' && part) {
        if (!resourceId && !action && req.method === 'GET') return send(res, 200, { items: await models.resources(row, part) });
        if (!resourceId && !action && req.method === 'POST') return send(res, 201, { item: await models.saveResource(session.user, storeId, part, await readBody(req)) });
        if (resourceId && !action && req.method === 'PUT') return send(res, 200, { item: await models.saveResource(session.user, storeId, part, await readBody(req), resourceId) });
        if (resourceId && !action && req.method === 'DELETE') {
          if (req.headers['content-type'] || Number(req.headers['content-length']) > 0 || req.headers['transfer-encoding']) object(await readBody(req), []);
          return send(res, 200, await models.deleteResource(session.user, storeId, part, resourceId));
        }
        if (resourceId && action === 'activate' && req.method === 'POST') {
          object(await readBody(req), []);
          await models.activate(session.user, storeId, part, resourceId);
        }
      }
      if (section === 'connections' && !resourceId && !action && req.method === 'POST') {
        const body = await readBody(req);
        if (part === 'shopify') {
          object(body, ['shopDomain'], ['shopDomain']);
          const { domain } = await import('./security.js');
          if (domain(body.shopDomain) !== row.shop_domain) fail('invalid_input', 'Connect only the shop domain bound to this store.');
          return send(res, 200, await shopify.begin(session, row));
        }
        if (part === 'payments') {
          object(body, ['action'], ['action']);
          if (!['connect', 'refresh', 'payouts'].includes(body.action)) fail('invalid_input', 'Payment action must be connect, refresh or payouts.');
          return send(res, 200, await models.fees.connection(row, body.action));
        }
      }
      if (part || resourceId || action) fail('not_found', 'API route not found.', 404);
      if (section === 'consent' && req.method === 'POST') return send(res, 200, { store: await models.consent(session.user, storeId, await readBody(req)) });
      if (req.method !== 'GET') fail('not_found', 'API route not found.', 404);
      switch (section) {
        case 'bootstrap': {
          const [store, resources, analytics, fees, sales] = await Promise.all([models.publicStore(row), models.resourcesForBootstrap(row), models.analytics(row), models.fees.summary(storeId), sandboxSales.report(row)]);
          return send(res, 200, { store, user: publicUser(session.user), resources, analytics, fees, capabilities: capabilities(row.plan, store), ...(sales ? { sandboxSales: sales } : {}) });
        }
        case 'sandbox-sales': {
          if (!sandboxSales.enabled) fail('not_found', 'API route not found.', 404);
          if ([...url.searchParams.keys()].some(key => key !== 'period') || url.searchParams.getAll('period').length > 1) fail('invalid_input', 'Only one analytics period query is supported.');
          return send(res, 200, await sandboxSales.report(row, url.searchParams.get('period') ?? '30d'));
        }
        case 'analytics': {
          for (const key of url.searchParams.keys()) if (key !== 'period') fail('invalid_input', 'Only the analytics period query is supported.');
          return send(res, 200, { analytics: await models.analytics(row, url.searchParams.get('period') || '30d') });
        }
        case 'orders': return send(res, 200, { items: await models.orders(row) });
        case 'abandoned': return send(res, 200, { items: [] });
        case 'subscribers': premium(row.plan); return send(res, 200, { items: [] });
        case 'recovery': premium(row.plan); return send(res, 200, { items: [], metrics: {} });
        case 'fees': return send(res, 200, await models.fees.summary(storeId));
        case 'setup-check': {
          if ([...url.searchParams.keys()].length) fail('invalid_input', 'Setup check does not accept query parameters.');
          const [store, fees, sales] = await Promise.all([
            models.publicStore(row), models.fees.summary(storeId), sandboxSales.enabled ? sandboxSales.report(row) : null,
          ]);
          const checks = setupChecks(store, fees, sales);
          // Fact assembly may outlive the paid proof; never return a stale lease.
          await models.storeRow(session.user.id, row.id);
          return send(res, 200, { storeId: row.id, checks });
        }
        case 'billing': return send(res, 200, models.billing(row));
        case 'ai-mcp': return send(res, 200, { configured: false, verified: false, message: 'AI & MCP scope is unverified. No AI service, MCP credential or live automation is configured.' });
        default: fail('not_found', 'API route not found.', 404);
      }
    } catch (error) { errorResponse(res, error); }
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 15000;
  server.keepAliveTimeout = 5000;
  if (sandboxCart?.sharedBridgeEnabled && sandboxCart.completion?.configured) {
    server.on('listening', () => { sandboxCart.completion.start(); });
    server.stopSandboxCompletion = () => sandboxCart.completion.stop();
    server.on('close', () => { void server.stopSandboxCompletion(); });
  }
  return server;
}
