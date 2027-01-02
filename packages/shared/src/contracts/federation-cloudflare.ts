/**
 * Reference material the setup pane can open, named rather than addressed.
 *
 * The renderer never supplies a URL — the main process resolves each key from a
 * fixed table — so no page or API response can turn `shell.openExternal` into an
 * arbitrary navigation. Account-scoped dashboard keys are interpolated with the
 * account id held in the main process.
 */
export type CloudflareSetupLink =
  | "mtls-docs"
  | "mtls-plans"
  | "signature-algorithms"
  | "service-token-docs"
  | "oauth-docs"
  | "github-login-docs"
  | "dash-mtls"
  | "dash-service-tokens"
  | "dash-endpoint-application"
  | "dash-tunnels"
  | "dash-login-methods"
  | "dash-zone-overview"
  | "dash-zero-trust"
  | "cloudflared-update-docs";

/**
 * Which credential Cloudflare Access admits this endpoint's clients with.
 *
 * `service-token` works on every Zero Trust plan and is the default. `oauth`
 * has each person sign in through the organization's login methods (GitHub,
 * one-time PIN, …) using Cloudflare's Managed OAuth, which Cloudflare marks as
 * Beta. `mtls` needs a Contract plan — confirmed unavailable on Free, where the
 * certificate authority upload is refused outright.
 */
export type CloudflareFederationGate = "service-token" | "oauth" | "mtls";

/**
 * What an operator has typed but not yet committed.
 *
 * Saved without validation and without the API token, which is never written
 * to disk. A draft is what lets setup be left half-done and resumed later; it
 * enables nothing on its own.
 */
export type CloudflareSetupDraft = {
  accountId?: string;
  zoneId?: string;
  hostname?: string;
  gate?: CloudflareFederationGate;
  emails?: string[];
};

/**
 * This instance's own sign-in to a Cloudflare endpoint that uses the `oauth`
 * gate — the client half, independent of any gateway this profile runs.
 *
 * `sign-in-required` means a refresh was refused (the grant expired or the
 * person was removed from the policy), so only an interactive sign-in helps.
 */
export type CloudflareSignInStatus = {
  endpoint: string;
  state: "signed-in" | "signed-out" | "sign-in-required";
  signedInAt?: string;
  accessExpiresAt?: string;
  /**
   * When this sign-in's grant ends and Access asks for another, known only
   * when the gateway's setup file carried its grant lifetime.
   */
  signInExpiresAt?: string;
  lastError?: string;
};

export type CloudflareSetupRequest =
  | { action: "connect-permission"; key: string; permission: import("./pwf3-phone").PhonePermission; allow: boolean }
  | { action: "connect-status" | "connect-unlink" | "connect-retry" | "connect-pair" | "connect-dismiss" }
  | { action: "connect-gateway" }
  | { action: "connect-tailscale" }
  | { action: "connect-tailscale-direct" }
  /**
   * One click from Unavailable to Connect online for a sign-in gateway missing
   * its Access values: sign in if needed, read the values back, then check
   * Connect. `reauthorize` replaces an account authorization Cloudflare refused.
   */
  | { action: "connect-repair"; reauthorize?: boolean }
  | { action: "connect-approve"; nonce: string; key: string; send: boolean }
  | { action: "connect-revoke"; key: string }
  /** `refresh` re-reads the installed connector, for the pane's "Check again". */
  | { action: "status"; refresh?: boolean }
  /** The form's IDs, when entered, scope the token template to them. */
  | { action: "token-link"; accountId?: string; zoneId?: string }
  | { action: "account-token-link"; gate: CloudflareFederationGate }
  | { action: "authorize-account" | "cancel-authorization" }
  | { action: "select-zone"; key: string }
  | { action: "plan-gateway"; hostname: string; emails: string[] }
  | { action: "check-gateway-review"; hostname: string; emails: string[]; reviewKey: string }
  | { action: "gateway-progress" }
  | { action: "install-link" }
  | { action: "open-link"; link: CloudflareSetupLink }
  | { action: "save-draft"; draft: CloudflareSetupDraft }
  | {
      action: "connect";
      token: string;
      accountId: string;
      zoneId: string;
      /** The gate the operator chose; decides which Access permission is checked. */
      gate?: CloudflareFederationGate;
    }
  | { action: "disconnect" }
  | {
      action: "provision";
      hostname: string;
      listenPort: number;
      gate?: CloudflareFederationGate;
      /** Guided setup must still be targeting the issuer shown during review. */
      reviewedTeamDomain?: string;
      /** Opaque snapshot of the scope, allowlist and resources shown by guided setup. */
      reviewKey?: string;
      /** Required for the `oauth` gate: who may sign in. */
      emails?: string[];
    }
  | { action: "set-emails"; emails: string[] }
  /**
   * Delete everything this setup recorded in Cloudflare, then forget it. The
   * main process confirms first; resources the setup did not create are never
   * touched.
   */
  | { action: "remove" }
  | { action: "audit" }
  | { action: "validate" }
  | { action: "start" }
  | { action: "stop" }
  | { action: "set-gateway-enabled"; enabled: boolean }
  | {
      action: "export-client";
      label: string;
      password: string;
      /** Lifetime of the enrollment invite inside the file, 1–24 hours. */
      inviteTtlHours?: number;
    }
  | { action: "start-computer"; hostname: string }
  | { action: "authorize-computer"; address: string; attempt: string }
  | { action: "cancel-computer"; attempt: string }
  | { action: "join-computer"; attempt: string; code: string }
  | { action: "import-client"; password: string }
  | { action: "revoke-client"; id: string }
  /** Restart one client's 90 days. Its service token keeps its id and secret. */
  | { action: "renew-client"; id: string }
  | { action: "sign-in" }
  | { action: "cancel-sign-in" }
  /** Send the browser back to a waiting sign-in's authorization page. */
  | { action: "reopen-sign-in" }
  | { action: "sign-out" };

