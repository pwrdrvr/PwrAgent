/**
 * Connect service contract, version 1. Prose: docs/CONNECT.md.
 * This file has no imports, so other repositories can copy it unchanged.
 */
export const CONTRACT = 1;
export const SERVICE = "pwrdrvr-connect";
export const DEVICE_PROTOCOL = "pwrconnect.device.v1";
export const SESSION_PROTOCOL = "pwrconnect.session.v1";
export const TICKET_PROTOCOL_PREFIX = "pwrconnect-ticket.";
export const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

export const products = ["dormer", "pwragent"] as const;
export type Product = (typeof products)[number];

export interface Client {
  product: Product;
  name: string;
  /** Loopback: 127.0.0.1 or [::1], any port, path /callback (RFC 8252). */
  redirect: "loopback" | string;
}
export const clients: Readonly<Record<string, Client>> = {
  "dormer-desktop": {
    product: "dormer",
    name: "Dormer",
    redirect: "loopback",
  },
  "dormer-ios": {
    product: "dormer",
    name: "Dormer for iPhone",
    redirect: "com.pwrdrvr.dormer.ios:/oauth/callback",
  },
  "pwragent-desktop": {
    product: "pwragent",
    name: "PwrAgent",
    redirect: "loopback",
  },
  "pwragent-ios": {
    product: "pwragent",
    name: "PwrAgent for iPhone",
    redirect: "com.pwrdrvr.pwragent.mobile:/oauth/callback",
  },
};

export const scopes = ["connect", "manage"] as const;
export type Scope = (typeof scopes)[number];

/** Fixed by the contract. Milliseconds unless named otherwise. */
export const timing = {
  accessSeconds: 900,
  refreshIdle: 30 * 86_400_000,
  loginMax: 180 * 86_400_000,
  code: 60_000,
  login: 600_000,
  deviceCode: 600_000,
  devicePollSeconds: 5,
  proofSkew: 120_000,
  presence: 90_000,
  offer: 120_000,
  session: 12 * 3_600_000,
  sessionIdle: 120_000,
  ticket: 60_000,
  turnSeconds: 3600,
} as const;

export const sizes = {
  body: 16_384,
  signal: 16_384,
  signals: 512,
  relayFrame: 131_072,
} as const;

/** Operator-adjustable, per workspace. */
export interface Limits {
  devices: number;
  sessions: number;
  offersPerHour: number;
  pendingPerHost: number;
  relayBytesPerMonth: number;
  relayBytesPerSecond: number;
  turnPerDay: number;
}
export const defaultLimits: Limits = {
  devices: 50,
  sessions: 32,
  offersPerHour: 120,
  pendingPerHost: 8,
  relayBytesPerMonth: 20_000_000_000,
  relayBytesPerSecond: 4_000_000,
  turnPerDay: 200,
};

export type DeviceRole = "host" | "viewer";
export interface Identity {
  publicKey: string;
  signature: string;
}
export interface DeviceInput {
  name: string;
  platform: string;
  roles: DeviceRole[];
  visibility?: "private" | "workspace";
  capabilities?: string[];
  identity?: Identity;
}
export interface Device {
  deviceId: string;
  publicKey: string;
  product: Product;
  name: string;
  platform: string;
  roles: DeviceRole[];
  capabilities: string[];
  visibility: "private" | "workspace";
  identity: Identity | null;
  mine: boolean;
  self: boolean;
  online: boolean;
  lastSeenAt: number;
}
export interface Session {
  id: string;
  product: Product;
  role: DeviceRole;
  state: "pending" | "accepted" | "ended";
  requested: string[];
  granted: string[];
  peer: Device;
  createdAt: number;
  expiresAt: number;
  endedReason: EndReason | null;
}
export interface IceServer {
  urls: string[];
  username?: string;
  credential?: string;
}
export interface Join {
  url: string;
  ticket: string;
  ticketExpiresAt: number;
  expiresAt: number;
  iceServers: IceServer[];
  iceExpiresAt: number | null;
  relay: { maxFrameBytes: number; bytesPerSecond: number } | null;
}
/** Added to version 1 later. A service without plans sends none of it. */
export interface Billing {
  status?: string;
  trialEndsAt?: number | null;
  currentPeriodEnd?: number | null;
  upgradeUrl?: string | null;
  turnMinutesUsed?: number;
  turnMinutesLimit?: number;
  relayBytesLimit?: number;
  relayEnabled?: boolean;
}
export interface Usage {
  limits: Limits;
  devices: number;
  sessions: number;
  /** `enabled` was added to version 1 later. False: the operator does not relay this product. */
  relay: { month: string; bytes: number; reserved: number; enabled?: boolean };
  turn: {
    day: string;
    issued: number;
    bytesMeasured: boolean;
    minutesUsed?: number;
    minutesLimit?: number;
  };
  billing?: Billing;
}

export type EndReason =
  "closed" | "declined" | "expired" | "revoked" | "idle" | "limit";
export type DeviceEvent =
  | { type: "hello"; deviceId: string; contract: number }
  | { type: "offer"; session: Session }
  | { type: "accepted"; session: Session }
  | { type: "declined"; sessionId: string }
  | { type: "ended"; sessionId: string; reason: EndReason }
  | { type: "devices" };
export type SessionMessage =
  | { type: "signal"; seq: number; payload: string }
  | { type: "peer"; present: boolean }
  | { type: "undelivered"; seq: number }
  | { type: "ended"; reason: EndReason };

export const closeCodes = {
  normal: 1000,
  invalid: 4400,
  unauthorized: 4401,
  expired: 4408,
  replaced: 4409,
  limit: 4429,
} as const;
export const closeCodeFor = (reason: EndReason): number =>
  reason === "revoked"
    ? closeCodes.unauthorized
    : reason === "expired" || reason === "idle"
      ? closeCodes.expired
      : reason === "limit"
        ? closeCodes.limit
        : closeCodes.normal;

/** The exact bytes a product identity key signs to vouch for a device key. */
export const identityMessage = (input: {
  origin: string;
  product: Product;
  workspace: string;
  deviceId: string;
  publicKey: string;
}) =>
  new TextEncoder().encode(
    [
      "pwrconnect-identity-v1",
      input.origin,
      input.product,
      input.workspace,
      input.deviceId,
      input.publicKey,
    ].join("\n"),
  );
