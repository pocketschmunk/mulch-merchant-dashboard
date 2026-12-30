import { createServer } from 'node:http';
import { Models } from './models.js';
import { object, readBody, send, fail, uuid, errorResponse } from './security.js';
import { premium } from './validation.js';
import { PLANS, TIERS } from './fees.js';
import { capabilities, setupChecks } from './readiness.js';
import { securityHeaders, serveStatic } from './static.js';
import { createShopify } from './shopify.js';
import { shopifyCallbackIssue } from './shopify-security.js';
import { createMerchantOnboarding } from './merchant-onboarding.js';
import { createMerchantTransactionFees, transactionFeeError } from './merchant-transaction-fees.js';
import { createSubscriberSetup } from './subscriber-setup.js';
import { createShopperAuthority } from './shopper-authority.js';
import { createShopperReview } from './shopper-review.js';
import { ShopperWhopProvider } from './shopper-whop.js';
import { createShopperCheckout } from './shopper-checkout.js';
import { createShopperRoutes } from './shopper-routes.js';
import { createShopperOrderWriteback } from './shopper-orders.js';
import { createShopperCompletion } from './shopper-completion.js';
import { createStorefrontConnectorPackage } from './storefront-connector.js';
import { buildCheckoutLoader } from './checkout-loader.js';
import { merchantEmbedBinding } from './shopify-merchant-apps.js';
import { createShopperOperations } from './shopper-operations.js';
import { createProductRuntimes, isProductRuntimePublicPath } from './product-runtimes.js';
import { APPLE_PAY_ASSOCIATION_PATH, applePayDomainAssociation } from './checkout-domains.js';
import { createMerchantPaymentActivation } from './merchant-payment-activation.js';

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

