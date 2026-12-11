import type { Access, Session, Store } from '../types';
import { validStoreAccess } from './access';
import { paidGate } from './routes';

export const SHOPIFY_SETUP_PATH = '/dashboard/settings/shopify';

// Only current server-returned access and store metadata choose the first screen.
export function authenticatedLandingPath(session: Session | null, access: Access | null, stores: Store[], preferredStoreId = ''): string {
  const gate = paidGate(session, access);
  if (gate === 'login') return '/login';
  if (gate === 'purchase') return '/purchase';
  const owned = stores.filter(store => validStoreAccess(store, access));
  const store = preferredStoreId ? owned.find(item => item.id === preferredStoreId) : owned[0];
  return store?.readiness.shopify === 'verified' ? '/dashboard' : SHOPIFY_SETUP_PATH;
}

// A restored session may enter at the dashboard root. Normal in-app navigation
// excludes that root so an unfinished merchant can still visit Home intentionally.
export function isDashboardEntryPath(path: string, includeDashboardRoot = false): boolean {
  return ['/', '/purchase', '/login', '/signup'].includes(path)
    || includeDashboardRoot && (path === '/dashboard' || path === '/dashboard/');
}
