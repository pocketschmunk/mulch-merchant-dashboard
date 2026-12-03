import { pathToFileURL } from 'node:url';
import { applyMerchantShopifyAppsSchema } from './migrate-merchant-shopify-apps.mjs';
import { applyMerchantWhopSchema } from './migrate-merchant-whop.mjs';

// Explicit one-time Render Docker command only. Normal startup never imports it.
export async function startWithMerchantOnboardingMigrations({
  env = process.env,
  applyShopify = applyMerchantShopifyAppsSchema,
  applyWhop = applyMerchantWhopSchema,
  start = () => import('../server/src/start.js'),
  report = message => console.log(message),
} = {}) {
  if (env.APPLY_MULCH_MERCHANT_ONBOARDING_RELEASE !== 'yes') {
    throw new Error('Explicit APPLY_MULCH_MERCHANT_ONBOARDING_RELEASE=yes is required. No schema or startup action was performed.');
  }
  const approved = { ...env, APPLY_MULCH_MERCHANT_SHOPIFY_APPS_SCHEMA: 'yes', APPLY_MULCH_MERCHANT_WHOP_SCHEMA: 'yes' };
  const shopify = await applyShopify({ env: approved });
  if (shopify?.installed !== true || shopify.version !== 4) throw new Error('Merchant Shopify schema verification is incomplete. Reconcile before retrying.');
  const whop = await applyWhop({ env: approved });
  if (whop?.installed !== true || whop.version !== 5) throw new Error('Merchant Whop schema verification is incomplete. Reconcile before retrying.');
  report('Explicit merchant onboarding schemas 4 and 5 installed and verified. No provider calls or payment activation.');
  return start();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await startWithMerchantOnboardingMigrations(); }
  catch { console.error('Merchant onboarding installation/startup could not be confirmed. Reconcile the result before retrying; no provider calls or payment activation.'); process.exitCode = 1; }
}