export type CloudflareClientConnection = {
  endpoint: string;
  /**
   * `elsewhere`: federation is connected to the gateway through a different
   * configured endpoint, so this one is not in use right now.
   */
  state: "connected" | "elsewhere" | "connecting" | "rejected" | "disconnected";
  /** The gateway's display label, once it is known. */
  gateway?: string;
  /** Why it is not connected, when there is a reason. */
  detail?: string;
  since?: string;
};

export type CloudflareSecurityCheck = {
  id?: "dns" | "https-auth" | "https-anon" | "wss-auth" | "wss-anon" | "signin"
    | "validator-expiry" | "validator-expiry-unknown" | "client-expiry";
  transient?: boolean;
  label: string;
  passed: boolean;
  detail: string;
};

/** Saved Access values a phone's sign-in is checked against; neither is a secret. */
export type ConnectVerificationField = "audience" | "team-domain";

/**
 * Why the last audit could not read the Access team domain: Cloudflare refused
 * the token (401/403), answered without a Zero Trust organization, or could not
 * be read (another status or no answer). Carries no status text or body.
 */
export type AccessTeamDomainReadFailure = "refused" | "no-organization" | "unavailable";

/** The step the one-click iPhone repair is on. */
export type ConnectRepairStep = "sign-in" | "read" | "check";

/**
 * Why the one-click iPhone repair stopped before checking Connect: no browser
 * sign-in in this build and no account authorization, the team-domain read
 * failed, Cloudflare returned the values without saying why, another gateway
 * check failed, or Cloudflare did not extend the gateway's validator token.
 */
export type ConnectRepairStop = "account-token" | AccessTeamDomainReadFailure | "missing" | "checks" | "renewal";

/**
 * Why PwrAgent Connect could not use this computer's gateway for phones. It
 * names what is wrong, never a credential, so the UI can say what still works
 * and where to repair it.
 */
export type ConnectGatewayReadiness =
  | { kind: "no-gateway" }
  | { kind: "not-sign-in"; gate: CloudflareFederationGate }
  | { kind: "unpublished" }
  | { kind: "validator"; revoked: boolean }
  | { kind: "validator-expired" }
  | { kind: "verification-metadata"; missing: ConnectVerificationField[] }
  | { kind: "access-changed" }
  | { kind: "legacy-link" }
  | { kind: "gateway-unavailable" }
  | { kind: "edge-unavailable" }
  | { kind: "access-checks"; failed: string[] }
  | { kind: "sign-in-discovery" };

/**
 * Why a connected computer is missing from a phone's combined list: it speaks
 * the legacy protocol, is reached through another gateway, runs an older
 * build, or does not share threads here. `read-only` ones are listed but an
 * older build cannot open their threads.
 */
export type ConnectOmission = "protocol" | "relayed" | "update" | "access" | "read-only";

export type PhoneRoute = "cloudflare" | "tailscale-serve" | "tailscale-direct";