export function createApp({ pool, env = process.env, auth, entitlements, shopify: suppliedShopify, merchantOnboarding: suppliedMerchantOnboarding, transactionCheckout, storeReview, transactionFees: suppliedTransactionFees, subscriberSetup: suppliedSubscriberSetup, shopperCheckout: suppliedShopperCheckout, shopperReview: suppliedShopperReview, shopperProvider: suppliedShopperProvider, shopperAuthority: suppliedShopperAuthority, shopperOrders: suppliedShopperOrders, shopperCompletion: suppliedShopperCompletion, shopperOperations: suppliedShopperOperations, runtimeAdapters }) {
  if (!pool?.query || !pool?.connect || !auth?.session || !auth?.handle || !auth?.verifyCsrf || !entitlements?.access || !entitlements?.refresh) throw new TypeError('A PostgreSQL pool, real authentication interface and entitlement interface are required.');
  const models = new Models(pool, env);
  const shopify = suppliedShopify ?? createShopify({ pool, env, models });
  models.shopify = shopify;
  const merchantOnboarding = suppliedMerchantOnboarding ?? createMerchantOnboarding({ pool, env, models, shopify, entitlements });
  const shopperProvider = suppliedShopperProvider ?? new ShopperWhopProvider(env);
  const shopperAuthority = suppliedShopperAuthority ?? createShopperAuthority({ pool, models, entitlements, shopify, merchantOnboarding, env });
  const shopperReview = suppliedShopperReview ?? createShopperReview({ pool, authority: shopperAuthority, provider: shopperProvider, env });
  models.shopperReview = shopperReview;
  const shopperOrders = suppliedShopperOrders ?? createShopperOrderWriteback({ pool, models, shopify, env });
  models.orderWriteback = shopperOrders;
  let shopperCheckout, productRuntimes;
  const shopperCompletion = suppliedShopperCompletion ?? createShopperCompletion({ pool, env, paymentAuthorization:models.fees.paymentAuthorization,
    processJob: async job => {
      const result = await shopperCheckout.reconcileCompletion(job);
      try { await productRuntimes?.completed(job, result); } catch { /* Attribution never changes payment/order outcomes. */ }
      return result;
    } });
  shopperCheckout = suppliedShopperCheckout ?? createShopperCheckout({ pool, models, authority: shopperAuthority,
    review: shopperReview, provider: shopperProvider, completion: shopperCompletion, orderWriteback: shopperOrders, env,
    retentionPricing: input => {
      if (!productRuntimes?.retention?.resolvePricing) fail('customer_retention_unavailable', 'Accepted retention pricing is unavailable.', 503);
      return productRuntimes.retention.resolvePricing(input);
    } });
  productRuntimes = createProductRuntimes({ pool, env, models, shopify, merchantOnboarding, provider: shopperProvider,
    shopperCheckout, shopperOrders, entitlements, authority: shopperAuthority, review: shopperReview,
    completion: shopperCompletion, adapters: runtimeAdapters });
  const paymentActivation = createMerchantPaymentActivation({pool,env,models,authority:shopperAuthority,review:shopperReview,checkout:shopperCheckout});
  const shopperRoutes = createShopperRoutes({ checkout: productRuntimes.checkout, env });
  const transactionBridge = createMerchantTransactionFees({ pool, models, shopify, merchantOnboarding,
    checkout: transactionCheckout ?? shopperCheckout.checkoutAdapter, review: storeReview ?? shopperReview, env });
  // The same checkout UUID must never enter a competing legacy hash/charge path.
  // Explicit legacy adapters keep their existing integration contract unchanged.
  const transactionFees = suppliedTransactionFees ?? { ...transactionBridge,
    charge: transactionCheckout ? transactionBridge.charge : shopperCheckout.chargeForMerchant };
  const subscriberSetup = suppliedSubscriberSetup ?? createSubscriberSetup({ models, shopify, merchantOnboarding });
  const shopperOperations = suppliedShopperOperations ?? createShopperOperations({ pool, env });
  const server = createServer(async (req, res) => {
    const shopperPage = /^\/(?:checkout\/(?:store|shopper)|customer-offers\/(?:checkouts|cancellation-intents|acceptances))\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test((req.url || '').split(/[?#]/)[0]);
    const enrollmentPage = /^\/customer-subscriptions\/checkouts\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\/offers\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test((req.url || '').split(/[?#]/)[0]);
    const portalPage = /^\/customer-portal\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test((req.url || '').split(/[?#]/)[0]);
    const trackingPage = /^\/checkout\/(?:store|shopper)\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test((req.url || '').split(/[?#]/)[0]);
    securityHeaders(res, env, shopperPage || enrollmentPage || portalPage, trackingPage);
    try {
      const url = new URL(req.url, 'http://application.invalid');
      const pathname = url.pathname;
      if (env.MULCH_CHECKOUT_DOMAINS_ENABLED === 'yes') {
        const host = await productRuntimes.guardHost(req, url);
        if (host.custom && await productRuntimes.domains.handle(req, res, url)) return;
      }
      if (pathname === '/api/shopify/callback') {
        if (req.method !== 'GET') fail('not_found', 'API route not found.', 404);
        // Provider signature verification is independent of browser Origin/CSRF.
        // This route never creates a session or bypasses the purchased-store gate.
        await shopify.validateCallback(url);
        const session = await auth.session(req);
        if (!session?.user) fail('unauthenticated', 'Return to Mulch and sign in before authorizing this store.', 401);
        const refreshPaidAccess = async () => {
          const access = await entitlements.refresh(session.user);
          if (access?.hasAccess !== true) fail('subscription_required', 'An active paid membership is required before claiming a Shopify store.', 402);
        };
        if (env.SHOPIFY_MERCHANT_APPS_ENABLED === 'yes') {
          // The merchant secret is selected and HMAC verified inside callback.
          // Refresh only then, but still before state consumption/code exchange.
          await shopify.callback(req, url, session, refreshPaidAccess);
        } else {
          await refreshPaidAccess();
          await shopify.callback(req, url, session);
        }
        res.writeHead(303, { Location: '/dashboard/settings/shopify', 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' });
        return res.end();
      }
      if (pathname === '/api/shopify/webhooks') {
        if (req.method !== 'POST') fail('not_found', 'API route not found.', 404);
        await shopify.webhook(req);
        return send(res, 200, { ok: true });
      }
      if (pathname === '/api/webhooks/whop/shopper') {
        if (req.method !== 'POST' || url.search) fail('not_found', 'Webhook route not found.', 404);
        // Raw-body Standard Webhooks authentication, never browser CSRF/session
        // authority. Intake durably records safe identities before acknowledging.
        return send(res, 200, await shopperCompletion.webhook(req));
      }
      if (req.method === 'GET' && pathname === '/healthz') return send(res, 200, { ok: true, sourceOnly: true });
      if (pathname === APPLE_PAY_ASSOCIATION_PATH) {
        const association = applePayDomainAssociation(env);
        if (req.method !== 'GET' || url.search || !association) fail('not_found', 'Route not found.', 404);
        const body = Buffer.from(association, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Length': body.length,
          'Cache-Control': 'public, max-age=300',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer'
        });
        return res.end(body);
      }
      if (req.method === 'GET' && pathname === '/api/public-config') return send(res, 200, {
        brand: 'Mulch Checkout', authMode: 'email', authConfigured: auth.configured === true,
        checkoutOrigin: 'https://pay.mulchcheckout.com', policy: { tiers: TIERS, monthlyPlans: { standard: 150, premium: 250 } }, sourceOnly: true
      });
      // Exact feature matchers establish their own customer/bearer authority.
      // They never bypass the merchant session/paid-owned gates below.
      if (isProductRuntimePublicPath(pathname) && await productRuntimes.handle(req, res, url)) return;
      if (pathname.startsWith('/api/shopper/')) {
        if (MUTATIONS.has(req.method)) origin(req, env);
        if (await shopperRoutes(req, res, url)) return;
      }
      if (AUTH_PATHS.has(pathname)) {
        if (req.method !== 'POST') fail('not_found', 'API route not found.', 404);
        const body = await readBody(req);
        // Auth owns signup/login/recovery origin enforcement and logout CSRF.
        const handled = await auth.handle(req, res, url, body);
        if (handled === false && !res.writableEnded) fail('not_found', 'API route not found.', 404);
        return;
      }
      if (pathname === '/checkout-loader.js') {
        if (!['GET', 'HEAD'].includes(req.method)) fail('not_found', 'Route not found.', 404);
        const loader = buildCheckoutLoader(url, env.APP_ORIGIN);
        res.writeHead(200, {
          'Content-Type': loader.contentType, 'Content-Length': loader.body.length,
          'Cache-Control': 'public, max-age=300', 'Cross-Origin-Resource-Policy': 'cross-origin',
          'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
        });
        return res.end(req.method === 'HEAD' ? undefined : loader.body);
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
      if (pathname === '/api/admin/shopper-reviews' && req.method === 'POST') {
        if (url.search) fail('invalid_input', 'Checkout review accepts no query parameters.');
        return send(res, 201, await shopperReview.approve(session.user, await readBody(req)));
      }
      if (pathname === '/api/admin/shopper-reviews/revoke' && req.method === 'POST') {
        if (url.search) fail('invalid_input', 'Checkout review accepts no query parameters.');
        return send(res, 200, await shopperReview.revoke(session.user, await readBody(req)));
      }
      if (pathname === '/api/admin/payment-activations' && req.method === 'POST') {
        if (url.search) fail('invalid_input','Payment authorization accepts no query parameters.');
        return send(res,201,await paymentActivation.approve(session.user,await readBody(req)));
      }
      if (pathname === '/api/admin/payment-activations/revoke' && req.method === 'POST') {
        if (url.search) fail('invalid_input','Payment authorization accepts no query parameters.');
        return send(res,200,await paymentActivation.revoke(session.user,await readBody(req)));
      }
      if (pathname === '/api/admin/fee-attempts/release-unknown' && req.method === 'POST') {
        if (url.search) fail('invalid_input','Fee attempt release accepts no query parameters.');
        return send(res,200,await paymentActivation.releaseUnknownAttempt(session.user,await readBody(req)));
      }
      if (pathname === '/api/stores') {
        if (req.method === 'GET') return send(res, 200, { stores: await models.stores(session.user) });
        if (req.method === 'POST') return send(res, 201, { store: await models.createStore(session.user, await readBody(req)) });
      }
      const match = /^\/api\/stores\/([^/]+)\/([^/]+)(?:\/([^/]+))?(?:\/([^/]+))?(?:\/([^/]+))?$/.exec(pathname);
      if (!match) fail('not_found', 'API route not found.', 404);
      const [, storeId, section, part, resourceId, action] = match;
      const row = await models.storeRow(session.user.id, storeId);
      if (await productRuntimes.handle(req, res, url, { session, row })) return;
      if (section === 'payment-activation') {
        if (req.method !== 'GET' || part || resourceId || action || url.search) fail('not_found','Payment activation status route not found.',404);
        const activation = await paymentActivation.status(row);
        await models.storeRow(session.user.id,row.id);
        return send(res,200,{activation});
      }
      if (section === 'shopper-operations') {
        if (req.method !== 'GET' || part || resourceId || action) fail('not_found', 'API route not found.', 404);
        if (url.search) fail('invalid_input', 'Payment operations accepts no query parameters.');
        const status = await shopperOperations.status(row);
        await models.storeRow(session.user.id, row.id);
        return send(res, 200, status);
      }
      if (section === 'storefront-connector') {
        if (req.method !== 'GET' || part || resourceId || action) fail('not_found', 'API route not found.', 404);
        if (url.search) fail('invalid_input', 'Connector downloads accept no query parameters.');
        const embed = await merchantEmbedBinding(models.pool, row.id);
        const archive = await createStorefrontConnectorPackage({ storeId: row.id, appOrigin: env.APP_ORIGIN, embed });
        // File reads do not extend the purchased store's ownership or access lease.
        await models.storeRow(session.user.id, row.id);
        res.writeHead(200, { 'Content-Type': archive.contentType, 'Content-Length': archive.body.length,
          'Content-Disposition': `attachment; filename="${archive.filename}"`, 'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
        return res.end(archive.body);
      }
      if (section === 'shopper-checkout' && !part && req.method === 'GET') {
        if (url.search) fail('invalid_input', 'Checkout review accepts no query parameters.');
        const status = await shopperReview.status(row, session.user);
        const store = await models.publicStore(row);
        const activation = await paymentActivation.status(row);
        await models.storeRow(session.user.id, row.id);
        return send(res, 200, { ...status, reviewCurrent: store.readiness.storeReview === 'approved',
          paymentsEnabled: activation.enabled,activation });
      }
      if (section === 'subscriptions' && part === 'setup' && !action) {
        premium(row.plan);
        if (url.search) fail('invalid_input', 'Subscriber setup accepts no query parameters.');
        if (req.method === 'GET' && !resourceId) return send(res, 200, await subscriberSetup.status(row));
        if (req.method === 'POST' && !resourceId) {
          const body = await readBody(req); object(body, ['title', 'config'], ['title', 'config']);
          return send(res, 201, { item: await subscriberSetup.save(session, row, body) });
        }
        if (req.method === 'PUT' && resourceId) {
          uuid(resourceId);
          const body = await readBody(req); object(body, ['title', 'config', 'version'], ['title', 'config', 'version']);
          return send(res, 200, { item: await subscriberSetup.save(session, row, body, resourceId) });
        }
        fail('not_found', 'API route not found.', 404);
      }
      if (section === 'transaction-fees' && !resourceId && !action) {
        if (url.search) fail('invalid_input', 'Transaction fee routes accept no query parameters.');
        if (req.method === 'GET' && !part) return send(res, 200, await transactionFees.status(row));
        if (req.method === 'POST' && part === 'charge') {
          const body = await readBody(req);
          object(body, ['checkoutId', 'confirmationToken'], ['checkoutId', 'confirmationToken']);
          try { return send(res, 200, await transactionFees.charge(session, row, body)); }
          catch (error) { transactionFeeError(error); }
        }
        if (req.method === 'POST' && part === 'reconcile') {
          const body = await readBody(req);
          object(body, ['attemptId'], ['attemptId']);
          try { return send(res, 200, await transactionFees.reconcile(session, row, body)); }
          catch (error) { transactionFeeError(error); }
        }
        fail('not_found', 'API route not found.', 404);
      }
      if (section === 'merchant-onboarding' && !resourceId && !action) {
        if (req.method === 'GET' && !part) {
          if (url.search) fail('invalid_input', 'Merchant onboarding status accepts no query parameters.');
          return send(res, 200, await merchantOnboarding.status(row));
        }
        if (req.method === 'POST' && part === 'tax') {
          if (url.search) fail('invalid_input', 'Merchant tax configuration accepts no query parameters.');
          const body = await readBody(req);
          object(body, ['taxRemittedBy', 'taxType', 'taxCollectionEnabledStates', 'businessAddress'], ['taxRemittedBy']);
          return send(res, 200, await merchantOnboarding.configureTax(session, row, body));
        }
        if (req.method === 'GET' && ['return', 'refresh'].includes(part)) {
          const states = url.searchParams.getAll('state');
          const statuses = url.searchParams.getAll('status');
          if (states.length !== 1 || statuses.length > 1
            || [...url.searchParams.keys()].some(key => key !== 'state' && !(part === 'return' && key === 'status'))
            || (statuses.length === 1 && statuses[0] !== 'submitted')) {
            fail('invalid_input', 'A single bound onboarding return state is required.');
          }
          const freshAccess = await entitlements.refresh(session.user);
          if (freshAccess?.hasAccess !== true) fail('subscription_required', 'Current paid access is required before acknowledging merchant onboarding.', 402);
          // Whop's optional status is a navigation hint, never verification evidence.
          await merchantOnboarding.callback(session, row, { state: states[0] });
          res.writeHead(303, { Location: '/dashboard/settings/payments', 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' });
          return res.end();
        }
        fail('not_found', 'API route not found.', 404);
      }
      if (section === 'onboarding' && !resourceId && !action) {
        if (req.method === 'GET' && !part) return send(res, 200, await models.onboarding(row));
        if (req.method === 'POST' && part === 'correct-domain') return send(res, 200, { store: await models.correctStoreDomain(session.user, storeId, await readBody(req)) });
        fail('not_found', 'API route not found.', 404);
      }
      if (section === 'shopify' && part && !resourceId && !action) {
        if (req.method === 'GET' && part === 'status') return send(res, 200, await shopify.status(row));
        if (req.method === 'GET' && part === 'products') return send(res, 200, await shopify.products(row));
        if (req.method === 'GET' && part === 'orders') return send(res, 200, await shopify.orders(row));
        if (['sales', 'sales-refresh'].includes(part)) {
          if (url.search) fail('invalid_input', 'Shopify sales routes accept no query parameters.');
          if (req.method === 'GET' && part === 'sales') return send(res, 200, await shopify.sales(row));
          if (req.method === 'POST' && part === 'sales-refresh') {
            object(await readBody(req), []);
            return send(res, 200, await shopify.refreshSales(session, row));
          }
          fail('not_found', 'API route not found.', 404);
        }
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
          const merchantApps = env.SHOPIFY_MERCHANT_APPS_ENABLED === 'yes';
          object(body, merchantApps ? ['shopDomain', 'clientId', 'clientSecret'] : ['shopDomain'], ['shopDomain']);
          if (merchantApps && Object.hasOwn(body, 'clientId') !== Object.hasOwn(body, 'clientSecret')) fail('invalid_input', 'Supply both Client ID and Client Secret, or omit both to reconnect the saved app.');
          const { domain } = await import('./security.js');
          if (merchantApps && body.shopDomain !== row.shop_domain) fail('invalid_input', 'Connect only the canonical shop domain bound to this store.');
          if (domain(body.shopDomain) !== row.shop_domain) fail('invalid_input', 'Connect only the shop domain bound to this store.');
          return send(res, 200, await shopify.begin(session, row, ...(merchantApps ? [body] : [])));
        }
        if (part === 'payments') {
          const merchantEnabled = env.MULCH_MERCHANT_WHOP_ONBOARDING_ENABLED === 'yes';
          object(body, merchantEnabled ? ['action', 'country'] : ['action'], ['action']);
          if (!['connect', 'refresh', 'payouts'].includes(body.action)) fail('invalid_input', 'Payment action must be connect, refresh or payouts.');
          if (Object.hasOwn(body, 'country') && (body.action !== 'connect' || typeof body.country !== 'string' || !/^[A-Z]{2}$/.test(body.country))) fail('invalid_input', 'An uppercase country declaration is allowed only on Connect.');
          if (merchantEnabled) return send(res, 200, await merchantOnboarding.connection(session, row, body.action, body.country));
          return send(res, 200, await models.fees.connection(row, body.action));
        }
      }
      if (part || resourceId || action) fail('not_found', 'API route not found.', 404);
      if (section === 'consent' && req.method === 'POST') return send(res, 200, { store: await models.consent(session.user, storeId, await readBody(req)) });
      if (req.method !== 'GET') fail('not_found', 'API route not found.', 404);
      switch (section) {
        case 'bootstrap': {
          const [store, resources, analytics, fees] = await Promise.all([models.publicStore(row), models.resourcesForBootstrap(row), models.analytics(row), models.fees.summary(storeId)]);
          return send(res, 200, { store, user: publicUser(session.user), resources, analytics, fees, capabilities: capabilities(row.plan, store) });
        }
        case 'analytics': {
          for (const key of url.searchParams.keys()) if (key !== 'period') fail('invalid_input', 'Only the analytics period query is supported.');
          return send(res, 200, { analytics: await models.analytics(row, url.searchParams.get('period') || '30d') });
        }
        case 'orders': return send(res, 200, { items: await models.orders(row) });
        case 'abandoned': return send(res, 200, { items: [] });
        case 'subscribers': premium(row.plan); return send(res, 200, { items: [] });
        case 'fees': return send(res, 200, await models.fees.summary(storeId));
        case 'setup-check': {
          // Status is a saved DB-only read, not Connect, native proof or refresh.
          const [store, fees, merchantStatus] = await Promise.all([models.publicStore(row), models.fees.summary(storeId), merchantOnboarding.status(row)]);
          return send(res, 200, { checks: setupChecks(store, fees, merchantStatus) });
        }
        case 'billing': return send(res, 200, models.billing(row));
        default: fail('not_found', 'API route not found.', 404);
      }
    } catch (error) {
      const issue = shopifyCallbackIssue(error);
      if (req.method === 'GET' && req.url?.split('?')[0] === '/api/shopify/callback' && issue) {
        // Fixed categories only: never log URL, code, state, HMAC, host or keys.
        console.warn(JSON.stringify({ event: 'shopify_callback_rejected', issue }));
      }
      errorResponse(res, error);
    }
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 15000;
  server.keepAliveTimeout = 5000;
  server.stopBackgroundTasks = async () => { await Promise.all([shopperCompletion.stop(), shopperOperations.stop(), productRuntimes.stop()]); };
  server.once('listening', () => {
    Promise.resolve(shopperCompletion.start()).catch(() => {});
    Promise.resolve(shopperOperations.start()).catch(() => {});
    Promise.resolve(productRuntimes.start()).catch(() => {});
  });
  server.once('close', () => { Promise.resolve(server.stopBackgroundTasks()).catch(() => {}); });
  return server;
}
