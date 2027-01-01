import { Pwf3CoreFeature, Pwf3GrantScope, Pwf3ProfileId as Profile, Pwf3ConnectVersion, PWF3_GIT_WORKSPACE_VERSION } from "./pwf3";

/** Extra rights on an already paired sending phone. These are upper bounds.
 * Each consumer still restricts the operation, purpose, owner and thread. */
export const phonePermissions = ["attachments", "terminal", "git", "merge", "settings"] as const;
export type PhonePermission = typeof phonePermissions[number];
export interface ConnectDevice {
  key: string;
  send: boolean;
  permissions?: PhonePermission[];
}

/** One quoted TOML array entry. Only the target owner may enable sending. */
export function phoneRelayEntry(gateway: string | undefined, key: string) {
  if (!gateway || !/^[A-Za-z0-9_-]{1,128}$/.test(gateway) || !/^[A-Za-z0-9_-]{43}$/.test(key)) return;
  return JSON.stringify(gateway + "/device-" + key + "/read");
}

export const phoneScope = {
  attachments: Pwf3GrantScope.SCOPE_BLOB_WRITE,
  terminal: Pwf3GrantScope.SCOPE_PTY_OPERATE,
  git: Pwf3GrantScope.SCOPE_GIT_READ,
  merge: Pwf3GrantScope.SCOPE_GIT_WRITE,
} satisfies Record<Exclude<PhonePermission, "settings">, bigint>;
export const phoneScopePermissions = Object.keys(phoneScope) as (keyof typeof phoneScope)[];

export const phoneExtras = phoneScopePermissions.reduce((mask, permission) => mask | phoneScope[permission], 0n);
export const phoneUpload = 7n | phoneScope.attachments;
export const phoneTerminal = 7n | phoneScope.terminal;
export const phoneGit = 7n | phoneScope.git;
export const phoneMerge = phoneGit | phoneScope.merge;

/** The negotiated revision for operations, on either leg of a phone route.
 * A CONNECT profile alone is insufficient on an inventory-only owner. */
export function phoneRouteVersion(features: bigint, profiles?: ReadonlyMap<number, number>) {
  const version = profiles?.get(Profile.CONNECT) ?? 0;
  return features & Pwf3CoreFeature.CORE_PHONE_OPERATIONS ? version : Math.min(version, Pwf3ConnectVersion.reopen);
}

/** A paired phone or a single desktop leg. Pin, runtime policy and negotiated
 * protocol all constrain new operations. A scope alone proves no support. */
export function phoneOperations(grants: bigint, features: bigint, profiles?: ReadonlyMap<number, number>) {
  if ((grants & 7n) !== 7n || phoneRouteVersion(features, profiles) < Pwf3ConnectVersion.viewer) return 0n;
  let mask = 0n;
  if ((profiles?.get(Profile.THREADS_CORE) ?? 0) >= 2) mask |= phoneScope.attachments;
  if ((profiles?.get(Profile.REALTIME_PTY) ?? 0) >= 1 && (features & Pwf3CoreFeature.CORE_STREAM_RELAY)) mask |= phoneScope.terminal;
  if ((profiles?.get(Profile.WORKSPACE_GIT) ?? 0) >= PWF3_GIT_WORKSPACE_VERSION && (grants & phoneScope.git)) {
    mask |= phoneScope.git | phoneScope.merge;
  }
  return mask & grants;
}

export function pairedDevice({ key, send, permissions }: ConnectDevice): ConnectDevice {
  const allowed = send === true && Array.isArray(permissions)
    ? phonePermissions.filter(permission => permissions.includes(permission)
      && (permission !== "merge" || permissions.includes("git"))) : [];
  return { key, send: send === true, ...(allowed.length && { permissions: allowed }) };
}

export function deviceScopes(device: ConnectDevice): bigint {
  const { send, permissions } = pairedDevice(device);
  return send ? phoneScopePermissions.reduce((mask, permission) => permissions?.includes(permission) ? mask | phoneScope[permission] : mask, 15n) : 3n;
}
