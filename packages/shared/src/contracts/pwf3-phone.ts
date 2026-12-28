import { Pwf3CoreFeature, Pwf3GrantScope, Pwf3ProfileId as Profile, Pwf3ConnectVersion } from "./pwf3";

/** Extra rights on an already paired sending phone. These are upper bounds.
 * Each consumer still restricts the operation, purpose, owner and thread. */
export const phonePermissions = ["attachments", "terminal"] as const;
export type PhonePermission = typeof phonePermissions[number];
export interface ConnectDevice {
  key: string;
  send: boolean;
  permissions?: PhonePermission[];
}

export const phoneScope: Record<PhonePermission, bigint> = {
  attachments: Pwf3GrantScope.SCOPE_BLOB_WRITE,
  terminal: Pwf3GrantScope.SCOPE_PTY_OPERATE,
};

export const phoneExtras = phonePermissions.reduce((mask, permission) => mask | phoneScope[permission], 0n);
export const phoneUpload = 7n | phoneScope.attachments;
export const phoneTerminal = 7n | phoneScope.terminal;

/** A paired phone or a single desktop leg. Pin, runtime policy and negotiated
 * protocol all constrain new operations. A scope alone proves no support. */
export function phoneOperations(grants: bigint, features: bigint, profiles?: ReadonlyMap<number, number>) {
  if (!(features & Pwf3CoreFeature.CORE_PHONE_OPERATIONS) || (grants & 7n) !== 7n
    || (profiles?.get(Profile.CONNECT) ?? 0) < Pwf3ConnectVersion.viewer) return 0n;
  let mask = 0n;
  if ((profiles?.get(Profile.THREADS_CORE) ?? 0) >= 2) mask |= phoneScope.attachments;
  if ((profiles?.get(Profile.REALTIME_PTY) ?? 0) >= 1 && (features & Pwf3CoreFeature.CORE_STREAM_RELAY)) mask |= phoneScope.terminal;
  return mask & grants;
}

export function pairedDevice({ key, send, permissions }: ConnectDevice): ConnectDevice {
  const allowed = send === true && Array.isArray(permissions)
    ? phonePermissions.filter(permission => permissions.includes(permission)) : [];
  return { key, send: send === true, ...(allowed.length && { permissions: allowed }) };
}

export function deviceScopes(device: ConnectDevice): bigint {
  const { send, permissions } = pairedDevice(device);
  return permissions?.reduce((mask, permission) => mask | phoneScope[permission], 15n) ?? (send ? 15n : 3n);
}
