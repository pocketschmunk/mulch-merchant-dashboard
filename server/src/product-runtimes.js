import { isComplimentaryStore } from './complimentary-access.js';
import { createCustomerWhopAuth, isCustomerWhopAuthPublicPath } from './customer-whop-auth.js';
import { createCustomerPortalWhopAuth } from './customer-portal-whop-auth.js';
import { createCustomerSubscriptions, matchesCustomerSubscriptionsPublic } from './customer-subscriptions.js';
import { createCustomerPortal, isCustomerPortalPublicPath } from './customer-portal.js';
import { createCustomerSubscriptionPortalAdapter } from './customer-subscription-portal-adapter.js';
import { createCustomerUpsells, isCustomerUpsellsPublicPath } from './customer-upsells.js';
import { createCustomerRetention } from './customer-retention.js';
import { createCustomerFutureDeliveries } from './customer-future-deliveries.js';
import { createCustomerEngagement, isCustomerEngagementPublicPath } from './customer-engagement.js';
import { createCustomerTracking, isCustomerTrackingPublicPath } from './customer-tracking.js';
import { createCustomerRefunds } from './customer-refunds.js';
import { createCheckoutDomains } from './checkout-domains.js';
import { openOrderSnapshot } from './shopper-order-contract.js';
import { Vault } from '@mulch/merchant-fees/src/vault.js';
import { fail, send, uuid } from './security.js';

const PRIVATE_SECTIONS = new Set(['customer-subscriptions','customer-portal','customer-upsells','customer-engagement','customer-tracking','customer-refunds','checkout-domain']);
const PRESENTATION = /^\/api\/customer-presentation\/checkouts\/([^/]+)$/;
export const isProductRuntimePublicPath = pathname => PRESENTATION.test(pathname)
  || [isCustomerWhopAuthPublicPath,matchesCustomerSubscriptionsPublic,isCustomerPortalPublicPath,isCustomerUpsellsPublicPath,isCustomerEngagementPublicPath,isCustomerTrackingPublicPath].some(match => match(pathname))
  || pathname === '/api/checkout-domain/store' || /^\/api\/checkout-domain\/checkouts(?:\/[^/]+(?:\/pay)?)?$/.test(pathname);

