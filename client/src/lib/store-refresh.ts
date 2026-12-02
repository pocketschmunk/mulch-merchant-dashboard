import type { Access, Bootstrap } from '../types';
import type { Requester } from './api';
import { storePath } from './api';
import { validStoreAccess } from './access';

export async function currentStoreBootstrap(api: Requester, storeId: string, access: Access | null, isCurrent: () => boolean): Promise<Bootstrap | null> {
  if (!storeId || !isCurrent()) return null;
  const result = await api<Bootstrap>(storePath(storeId, 'bootstrap'));
  // Selection/session can change while the request is pending. Discard old data
  // rather than overwriting the currently selected store's completed bootstrap.
  if (!isCurrent()) return null;
  if (result.store.id !== storeId || !validStoreAccess(result.store, access)) throw new Error('The server did not return a store with current bound paid entitlement.');
  return result;
}
