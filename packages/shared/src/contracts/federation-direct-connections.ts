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

export interface PwrDrvrConnectStatus {
  origin: string;
  account: "signed_out" | "signing_in" | "signed_in";
  /** The service's label for the account. It has no email address to show. */
  workspace?: string;
  presence: PwrDrvrConnectPresence;
  notice?: PwrDrvrConnectNotice;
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
