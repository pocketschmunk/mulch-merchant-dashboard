import { createRoot } from 'react-dom/client';
import { parseShopperRoute } from './lib/shopper-checkout';
import { parseEngagementRoute } from './lib/customer-engagement';
import { parseEnrollmentRoute, parseStoreOfferRoute } from './lib/customer-subscription-enrollment';
import './styles.css';
export { parseShopperRoute } from './lib/shopper-checkout';
const root = document.getElementById('root');
if (!root) throw new Error('The merchant application root is missing.');
const appRoot = createRoot(root);
const path = window.location.pathname;
const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const portal = new RegExp(`^/customer-portal/(${uuid})$`, 'i').exec(path);
if (parseShopperRoute(path)) {
  void Promise.all([import('./pages/ShopperCheckout'), import('./shopper-checkout.css')]).then(([{ ShopperCheckoutPage }]) => appRoot.render(<ShopperCheckoutPage />));
} else if (parseEnrollmentRoute(path)) {
  void Promise.all([import('./pages/CustomerSubscriptionEnrollment'), import('./shopper-checkout.css')]).then(([{ CustomerSubscriptionEnrollment }]) => appRoot.render(<CustomerSubscriptionEnrollment />));
} else if (parseStoreOfferRoute(path)) {
  void Promise.all([import('./pages/CustomerSubscriptionOfferEntry'), import('./shopper-checkout.css')]).then(([{ CustomerSubscriptionOfferEntry }]) => appRoot.render(<CustomerSubscriptionOfferEntry />));
} else if (parseEngagementRoute(path)) {
  void import('./pages/CustomerEngagement').then(({ CustomerEngagementPublic }) => appRoot.render(<CustomerEngagementPublic />));
} else if (portal) {
  void Promise.all([import('./pages/CustomerPortal'), import('./shopper-checkout.css')]).then(([{ CustomerPortal }]) => appRoot.render(<CustomerPortal storeId={portal[1].toLowerCase()} />));
} else if (new RegExp(`^/customer-offers/(checkouts|cancellation-intents|acceptances)/${uuid}$`, 'i').test(path)) {
  void Promise.all([import('./pages/CustomerUpsells'), import('./shopper-checkout.css')]).then(([{ CustomerUpsellsPage }]) => appRoot.render(<CustomerUpsellsPage />));
} else {
  void import('./App').then(({ App }) => appRoot.render(<App />));
}
