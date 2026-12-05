import { string, type RecordData } from './api.js';
import { PRODUCT_IDS, PRODUCT_PROFILES } from '../../../packages/shared/src/products.js';

export const PRODUCTS = PRODUCT_IDS.map((value) => ({ value, label: PRODUCT_PROFILES[value].label }));

// The grant for a request, as the engine takes it: the request and the digest of the scope its card shows.
export const grantAction = (permission: RecordData): { command: string; args: RecordData } => ({
  command: 'permission_grant',
  args: { requestId: permission.id, scopeDigest: string(permission, 'scopeDigest') },
});