export function createProductRuntimes(options) {
  const {pool,env,models,shopify,entitlements,shopperCheckout: original,shopperOrders,authority,review,completion,provider} = options;
  const supplied = options.adapters ?? {};
  let engagement;
  const checkout = Object.freeze({ ...original,
    async create(storeId,input) {
      if (engagement?.configured) await engagement.resolveCheckout({storeId,requestId:input?.requestId,items:input?.items});
      return original.create(storeId,input);
    },
    async pay(id,token,input) {
      if (engagement?.configured) {
        const row = await original.authorize(id,token);
        // Only before a new submission. Already-submitted payments keep their
        // original reconciliation path even after publication/consent changes.
        // Checkout rows do not contain a payment state. The shared fee attempt
        // owns this transition, including unknown/lost provider outcomes.
        const attempts = (await pool.query(`SELECT status,payment_id FROM mulch_fee_attempts
          WHERE store_id=$1 AND command_key=$2`,[row.store_id,`mulch-checkout-${id}`])).rows;
        const attempt = attempts[0];
        if (attempts.length === 0 || (attempts.length === 1 && !attempt.payment_id && ['quoting','prepared'].includes(attempt.status))) {
          const snapshot = openOrderSnapshot(row,env.PAYLOAD_ENCRYPTION_KEY);
          await engagement.resolveCheckout({storeId:row.store_id,requestId:row.request_id,items:snapshot.input.items});
        }
      }
      return original.pay(id,token,input);
    }
  });
  const shared = {...options,shopperCheckout:checkout,shopperAuthority:authority,shopperReview:review};
  const customerWhopAuth = supplied.customerWhopAuth ?? createCustomerWhopAuth({...shared,shopperCheckout:original,authority});
  const portalWhopAuth = supplied.portalWhopAuth ?? createCustomerPortalWhopAuth(shared);
  const customerIdentities = new WeakMap();
  const customerPortalAuth = supplied.customerAuth ?? Object.freeze({
    async portalSession(req,scope) {
      for (const auth of [portalWhopAuth,customerWhopAuth]) {
        if (typeof auth.portalSession !== 'function') continue;
        try { const session=await auth.portalSession(req,scope); if(session?.authenticated===true)return session; } catch {}
      }
      return {authenticated:false};
    },
    async paymentMethodStatus(req,scope) {
      const status = await portalWhopAuth.paymentMethodStatus(req,scope);
      if (status?.state === 'buyer_sign_in_required' && typeof customerWhopAuth?.verify === 'function') {
        try {
          const identity = await customerWhopAuth.verify(req,{storeId:scope.storeId});
          if (identity?.verified === true && identity.storeId === scope.storeId && identity.customerId === scope.customerId) {
            return await portalWhopAuth.paymentMethodStatus(req,scope,identity);
          }
        } catch {}
      }
      return status;
    },
    async beginPaymentMethodConsent(req,res,scope) {
      try { return await portalWhopAuth.beginPaymentMethodConsent(req,res,scope); }
      catch (error) {
        if (error?.code === 'customer_portal_auth_required' && typeof customerWhopAuth?.verify === 'function' && typeof customerWhopAuth?.verifyCsrf === 'function') {
          let identity;
          try { identity = await customerWhopAuth.verify(req,{storeId:scope.storeId}); } catch { throw error; }
          if (identity?.verified !== true || identity.storeId !== scope.storeId || identity.customerId !== scope.customerId) throw error;
          if (await customerWhopAuth.verifyCsrf(req,identity) !== true) {
            fail('csrf_invalid','Current genuine Whop buyer sign-in and its CSRF token are required.',403);
          }
          return portalWhopAuth.beginPaymentMethodConsent(req,res,scope,{...identity,csrfVerified:true});
        }
        throw error;
      }
    },
    createPaymentMethodSetup(req,scope) { return portalWhopAuth.createPaymentMethodSetup(req,scope); },
    completePaymentMethodSetup(req,scope) { return portalWhopAuth.completePaymentMethodSetup(req,scope); },
    async verify(req,scope) {
      for (const auth of [portalWhopAuth,customerWhopAuth]) {
        if (typeof auth.verify !== 'function') continue;
        try {
          const identity=await auth.verify(req,scope);
          if(identity?.verified!==true||identity.storeId!==scope.storeId)continue;
          customerIdentities.set(identity,{req,auth}); return identity;
        } catch {}
      }
      fail('portal_unauthorized','A current genuine customer sign-in is required.',401);
    },
    async verifyCsrf(req,identity) {
      const issued=customerIdentities.get(identity);
      if(!issued||issued.req!==req||typeof issued.auth.verifyCsrf!=='function')return false;
      try { return await issued.auth.verifyCsrf(req,identity)===true; } catch { return false; }
    }
  });
  const deliveryVault = /^[a-fA-F0-9]{64}$/.test(env.PAYLOAD_ENCRYPTION_KEY ?? '') && !/^0{64}$/.test(env.PAYLOAD_ENCRYPTION_KEY) ? new Vault(env.PAYLOAD_ENCRYPTION_KEY) : undefined;
  const retention = supplied.retention ?? createCustomerRetention(shared);
  const futureDeliveries = supplied.futureDeliveries ?? createCustomerFutureDeliveries({pool,models,deliveryVault,
    shopperCheckout:original,executionHooksInstalled:true});
  const subscriptions = supplied.subscriptions ?? createCustomerSubscriptions({...shared,customers:supplied.customers ?? customerWhopAuth,
    subscriptionProvider:supplied.subscriptionProvider,paymentMethods:portalWhopAuth,retention,futureDeliveries});
  const portalAdapter = supplied.portalAdapter ?? createCustomerSubscriptionPortalAdapter({pool,models,env,deliveryVault,futureDeliveryEngine:futureDeliveries});
  const portal = supplied.portal ?? createCustomerPortal({...shared,subscriptionAdapter:portalAdapter,customerAuth:customerPortalAuth,deliveryVault});
  engagement = supplied.engagement ?? createCustomerEngagement(shared);
  const customerUpsellAuth = supplied.customers ?? Object.freeze({
    async authenticate(req,expected) {
      for (const auth of [portalWhopAuth,customerWhopAuth]) {
        if (typeof auth?.authenticate !== 'function') continue;
        try { return await auth.authenticate(req,expected); } catch {}
      }
      fail('customer_auth_required','A current genuine Whop customer sign-in is required.',401);
    },
    portalSession(req,scope) { return customerPortalAuth.portalSession(req,scope); }
  });
  const upsells = supplied.upsells ?? createCustomerUpsells({...shared,customers:customerUpsellAuth,
    subscriptionProvider:supplied.subscriptionProvider,upsellsProvider:supplied.upsellsProvider,retentionProvider:supplied.retentionProvider,retentionRuntime:retention});
  const storefront = supplied.storefront ?? {async publishedStore(storeId) {
    uuid(storeId);
    const publication = (await pool.query(`SELECT p.id,p.store_id,s.owner_id FROM mulch_engagement_publications p
      JOIN mulch_app_stores s ON s.id=p.store_id
      JOIN mulch_app_resources r ON r.id=p.resource_id AND r.store_id=p.store_id AND r.version=p.resource_version
      WHERE p.store_id=$1 AND p.enabled=true
      AND p.kind='buy-link' ORDER BY p.published_at DESC,p.id LIMIT 1`,[storeId])).rows[0];
    if (!publication) return null;
    const row = await models.storeRow(publication.owner_id,storeId);
    const expiry = row.owner_admin_access === true || isComplimentaryStore(row) ? Date.now()+300000 : Math.min(new Date(row.paid_until).getTime(),new Date(row.verification_expires_at).getTime(),Date.now()+300000);
    if (!(expiry>Date.now())) return null;
    return {storeId,publicationId:publication.id,origin:env.APP_ORIGIN,published:true,verified:true,paidAccess:true,expiresAt:new Date(expiry).toISOString()};
  }};
  const tracking = supplied.tracking ?? createCustomerTracking({...shared,storefront,provider:supplied.trackingProvider,secrets:supplied.trackingSecrets});
  const refunds = supplied.refunds ?? createCustomerRefunds({...shared,provider:supplied.refundProvider});
  const domains = supplied.domains ?? createCheckoutDomains({...shared,provider:supplied.domainProvider});
  const controllers = {portalWhopAuth,customerWhopAuth,subscriptions,portal,upsells,engagement,tracking,refunds,domains};
  let worker=null,working=null,refundCursor='00000000-0000-0000-0000-000000000000';
  async function dispatchRefunds() {
    if (refunds.configured !== true || typeof refunds.postEvent !== 'function' || !await refunds.postingSchemaReady()) return 0;
    // Fair keyset traversal revisits original recorded orders. Notification IDs
    // never authorize money: postEvent independently verifies current ownership,
    // actual successful owner-issued Whop refund and the original manual gateway.
    const rows = (await pool.query(`SELECT a.id AS attempt_id,a.store_id::uuid AS store_id,a.payment_id,o.account_id
      FROM mulch_fee_attempts a JOIN mulch_shopper_orders o ON o.attempt_id=a.id AND o.payment_id=a.payment_id
      WHERE a.id>$1::uuid AND a.status='succeeded' AND a.payment_id IS NOT NULL AND o.state='recorded'
      ORDER BY a.id LIMIT 5`,[refundCursor])).rows;
    if (!rows.length) { refundCursor='00000000-0000-0000-0000-000000000000'; return 0; }
    let count=0;
    for (const row of rows) {
      refundCursor=row.attempt_id;
      try { await refunds.postEvent({attemptId:row.attempt_id,storeId:row.store_id,paymentId:row.payment_id,accountId:row.account_id}); count++; }
      catch (error) {
        console.warn(JSON.stringify({
          event: 'mulch_customer_refund_dispatch_error',
          attemptId: row.attempt_id,
          storeId: row.store_id,
          code: typeof error?.code === 'string' ? error.code : 'unknown_error',
          status: Number.isSafeInteger(error?.status) ? error.status : null,
        }));
      }
    }
    return count;
  }
  async function handle(req,res,url,context={}) {
    if (PRESENTATION.test(url.pathname)) {
      if(req.method!=='GET'||url.search) fail('not_found','Presentation route not found.',404);
      const id=PRESENTATION.exec(url.pathname)[1]; uuid(id);
      const token=req.headers['x-mulch-checkout-token'];
      if(typeof token!=='string') fail('not_found','Buyer checkout access is required.',404);
      const row=await original.authorize(id,token);
      let presentation=null;
      if(engagement.configured){const snapshot=openOrderSnapshot(row,env.PAYLOAD_ENCRYPTION_KEY);presentation=await engagement.resolveCheckout({storeId:row.store_id,requestId:row.request_id,items:snapshot.input.items});}
      send(res,200,{storeId:row.store_id,presentation}); return true;
    }
    if(context.row){const section=url.pathname.split('/')[4];if(!PRIVATE_SECTIONS.has(section))return false;}
    else if(!isProductRuntimePublicPath(url.pathname))return false;
    if(!context.row) {
      if(typeof portalWhopAuth.handleStart==='function'&&await portalWhopAuth.handleStart(req,res,url))return true;
      if(typeof portalWhopAuth.maybeHandleCallback==='function'&&await portalWhopAuth.maybeHandleCallback(req,res,url))return true;
    }
    for(const controller of Object.values(controllers)) if(typeof controller.handle === 'function' && await controller.handle(req,res,url,context))return true;
    return false;
  }
  async function completed(job,result) {
    // Optional attribution is never allowed to turn a verified captured payment
    // or recorded order into a retry, create another charge or rewind its queue.
    if(result?.paymentStatus==='succeeded'||result?.paymentStatus==='paid') {
      await Promise.allSettled([engagement.recordOutcome({checkoutId:job.checkoutId}),tracking.recordPaymentCompletion({checkoutId:job.checkoutId})]);
    }
    if(subscriptions.configured&&job.source==='whop') {try{await subscriptions.paymentEvent(job);}catch{}}
  }
  function start(){subscriptions.startWorker();if((tracking.configured||refunds.configured)&&!worker){worker=setInterval(()=>{
    if(!working)working=Promise.allSettled([tracking.configured?tracking.dispatchOutbox({limit:5}):Promise.resolve(),dispatchRefunds()]).finally(()=>{working=null;});
  },30000);worker.unref?.();}}
  async function stop(){if(worker)clearInterval(worker);worker=null;await subscriptions.stopWorker();if(working)await working;}
  return Object.freeze({handle,checkout,completed,start,stop,dispatchRefunds,guardHost:domains.guardHost,customerPortalAuth,customerUpsellAuth,retention,futureDeliveries,...controllers});
}
