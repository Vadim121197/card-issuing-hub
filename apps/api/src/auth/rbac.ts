import { schema } from '@hub/core';

export const ROLES = ['distributor_admin', 'master_admin', 'merchant_operator', 'viewer'] as const;
export type Role = (typeof ROLES)[number];

export const PERMISSIONS = [
  'master:create',
  'sub:create',
  'merchant:read',
  'apikey:manage',
  'kyb:submit',
  'kyb:read',
  'wallet:create',
  'wallet:read',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

export const ROLE_PERMISSIONS: Readonly<Record<Role, ReadonlySet<Permission>>> = {
  distributor_admin: new Set(PERMISSIONS),
  master_admin: new Set<Permission>([
    'sub:create',
    'merchant:read',
    'apikey:manage',
    'kyb:submit',
    'kyb:read',
    'wallet:create',
    'wallet:read',
  ]),
  merchant_operator: new Set<Permission>(['merchant:read', 'kyb:submit', 'kyb:read', 'wallet:create', 'wallet:read']),
  viewer: new Set<Permission>(['merchant:read', 'kyb:read', 'wallet:read']),
};

/** A key may only mint keys for roles that are not more powerful than its own. */
export const ROLE_RANK: Readonly<Record<Role, number>> = {
  distributor_admin: 3,
  master_admin: 2,
  merchant_operator: 1,
  viewer: 0,
};

/** The authenticated caller, derived from an API key or JWT. */
export interface Principal {
  keyId: string;
  distributorId: string;
  /** null = distributor-wide scope. */
  merchantId: string | null;
  role: Role;
}

type MerchantRow = typeof schema.merchants.$inferSelect;

export const hasPermission = (p: Principal, perm: Permission): boolean => ROLE_PERMISSIONS[p.role].has(perm);

/**
 * Tenant isolation rule. A principal sees:
 *  - distributor scope: every merchant of its distributor;
 *  - master scope: that master and its sub-merchants;
 *  - sub scope: only that sub-merchant.
 */
export function canAccessMerchant(p: Principal, m: Pick<MerchantRow, 'id' | 'parentId' | 'distributorId'>): boolean {
  if (m.distributorId !== p.distributorId) return false;
  if (p.merchantId === null) return true;
  return m.id === p.merchantId || m.parentId === p.merchantId;
}
