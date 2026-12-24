/** The two parts of Settings → Experimental → Direct connections that are not settings. */

/** The Dormer app whose connection engine PwrAgent uses. */
export type DormerLinkStatus =
  | { state: "missing" }
  /** Installed, but this version cannot share its engine. */
  | { state: "outdated"; canOpen: boolean }
  | { state: "ready"; version: string; canOpen: boolean; supportsVpnPreference: boolean };

export type PwrDrvrConnectNotice =
  "sign_in_failed" | "sign_in_expired" | "sign_in_denied" | "signed_out" | "device_revoked";

/** The device's own connection to the service, not a connection to another computer. */
export type PwrDrvrConnectPresence =
  "stopped" | "connecting" | "online" | "waiting" | "signed_out" | "device_revoked" | "replaced" | "failed";

export interface PwrDrvrConnectComputer {
  name: string;
  self: boolean;
  online: boolean;
  /** Pinned in Federation here. Being in the account gives no access. */
  paired: boolean;
}

/** What the account's plan or limits stop. The sign-in and the device key stay. */
export interface PwrDrvrConnectLimit {
  kind: "subscription_required" | "limit_reached" | "relay_used_up" | "relay_off";
  /** The service's billing page, when it named one. Always on the service's own address. */
  upgradeUrl?: string;
}

export interface PwrDrvrConnectStatus {
  origin: string;
  account: "signed_out" | "signing_in" | "signed_in";
  /** The name of a shared team. Absent for a personal account, for which the service sends no name. */
  team?: string;
  /** Where the person sees and removes their computers. Absent when the service address is not a URL. */
  manageUrl?: string;
  presence: PwrDrvrConnectPresence;
  notice?: PwrDrvrConnectNotice;
  limit?: PwrDrvrConnectLimit;
  computers: PwrDrvrConnectComputer[];
}

export type FederationDirectConnectionsAction =
  "status" | "check-dormer" | "open-dormer" | "sign-in" | "cancel-sign-in" | "sign-out";

export interface FederationDirectConnectionsRequest {
  action: FederationDirectConnectionsAction;
}

export interface FederationDirectConnectionsStatus {
  dormer: DormerLinkStatus;
  connect: PwrDrvrConnectStatus;
  /** The sign-in page, while a sign-in waits for the browser. */
  signInUrl?: string;
  /** Another PwrAgent process runs Federation for this profile, and owns the account too. */
  ownedElsewhere: boolean;
}