export type CloudflareSetupStatus = {
  connect?: {
    route?: PhoneRoute;
    /** External HTTPS port for Serve (omitted for 443) or listen port for Direct over tailnet. */
    port?: number;
    linked: boolean;
    state: "off" | "starting" | "online" | "reconnecting" | "failed";
    detail?: string;
    /** Set while Connect cannot use the gateway; cleared once it is online. */
    readiness?: ConnectGatewayReadiness;
    /**
     * A paired phone authenticated but left before the PWF3 session role
     * exchange this computer requires: evidence of mismatched builds.
     */
    compatibility?: { observedAt: number; detail: string };
    hostname?: string;
    devices?: import("./pwf3-phone").ConnectDevice[];
    /** Public Federation identity. Independent of the phone pairing host. */
    relayGateway?: string;
    /**
     * Connected computers whose threads a phone paired here cannot list, or
     * can list but not open. For this computer's settings only: a phone never
     * learns the names or number of computers it cannot see.
     */
    omitted?: { label: string; reason: ConnectOmission }[];
    invite?: { url: string; nonce: string; expires: number; candidate?: { key: string; code: string } };
  };
  /**
   * For a sign-in gateway: the saved Access values phones need that this
   * setup lacks. Computer federation does not use them. `renewBy` is the
   * saved expiry of the validator token once it is due for renewal; it can be
   * stale when someone renewed the token in Cloudflare.
   */
  accessVerification?: { missing: ConnectVerificationField[]; teamDomainRead?: AccessTeamDomainReadFailure; renewBy?: string };
  /** The one-click iPhone repair: the step it is on while running, or why its last run stopped. */
  connectRepair?: { step?: ConnectRepairStep; reached?: ConnectRepairStep[]; stopped?: ConnectRepairStop };
  connected: boolean;
  gatewayPlan?: { hostname: string; emails: string[]; teamDomain: string; reviewKey: string; resources: string[] };
  gatewayProgress?: string[];
  /** Earliest hostname check (Unix milliseconds), only while a new DNS record propagates. */
  dnsCheckAfter?: number;
  /** Elapsed publication deadline still awaiting a first admission check in this setup session. */
  dnsValidationDue?: number;
  accountName?: string;
  admissionVerified?: boolean;
  browserAuthorization?: boolean;
  zones?: { key: string; name: string; account: string }[];
  gatewayEnabled?: boolean;
  gatewayConnection?: {
    state: "disabled" | "unconfigured" | "listener-unavailable" | "waiting-dns" | "connected" | "unreachable";
    connector: "pwragent" | "external" | "none";
    checkedAt?: string;
    detail?: string;
  };
  /** The gate a provisioned endpoint uses; absent before one exists. */
  gate?: CloudflareFederationGate;
  accountId?: string;
  zoneId?: string;
  zoneName?: string;
  hostname?: string;
  /**
   * Before an endpoint exists: a conventional hostname nothing in the zone uses
   * yet, found when the account was connected.
   */
  suggestedHostname?: string;
  /** The loopback port the tunnel sends traffic to, as recorded by the setup. */
  listenPort?: number;
  tunnelId?: string;
  applicationId?: string;
  certificateId?: string;
  /**
   * What this setup has created in Cloudflare so far, by name. A setup that
   * stopped partway lists exactly what "Start over" would delete.
   */
  resources?: string[];
  connectorRunning: boolean;
  connectorInstalled: boolean;
  /** Live edge readiness from this process's connector, not an Access policy audit. */
  connectorHealth?: {
    state: "stopped" | "connecting" | "connected" | "unavailable" | "failed";
    detail?: string;
  };
  /** The current gateway listener matches the published tunnel's origin port. */
  gatewayListening?: boolean;
  /** The installed cloudflared's version, when it reports one. */
  connectorVersion?: string;
  /**
   * A newer cloudflared release than the installed one; absent when current or
   * when the latest release could not be looked up.
   */
  connectorUpdate?: string;
  phase?: string;
  /** `renewalDue`: its service token has lapsed or soon will, and can be renewed. */
  clients: Array<{ id: string; label: string; expiresAt: string; revoked: boolean; renewalDue?: boolean }>;
  /** `service-token` gate only: when the gateway's own token lapses, once it is due. */
  gatewayTokenRenewBy?: string;
  /**
   * This instance as a client of a Cloudflare endpoint: whether federation is
   * connected through it, in the terms Federation health uses.
   */
  clientConnection?: CloudflareClientConnection;
  /** Profile enrollment and private credentials are independent of socket state. */
  computerPairing?: "available" | "enrolled" | "private-credentials";
  /** A browser sign-in is waiting for the person to finish it. */
  signInPending?: boolean;
  /** `oauth` gate only: the people the Access policy lets sign in. */
  emails?: string[];
  draft?: CloudflareSetupDraft;
  signIn?: CloudflareSignInStatus;
  checks?: CloudflareSecurityCheck[];
  checkedAt?: string;
  message?: string;
};
