import { createRoot } from 'react-dom/client';
import { parseShopperRoute } from './lib/shopper-checkout';
import './styles.css';
export { parseShopperRoute } from './lib/shopper-checkout';
const root = document.getElementById('root');
if (!root) throw new Error('The merchant application root is missing.');
const appRoot = createRoot(root);
const shopperRoute = parseShopperRoute(window.location.pathname);
if (shopperRoute) {
  // Never initialize merchant session/access/billing on these two strictly scoped public routes.
  void Promise.all([import('./pages/ShopperCheckout'), import('./shopper-checkout.css')]).then(([{ ShopperCheckoutPage }]) => appRoot.render(<ShopperCheckoutPage />));
} else {
  void import('./App').then(({ App }) => appRoot.render(<App />));
}
