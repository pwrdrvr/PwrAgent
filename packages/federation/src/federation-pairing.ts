// Short-code pairing protocol (v2) using CPACE-X25519-SHA512
// (draft-irtf-cfrg-cpace-21) + HKDF-SHA256 + HMAC-SHA256 + AES-256-GCM.
//
// Security notes:
// - Balanced PAKE (CPace255): both peers map the 40-bit pairing code and a
//   fresh 128-bit session identifier (`sid`) onto an ephemeral Curve25519
//   generator via constant-time Elligator 2, then run X25519 on that generator.
// - Passive observers learn nothing, AND an active attacker impersonating the
//   host on a hostile LAN cannot run an offline dictionary search against the
//   40-bit code: each connection attempt yields at most one online guess, and
//   the host hard-locks the session after 5 wrong tries (or 5-minute TTL).
// - Low-order Curve25519 points (on the curve or twist) abort immediately
//   before deriving ISK or sending `/claim`.
// - After decryption, the joining client feeds the decrypted invite straight
//   into the existing Noise_IK_25519_AESGCM_SHA256 pinned-key enrollment.

import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdf,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from "node:crypto";
import type {
  FederationConnectionVia,
  FederationInstanceId,
  FederationPairingEnrolledPeer,
  FederationPairingEvent,
  FederationPairingSessionSnapshot,
  FederationPairingSessionState,
  FederationPeerRole,
} from "@pwragent/shared/contracts/federation";
import {
  FEDERATION_PAIRING_CODE_ALPHABET,
  FEDERATION_PAIRING_CODE_LENGTH,
  FEDERATION_PAIRING_MAX_ATTEMPTS,
  FEDERATION_PAIRING_PROTOCOL_VERSION,
  FEDERATION_PAIRING_TTL_MS,
  formatPairingCode,
  normalizePairingCode,
} from "@pwragent/shared/federation-pairing";
import {
  CPACE255_FIELD_SIZE_BYTES,
  calculateCpace255Generator,
  cpace255ScalarMultVfy,
  deriveCpace255Isk,
  lvCat,
  sampleCpace255Scalar,
} from "./cpace-x25519";
import {
  decodeFederationInvite,
  encodeFederationInvite,
  type FederationInvitePayload,
} from "./federation-enrollment";

export const PAIRING_CLOSED_HEADER = "X-PwrAgent-Pairing";
export const PAIRING_CLOSED_HEADER_VALUE = "closed";
export const PAIRING_MAX_BODY_BYTES = 2 * 1024;
export const PAIRING_HANDSHAKE_TTL_MS = 30_000;
export const PAIRING_MAX_PENDING_HANDSHAKES = 4;
export const PAIRING_MAX_STARTS_PER_IP_PER_MINUTE = 10;
export const PAIRING_MAX_RATE_LIMIT_KEYS = 256;
export const PAIRING_RATE_WINDOW_MS = 60_000;
export const PAIRING_HKDF_INFO = "pwragent-pair v2";

export const PAIRING_CPACE_CI = lvCat(
  Buffer.from("pwragent-pair-host-v2", "ascii"),
  Buffer.from("pwragent-pair-client-v2", "ascii"),
);
export const PAIRING_CPACE_AD_HOST = Buffer.from("pwragent-pair-v2:host", "ascii");
export const PAIRING_CPACE_AD_CLIENT = Buffer.from("pwragent-pair-v2:client", "ascii");

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const SESSION_ID_BYTES = 16;
const MIN_SESSION_ID_BYTES = 16;
const MAX_SESSION_ID_BYTES = 64;
const GCM_NONCE_BYTES = 12;
const GCM_TAG_BYTES = 16;

export function generatePairingCode(
  nextInt: (max: number) => number = (max) => randomInt(max),
): string {
  let code = "";
  const alphabetLen = FEDERATION_PAIRING_CODE_ALPHABET.length;
  for (let i = 0; i < FEDERATION_PAIRING_CODE_LENGTH; i += 1) {
    code += FEDERATION_PAIRING_CODE_ALPHABET[nextInt(alphabetLen)]!;
  }
  return code;
}

function decodeBase64UrlStrict(raw: string): Buffer | undefined {
  if (!raw || !BASE64URL_PATTERN.test(raw)) {
    return undefined;
  }
  const decoded = Buffer.from(raw, "base64url");
  if (decoded.toString("base64url") !== raw) {
    return undefined;
  }
  return decoded;
}

function lengthPrefix(chunk: Buffer | string): Buffer {
  const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
  const header = Buffer.alloc(4);
  header.writeUInt32BE(bytes.length, 0);
  return Buffer.concat([header, bytes]);
}

export type PairingTranscriptInput = {
  version: number;
  hostPublic: Buffer;
  clientPublic: Buffer;
  sessionId: string;
};

/**
 * Unambiguous length-prefixed transcript binding protocol version, CPace
 * public shares (`hostPublic`, `clientPublic`), and handshake `sessionId`.
 *
 * Intentionally excludes gatewayInstanceId so unauthenticated `/start`
 * responses reveal no gateway identity before the caller proves the code;
 * the gateway's identity and pinned keys travel inside the AES-256-GCM
 * ciphertext bound to this transcript as AAD.
 */
export function buildPairingTranscript(input: PairingTranscriptInput): Buffer {
  return Buffer.concat([
    lengthPrefix(String(input.version)),
    lengthPrefix(input.hostPublic),
    lengthPrefix(input.clientPublic),
    lengthPrefix(input.sessionId),
  ]);
}

function runHkdfAsync(ikm: Buffer, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    hkdf(
      "sha256",
      ikm,
      salt,
      Buffer.from(PAIRING_HKDF_INFO, "utf8"),
      64,
      (err, derivedKey) => {
        if (err) reject(err);
        else resolve(Buffer.from(derivedKey));
      },
    );
  });
}

/**
 * Derives independent MAC and AES-256-GCM keys from the CPace Intermediate
 * Session Key (`ISK`) via HKDF-SHA256 as recommended by
 * draft-irtf-cfrg-cpace-21.
 */
export async function derivePairingKeys(params: {
  isk: Buffer;
  sid: Buffer;
}): Promise<{ macKey: Buffer; aesKey: Buffer }> {
  const okm = await runHkdfAsync(params.isk, params.sid);
  return {
    macKey: okm.subarray(0, 32),
    aesKey: okm.subarray(32, 64),
  };
}

export function computePairingMac(
  macKey: Buffer,
  domain: "claim" | "host",
  transcript: Buffer,
): Buffer {
  return createHmac("sha256", macKey)
    .update(lengthPrefix(domain))
    .update(transcript)
    .digest();
}

export function encryptPairingPayload(params: {
  aesKey: Buffer;
  transcript: Buffer;
  payloadJson: string;
  nonce?: Buffer;
}): { nonce: Buffer; ciphertext: Buffer } {
  const nonce = params.nonce ?? randomBytes(GCM_NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", params.aesKey, nonce);
  cipher.setAAD(params.transcript);
  const encrypted = Buffer.concat([
    cipher.update(Buffer.from(params.payloadJson, "utf8")),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return {
    nonce,
    ciphertext: Buffer.concat([encrypted, tag]),
  };
}

export function decryptPairingPayload(params: {
  aesKey: Buffer;
  transcript: Buffer;
  nonce: Buffer;
  ciphertext: Buffer;
}): string {
  if (
    params.nonce.length !== GCM_NONCE_BYTES
    || params.ciphertext.length < GCM_TAG_BYTES
  ) {
    throw new Error("Invalid encrypted pairing payload.");
  }
  const body = params.ciphertext.subarray(0, params.ciphertext.length - GCM_TAG_BYTES);
  const tag = params.ciphertext.subarray(params.ciphertext.length - GCM_TAG_BYTES);
  const decipher = createDecipheriv("aes-256-gcm", params.aesKey, params.nonce);
  decipher.setAAD(params.transcript);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(body), decipher.final()]);
  return plaintext.toString("utf8");
}

function sanitizeRemoteAddress(remoteAddress: string | undefined): string | undefined {
  if (!remoteAddress) return undefined;
  const trimmed = remoteAddress.trim();
  if (!trimmed) return undefined;
  return trimmed.startsWith("::ffff:") ? trimmed.slice(7) : trimmed;
}

type PendingHandshake = {
  sessionId: string;
  sidBytes: Buffer;
  pairingSessionId: string;
  hostScalar: Buffer;
  hostPublic: Buffer;
  expiresAt: number;
};

type ActivePairingSession = {
  connectEndpoint?: string;
  id: string;
  code: string;
  permissionRole: FederationPeerRole;
  invite: FederationInvitePayload;
  enrollmentId?: string;
  createdAt: number;
  expiresAt: number;
  attemptsLeft: number;
  state: FederationPairingSessionState;
  lastWrongAttempt?: { remoteAddress?: string; at: number };
  claimedBy?: { remoteAddress?: string; at: number };
  enrolledPeer?: FederationPairingEnrolledPeer;
};

export type PairingHttpResponse = {
  status: number;
  headers?: Record<string, string>;
  body?: Record<string, unknown>;
};

export type FederationPairingSessionsOptions = {
  now?: () => number;
  ttlMs?: number;
  maxAttempts?: number;
  generateCode?: () => string;
  onEvent?: (event: FederationPairingEvent) => void;
};

/**
 * In-memory short-code pairing session coordinator for a Federation gateway.
 *
 * Maintains at most one active pairing session at a time, runs CPACE-X25519-SHA512
 * (v2) to eliminate active-impersonator offline dictionary attacks, enforces
 * bounded pending handshakes and per-IP `/start` rate limits, and serializes
 * `/claim` evaluations so concurrent requests can never double-spend
 * `attemptsLeft` or release an invite more than once. Zero SQLite writes.
 */
export class FederationPairingSessions {
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly maxAttempts: number;
  private readonly generateCode: () => string;
  private readonly listeners = new Set<(event: FederationPairingEvent) => void>();
  private session?: ActivePairingSession;
  private disposed = false;
  private readonly pendingHandshakes = new Map<string, PendingHandshake>();
  private readonly startsByIp = new Map<string, number[]>();
  private claimChain: Promise<void> = Promise.resolve();
  private expiryTimer?: ReturnType<typeof setTimeout>;

  constructor(options: FederationPairingSessionsOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.ttlMs = options.ttlMs ?? FEDERATION_PAIRING_TTL_MS;
    this.maxAttempts = options.maxAttempts ?? FEDERATION_PAIRING_MAX_ATTEMPTS;
    this.generateCode = options.generateCode ?? (() => generatePairingCode());
    if (options.onEvent) {
      this.listeners.add(options.onEvent);
    }
  }

  subscribe(listener: (event: FederationPairingEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: FederationPairingEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Listener errors must never destabilize the pairing state machine.
      }
    }
  }

  private clearPendingHandshakes(): void {
    for (const handshake of this.pendingHandshakes.values()) {
      handshake.hostScalar.fill(0);
    }
    this.pendingHandshakes.clear();
  }

  private deletePendingHandshake(sessionId: string): PendingHandshake | undefined {
    const existing = this.pendingHandshakes.get(sessionId);
    if (existing) {
      this.pendingHandshakes.delete(sessionId);
    }
    return existing;
  }

  private toSnapshot(session: ActivePairingSession): FederationPairingSessionSnapshot {
    return {
      id: session.id,
      code: session.code,
      formattedCode: formatPairingCode(session.code),
      ...(session.connectEndpoint ? { connectEndpoint: session.connectEndpoint } : {}),
      permissionRole: session.permissionRole,
      createdAt: session.createdAt,
      expiresAt: session.expiresAt,
      attemptsLeft: session.attemptsLeft,
      state: session.state,
      ...(session.lastWrongAttempt ? { lastWrongAttempt: { ...session.lastWrongAttempt } } : {}),
      ...(session.claimedBy ? { claimedBy: { ...session.claimedBy } } : {}),
      ...(session.enrolledPeer ? { enrolledPeer: { ...session.enrolledPeer } } : {}),
    };
  }

  private clearExpiryTimer(): void {
    if (this.expiryTimer !== undefined) {
      clearTimeout(this.expiryTimer);
      this.expiryTimer = undefined;
    }
  }

  private scheduleExpiryTimer(session: ActivePairingSession): void {
    this.clearExpiryTimer();
    const delayMs = Math.max(0, session.expiresAt - this.now());
    // Avoid keeping headless Node processes alive solely for a pairing timer.
    this.expiryTimer = setTimeout(() => {
      this.expiryTimer = undefined;
      this.expireIfNeeded();
    }, delayMs + 25);
    this.expiryTimer.unref?.();
  }

  expireIfNeeded(): void {
    const now = this.now();
    for (const [id, handshake] of this.pendingHandshakes) {
      if (handshake.expiresAt <= now) {
        handshake.hostScalar.fill(0);
        this.pendingHandshakes.delete(id);
      }
    }
    const session = this.session;
    if (!session) return;
    if (
      (session.state === "open" || session.state === "claimed")
      && now >= session.expiresAt
    ) {
      session.state = "expired";
      this.clearPendingHandshakes();
      this.clearExpiryTimer();
      this.emit({
        kind: "expired",
        session: this.toSnapshot(session),
      });
    }
  }

  getSnapshot(): {
    session: FederationPairingSessionSnapshot | null;
    fullInvite?: string;
  } {
    this.expireIfNeeded();
    if (!this.session) {
      return { session: null };
    }
    return {
      session: this.toSnapshot(this.session),
      ...(this.session.state === "open"
        ? { fullInvite: encodeFederationInvite(this.session.invite) }
        : {}),
    };
  }

  /**
   * Starts a new pairing session, cancelling any previously open session.
   * Returns the replaced pending `enrollmentId` (if any) so the caller can
   * revoke the old unused invite token.
   */
  start(params: {
    connectEndpoint?: string;
    invite: FederationInvitePayload;
    permissionRole: FederationPeerRole;
    enrollmentId?: string;
  }): {
    session: FederationPairingSessionSnapshot;
    fullInvite: string;
    replacedEnrollmentId?: string;
  } {
    if (this.disposed) {
      throw new Error("Pairing coordinator is disposed.");
    }
    this.expireIfNeeded();
    let replacedEnrollmentId: string | undefined;
    if (
      this.session
      && (this.session.state === "open" || this.session.state === "claimed")
    ) {
      replacedEnrollmentId = this.session.enrollmentId;
      this.session.state = "cancelled";
      this.emit({
        kind: "cancelled",
        session: this.toSnapshot(this.session),
      });
    }
    this.clearPendingHandshakes();
    const createdAt = this.now();
    const expiresAt = Math.min(createdAt + this.ttlMs, params.invite.expiresAt);
    const session: ActivePairingSession = {
      id: `pair-${randomBytes(12).toString("base64url")}`,
      code: this.generateCode(),
      permissionRole: params.permissionRole,
      connectEndpoint: params.connectEndpoint,
      invite: params.connectEndpoint
        ? { ...params.invite, gatewayUrl: params.connectEndpoint, gatewayEndpoints: [params.connectEndpoint], expiresAt }
        : { ...params.invite, expiresAt },
      enrollmentId: params.enrollmentId,
      createdAt,
      expiresAt,
      attemptsLeft: this.maxAttempts,
      state: "open",
    };
    this.session = session;
    this.scheduleExpiryTimer(session);
    const snapshot = this.toSnapshot(session);
    const fullInvite = encodeFederationInvite(session.invite);
    this.emit({ kind: "snapshot", session: snapshot, fullInvite });
    return {
      session: snapshot,
      fullInvite,
      ...(replacedEnrollmentId ? { replacedEnrollmentId } : {}),
    };
  }

  /**
   * Updates the permission role and re-minted invite on an open session
   * without rotating the user-visible 4-4 code.
   */
  updateRole(params: {
    invite: FederationInvitePayload;
    permissionRole: FederationPeerRole;
    enrollmentId?: string;
  }): {
    session: FederationPairingSessionSnapshot;
    fullInvite: string;
    replacedEnrollmentId?: string;
  } {
    this.expireIfNeeded();
    const session = this.session;
    if (!session || session.state !== "open") {
      throw new Error("No open pairing session to update.");
    }
    const replacedEnrollmentId = session.enrollmentId;
    session.permissionRole = params.permissionRole;
    session.invite = { ...params.invite, expiresAt: session.expiresAt };
    session.enrollmentId = params.enrollmentId;
    const snapshot = this.toSnapshot(session);
    const fullInvite = encodeFederationInvite(session.invite);
    this.emit({ kind: "snapshot", session: snapshot, fullInvite });
    return {
      session: snapshot,
      fullInvite,
      ...(replacedEnrollmentId ? { replacedEnrollmentId } : {}),
    };
  }

  cancel(): { cancelled: boolean; cancelledEnrollmentId?: string } {
    this.expireIfNeeded();
    const session = this.session;
    if (!session || (session.state !== "open" && session.state !== "claimed")) {
      return { cancelled: false };
    }
    const cancelledEnrollmentId = session.enrollmentId;
    session.state = "cancelled";
    this.clearPendingHandshakes();
    this.clearExpiryTimer();
    this.emit({
      kind: "cancelled",
      session: this.toSnapshot(session),
    });
    return {
      cancelled: true,
      ...(cancelledEnrollmentId ? { cancelledEnrollmentId } : {}),
    };
  }

  /**
   * Marks the active session enrolled when a peer completes Noise IK
   * enrollment using the session's one-time invite token (whether delivered via
   * the short pairing code or the full-invite fallback).
   */
  notifyEnrollmentCompleted(params: {
    inviteToken: string;
    peerId: FederationInstanceId;
    label: string;
    permissionRole: FederationPeerRole;
    remoteAddress?: string;
    via?: FederationConnectionVia;
  }): boolean {
    this.expireIfNeeded();
    const session = this.session;
    if (!session) return false;
    if (session.invite.token !== params.inviteToken) return false;
    if (session.state !== "open" && session.state !== "claimed") return false;
    const peer: FederationPairingEnrolledPeer = {
      peerId: params.peerId,
      label: params.label,
      permissionRole: params.permissionRole,
      ...(params.remoteAddress
        ? { remoteAddress: sanitizeRemoteAddress(params.remoteAddress) }
        : {}),
      ...(params.via ? { via: params.via } : {}),
    };
    session.state = "enrolled";
    session.enrolledPeer = peer;
    this.clearPendingHandshakes();
    this.clearExpiryTimer();
    this.emit({
      kind: "enrolled",
      session: this.toSnapshot(session),
      peer,
    });
    return true;
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
    this.clearExpiryTimer();
    this.clearPendingHandshakes();
    this.startsByIp.clear();
    if (
      this.session
      && (this.session.state === "open" || this.session.state === "claimed")
    ) {
      this.session.state = "cancelled";
    }
    this.session = undefined;
  }

  handleHello(): PairingHttpResponse {
    if (this.disposed) {
      return {
        status: 404,
        headers: {
          [PAIRING_CLOSED_HEADER]: PAIRING_CLOSED_HEADER_VALUE,
        },
      };
    }
    this.expireIfNeeded();
    if (this.session && this.session.state === "open") {
      return {
        status: 200,
        body: {
          v: FEDERATION_PAIRING_PROTOCOL_VERSION,
          open: true,
        },
      };
    }
    return {
      status: 404,
      headers: {
        [PAIRING_CLOSED_HEADER]: PAIRING_CLOSED_HEADER_VALUE,
      },
    };
  }

  private recordStartRateLimit(remoteAddress: string | undefined): boolean {
    const now = this.now();
    const key = sanitizeRemoteAddress(remoteAddress) ?? "unknown";
    const cutoff = now - PAIRING_RATE_WINDOW_MS;
    const existing = this.startsByIp.get(key);
    const recent = existing
      ? existing.filter((ts) => ts > cutoff && ts <= now)
      : [];
    if (recent.length >= PAIRING_MAX_STARTS_PER_IP_PER_MINUTE) {
      // Refresh recency so actively rate-limited IPs stay at the tail.
      this.startsByIp.delete(key);
      this.startsByIp.set(key, recent);
      return false;
    }
    recent.push(now);
    this.startsByIp.delete(key);
    this.startsByIp.set(key, recent);
    // Keep rate-limit map strictly bounded (<= PAIRING_MAX_RATE_LIMIT_KEYS) in
    // O(1) amortized work: inspect a small prefix for expired keys, then evict
    // the oldest key if still over budget.
    if (this.startsByIp.size > PAIRING_MAX_RATE_LIMIT_KEYS) {
      let scanned = 0;
      for (const [ip, timestamps] of this.startsByIp) {
        scanned += 1;
        const fresh = timestamps.filter((ts) => ts > cutoff && ts <= now);
        if (fresh.length === 0) {
          this.startsByIp.delete(ip);
        } else if (fresh.length !== timestamps.length) {
          this.startsByIp.set(ip, fresh);
        }
        if (this.startsByIp.size <= PAIRING_MAX_RATE_LIMIT_KEYS || scanned >= 8) {
          break;
        }
      }
      while (this.startsByIp.size > PAIRING_MAX_RATE_LIMIT_KEYS) {
        const oldestKey = this.startsByIp.keys().next().value;
        if (oldestKey === undefined) break;
        this.startsByIp.delete(oldestKey);
      }
    }
    return true;
  }

  handleStart(params: {
    body: unknown;
    remoteAddress?: string;
  }): PairingHttpResponse {
    if (this.disposed) {
      return {
        status: 410,
        headers: { [PAIRING_CLOSED_HEADER]: PAIRING_CLOSED_HEADER_VALUE },
        body: { error: "closed" },
      };
    }
    this.expireIfNeeded();
    const session = this.session;
    if (!session) {
      return {
        status: 410,
        headers: { [PAIRING_CLOSED_HEADER]: PAIRING_CLOSED_HEADER_VALUE },
        body: { error: "closed" },
      };
    }
    if (session.state === "expired") {
      return { status: 410, body: { error: "expired" } };
    }
    if (session.state === "locked") {
      return { status: 410, body: { error: "locked" } };
    }
    if (session.state !== "open") {
      return {
        status: 410,
        headers: { [PAIRING_CLOSED_HEADER]: PAIRING_CLOSED_HEADER_VALUE },
        body: { error: "closed" },
      };
    }
    if (!this.recordStartRateLimit(params.remoteAddress)) {
      return {
        status: 429,
        body: { error: "rate-limited" },
      };
    }
    if (!params.body || typeof params.body !== "object" || Array.isArray(params.body)) {
      return { status: 400, body: { error: "invalid-request" } };
    }
    const payload = params.body as Record<string, unknown>;
    if (payload.v !== FEDERATION_PAIRING_PROTOCOL_VERSION) {
      if (typeof payload.v === "number") {
        return {
          status: 400,
          body: { error: "unsupported-version", v: FEDERATION_PAIRING_PROTOCOL_VERSION },
        };
      }
      return { status: 400, body: { error: "invalid-request" } };
    }
    if (this.pendingHandshakes.size >= PAIRING_MAX_PENDING_HANDSHAKES) {
      return { status: 429, body: { error: "too-many-handshakes" } };
    }

    const prs = Buffer.from(session.code, "utf8");
    let sidBytes: Buffer | undefined;
    let hostScalar: Buffer | undefined;
    let hostPublic: Buffer | null = null;
    try {
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const candidateSid = randomBytes(SESSION_ID_BYTES);
        const generator = calculateCpace255Generator({
          prs,
          ci: PAIRING_CPACE_CI,
          sid: candidateSid,
        });
        const candidateScalar = sampleCpace255Scalar();
        const candidatePublic = cpace255ScalarMultVfy(candidateScalar, generator);
        if (candidatePublic) {
          sidBytes = candidateSid;
          hostScalar = candidateScalar;
          hostPublic = candidatePublic;
          break;
        }
        candidateScalar.fill(0);
      }
    } finally {
      prs.fill(0);
    }
    if (!sidBytes || !hostScalar || !hostPublic) {
      return { status: 500, body: { error: "internal-error" } };
    }

    const handshakeId = sidBytes.toString("base64url");
    this.pendingHandshakes.set(handshakeId, {
      sessionId: handshakeId,
      sidBytes,
      pairingSessionId: session.id,
      hostScalar,
      hostPublic,
      expiresAt: Math.min(this.now() + PAIRING_HANDSHAKE_TTL_MS, session.expiresAt),
    });
    return {
      status: 200,
      body: {
        v: FEDERATION_PAIRING_PROTOCOL_VERSION,
        sessionId: handshakeId,
        hostPublic: hostPublic.toString("base64url"),
      },
    };
  }

  /**
   * Serializes `/claim` requests on a per-coordinator chain so overlapping
   * claims can never double-spend `attemptsLeft` or release the invite twice.
   */
  handleClaim(params: {
    body: unknown;
    remoteAddress?: string;
  }): Promise<PairingHttpResponse> {
    let resolveResult!: (response: PairingHttpResponse) => void;
    const resultPromise = new Promise<PairingHttpResponse>((resolve) => {
      resolveResult = resolve;
    });
    this.claimChain = this.claimChain
      .then(async () => {
        const response = await this.evaluateClaimSerialized(params);
        resolveResult(response);
      })
      .catch(() => {
        resolveResult({ status: 500, body: { error: "internal-error" } });
      });
    return resultPromise;
  }

  private async evaluateClaimSerialized(params: {
    body: unknown;
    remoteAddress?: string;
  }): Promise<PairingHttpResponse> {
    if (this.disposed) {
      return { status: 410, body: { error: "closed" } };
    }
    this.expireIfNeeded();
    if (!params.body || typeof params.body !== "object" || Array.isArray(params.body)) {
      return { status: 400, body: { error: "invalid-request" } };
    }
    const payload = params.body as Record<string, unknown>;
    if (payload.v !== FEDERATION_PAIRING_PROTOCOL_VERSION) {
      if (typeof payload.v === "number") {
        return {
          status: 400,
          body: { error: "unsupported-version", v: FEDERATION_PAIRING_PROTOCOL_VERSION },
        };
      }
      return { status: 400, body: { error: "invalid-request" } };
    }
    if (
      typeof payload.sessionId !== "string"
      || typeof payload.clientPublic !== "string"
      || typeof payload.mac !== "string"
    ) {
      return { status: 400, body: { error: "invalid-request" } };
    }

    const session = this.session;
    if (!session) {
      this.deletePendingHandshake(payload.sessionId)?.hostScalar.fill(0);
      return { status: 410, body: { error: "closed" } };
    }
    if (session.state === "expired") {
      this.deletePendingHandshake(payload.sessionId)?.hostScalar.fill(0);
      return { status: 410, body: { error: "expired" } };
    }
    if (session.state === "locked") {
      this.deletePendingHandshake(payload.sessionId)?.hostScalar.fill(0);
      return { status: 410, body: { error: "locked" } };
    }
    if (session.state !== "open") {
      this.deletePendingHandshake(payload.sessionId)?.hostScalar.fill(0);
      return { status: 410, body: { error: "closed" } };
    }

    // Consume the handshake single-use before verifying keys or deriving ISK.
    const handshake = this.deletePendingHandshake(payload.sessionId);
    if (
      !handshake
      || handshake.pairingSessionId !== session.id
      || handshake.expiresAt <= this.now()
    ) {
      handshake?.hostScalar.fill(0);
      return { status: 410, body: { error: "closed" } };
    }

    let sharedPoint: Buffer | null = null;
    let isk: Buffer | undefined;
    let macKey: Buffer | undefined;
    let aesKey: Buffer | undefined;
    try {
      const clientPublic = decodeBase64UrlStrict(payload.clientPublic);
      if (!clientPublic || clientPublic.length !== CPACE255_FIELD_SIZE_BYTES) {
        return { status: 400, body: { error: "invalid-key" } };
      }
      const clientMac = decodeBase64UrlStrict(payload.mac);
      if (!clientMac || clientMac.length !== 32) {
        return { status: 400, body: { error: "invalid-request" } };
      }

      sharedPoint = cpace255ScalarMultVfy(handshake.hostScalar, clientPublic);
      if (!sharedPoint) {
        return { status: 400, body: { error: "invalid-key" } };
      }

      isk = deriveCpace255Isk({
        sid: handshake.sidBytes,
        k: sharedPoint,
        ya: handshake.hostPublic,
        ada: PAIRING_CPACE_AD_HOST,
        yb: clientPublic,
        adb: PAIRING_CPACE_AD_CLIENT,
      });

      ({ macKey, aesKey } = await derivePairingKeys({
        isk,
        sid: handshake.sidBytes,
      }));

      // Re-check session liveness after awaiting HKDF (a cancel, restart,
      // dispose, or expiry could have landed while KDF ran).
      if (this.disposed) {
        return { status: 410, body: { error: "closed" } };
      }
      this.expireIfNeeded();
      const liveSession = this.session;
      if (liveSession !== session) {
        return { status: 410, body: { error: "closed" } };
      }
      const postKdfState: FederationPairingSessionState =
        liveSession.state as FederationPairingSessionState;
      if (postKdfState === "expired") {
        return { status: 410, body: { error: "expired" } };
      }
      if (postKdfState === "locked") {
        return { status: 410, body: { error: "locked" } };
      }
      if (postKdfState !== "open") {
        return { status: 410, body: { error: "closed" } };
      }

      const transcript = buildPairingTranscript({
        version: FEDERATION_PAIRING_PROTOCOL_VERSION,
        hostPublic: handshake.hostPublic,
        clientPublic,
        sessionId: handshake.sessionId,
      });
      const expectedClaimMac = computePairingMac(macKey, "claim", transcript);
      const macMatches =
        clientMac.length === expectedClaimMac.length
        && timingSafeEqual(clientMac, expectedClaimMac);

      const remoteAddress = sanitizeRemoteAddress(params.remoteAddress);

      if (!macMatches) {
        session.attemptsLeft = Math.max(0, session.attemptsLeft - 1);
        session.lastWrongAttempt = { remoteAddress, at: this.now() };
        if (session.attemptsLeft <= 0) {
          session.state = "locked";
          this.clearPendingHandshakes();
          this.clearExpiryTimer();
          this.emit({
            kind: "locked",
            session: this.toSnapshot(session),
          });
          return { status: 410, body: { error: "locked" } };
        }
        this.emit({
          kind: "attempt-failed",
          session: this.toSnapshot(session),
          attemptsLeft: session.attemptsLeft,
          remoteAddress,
        });
        return {
          status: 403,
          body: {
            error: "wrong-code",
            attemptsLeft: session.attemptsLeft,
          },
        };
      }

      const hostMac = computePairingMac(macKey, "host", transcript);
      const { nonce, ciphertext } = encryptPairingPayload({
        aesKey,
        transcript,
        payloadJson: JSON.stringify(session.invite),
      });
      session.state = "claimed";
      session.claimedBy = { remoteAddress, at: this.now() };
      this.clearPendingHandshakes();
      this.emit({
        kind: "claimed",
        session: this.toSnapshot(session),
        remoteAddress,
      });
      return {
        status: 200,
        body: {
          hostMac: hostMac.toString("base64url"),
          nonce: nonce.toString("base64url"),
          ciphertext: ciphertext.toString("base64url"),
        },
      };
    } finally {
      handshake.hostScalar.fill(0);
      sharedPoint?.fill(0);
      isk?.fill(0);
      macKey?.fill(0);
      aesKey?.fill(0);
    }
  }
}

export type PairingHelloClassification =
  | { kind: "open"; version: number }
  | { kind: "not-open" }
  | { kind: "version"; reportedVersion?: number }
  | { kind: "auth-required"; reason?: string }
  | { kind: "wrong-server" };

function isCloudflareAccessAuthChallenge(params: {
  status: number;
  isHttps: boolean;
  getHeader: (name: string) => string | null;
  bodyText?: string;
}): boolean {
  if (!params.isHttps) {
    return false;
  }
  if (params.status >= 300 && params.status < 400) {
    const location = params.getHeader("location")?.toLowerCase() ?? "";
    return (
      location.includes(".cloudflareaccess.com")
      || location.includes("/cdn-cgi/access/login")
    );
  }
  if (params.status === 401 || params.status === 403) {
    if (params.bodyText?.includes("Cloudflare ingress is disabled.")) {
      return false;
    }
    const wwwAuth = params.getHeader("www-authenticate")?.toLowerCase() ?? "";
    const server = params.getHeader("server")?.toLowerCase() ?? "";
    const hasCfAccessHeader =
      params.getHeader("cf-access-domain") !== null
      || params.getHeader("cf-access-authenticated-user-email") !== null
      || wwwAuth.includes("cf-access")
      || wwwAuth.includes("cloudflare");
    if (hasCfAccessHeader) {
      return true;
    }
    const hasCfRay = params.getHeader("cf-ray") !== null;
    if (
      hasCfRay
      && (params.status === 401
        || server.includes("cloudflare")
        || wwwAuth.includes("bearer")
        || (params.bodyText?.toLowerCase().includes("cloudflare access") ?? false))
    ) {
      return true;
    }
  }
  return false;
}

function isHttpsUrl(url: string): boolean {
  try {
    return new URL(url).protocol === "https:";
  } catch {
    return false;
  }
}

export function classifyPairingHelloResponse(params: {
  status: number;
  headers: { get(name: string): string | null } | Record<string, string | undefined>;
  bodyText: string;
  isHttps?: boolean;
}): PairingHelloClassification {
  const getHeader = (name: string): string | null => {
    if (typeof (params.headers as { get?: unknown }).get === "function") {
      return (params.headers as { get(n: string): string | null }).get(name);
    }
    const lower = name.toLowerCase();
    for (const [k, v] of Object.entries(params.headers as Record<string, string | undefined>)) {
      if (k.toLowerCase() === lower) return v ?? null;
    }
    return null;
  };

  if (
    params.status === 404
    && getHeader(PAIRING_CLOSED_HEADER)?.trim().toLowerCase() === PAIRING_CLOSED_HEADER_VALUE
  ) {
    return { kind: "not-open" };
  }
  if (
    isCloudflareAccessAuthChallenge({
      status: params.status,
      isHttps: params.isHttps === true,
      getHeader,
      bodyText: params.bodyText,
    })
  ) {
    return { kind: "auth-required" };
  }
  if (params.status !== 200) {
    return { kind: "wrong-server" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(params.bodyText);
  } catch {
    return { kind: "wrong-server" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { kind: "wrong-server" };
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.v !== "number" || typeof obj.open !== "boolean") {
    return { kind: "wrong-server" };
  }
  if (obj.v !== FEDERATION_PAIRING_PROTOCOL_VERSION) {
    return { kind: "version", reportedVersion: obj.v };
  }
  return obj.open ? { kind: "open", version: obj.v } : { kind: "not-open" };
}

export type PairingFetch = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

export type PairingHelloProbeResult =
  | PairingHelloClassification
  | { kind: "unreachable"; error: string };

export async function probePairingHello(params: {
  baseUrl: string;
  fetchImpl?: PairingFetch;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Optional edge auth headers (attached only on `https://` requests). */
  headers?: Record<string, string>;
}): Promise<PairingHelloProbeResult> {
  const fetchImpl = params.fetchImpl ?? globalThis.fetch;
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(new Error("timeout")),
    params.timeoutMs ?? 3_000,
  );
  const onParentAbort = () => controller.abort(params.signal?.reason);
  if (params.signal) {
    if (params.signal.aborted) {
      clearTimeout(timeout);
      return { kind: "unreachable", error: "aborted" };
    }
    params.signal.addEventListener("abort", onParentAbort, { once: true });
  }
  const httpsTarget = isHttpsUrl(params.baseUrl);
  const requestHeaders: Record<string, string> = {
    ...(httpsTarget && params.headers ? params.headers : {}),
    Accept: "application/json",
  };
  try {
    const response = await fetchImpl(params.baseUrl, {
      method: "GET",
      headers: requestHeaders,
      ...(httpsTarget ? { redirect: "manual" as const } : {}),
      signal: controller.signal,
    });
    const bodyText = await response.text();
    return classifyPairingHelloResponse({
      status: response.status,
      headers: response.headers,
      bodyText,
      isHttps: httpsTarget,
    });
  } catch (error) {
    return {
      kind: "unreachable",
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timeout);
    params.signal?.removeEventListener("abort", onParentAbort);
  }
}

export type PairingHandshakeClientResult =
  | {
      ok: true;
      invite: FederationInvitePayload;
      encodedInvite: string;
    }
  | {
      ok: false;
      errorCode:
        | "bad-format"
        | "unreachable"
        | "wrong-server"
        | "not-open"
        | "version"
        | "wrong-code"
        | "locked"
        | "expired"
        | "rate-limited"
        | "auth-required";
      attemptsLeft?: number;
      reason?: string;
    };

export async function runFederationPairingHandshake(params: {
  baseUrl: string;
  code: string;
  fetchImpl?: PairingFetch;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Optional edge auth headers (attached only on `https://` requests). */
  headers?: Record<string, string>;
}): Promise<PairingHandshakeClientResult> {
  const normalized = normalizePairingCode(params.code);
  if (normalized.kind !== "code" || !normalized.valid) {
    return { ok: false, errorCode: "bad-format" };
  }
  const fetchImpl = params.fetchImpl ?? globalThis.fetch;
  const base = params.baseUrl.replace(/\/+$/, "");
  const httpsTarget = isHttpsUrl(base);
  const authHeaders = httpsTarget && params.headers ? params.headers : undefined;

  const postJson = async (
    url: string,
    body: Record<string, unknown>,
  ): Promise<{ ok: true; response: Response; text: string } | { ok: false; error: string }> => {
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(new Error("timeout")),
      params.timeoutMs ?? 8_000,
    );
    const onAbort = () => controller.abort(params.signal?.reason);
    if (params.signal) {
      if (params.signal.aborted) {
        clearTimeout(timeout);
        return { ok: false, error: "aborted" };
      }
      params.signal.addEventListener("abort", onAbort, { once: true });
    }
    try {
      const response = await fetchImpl(url, {
        method: "POST",
        headers: {
          ...(authHeaders ?? {}),
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        ...(httpsTarget ? { redirect: "manual" as const } : {}),
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await response.text();
      return { ok: true, response, text };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    } finally {
      clearTimeout(timeout);
      params.signal?.removeEventListener("abort", onAbort);
    }
  };

  // Step 1: POST <base>/start
  const startRes = await postJson(`${base}/start`, {
    v: FEDERATION_PAIRING_PROTOCOL_VERSION,
  });
  if (!startRes.ok) {
    return { ok: false, errorCode: "unreachable", reason: startRes.error };
  }
  let startJson: Record<string, unknown> | undefined;
  try {
    const parsed: unknown = JSON.parse(startRes.text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      startJson = parsed as Record<string, unknown>;
    }
  } catch {
    startJson = undefined;
  }

  if (startRes.response.status === 410) {
    if (startJson?.error === "expired") return { ok: false, errorCode: "expired" };
    if (startJson?.error === "locked") return { ok: false, errorCode: "locked" };
    return { ok: false, errorCode: "not-open" };
  }
  if (
    isCloudflareAccessAuthChallenge({
      status: startRes.response.status,
      isHttps: httpsTarget,
      getHeader: (name) => startRes.response.headers.get(name),
      bodyText: startRes.text,
    })
  ) {
    return { ok: false, errorCode: "auth-required" };
  }
  if (startRes.response.status === 429) {
    return { ok: false, errorCode: "rate-limited" };
  }
  if (startRes.response.status === 400 && startJson?.error === "unsupported-version") {
    return { ok: false, errorCode: "version" };
  }
  if (startRes.response.status !== 200 || !startJson) {
    return { ok: false, errorCode: "wrong-server" };
  }
  if (typeof startJson.v !== "number") {
    return { ok: false, errorCode: "wrong-server" };
  }
  if (startJson.v !== FEDERATION_PAIRING_PROTOCOL_VERSION) {
    return { ok: false, errorCode: "version" };
  }
  if (
    typeof startJson.sessionId !== "string"
    || typeof startJson.hostPublic !== "string"
  ) {
    return { ok: false, errorCode: "wrong-server" };
  }

  const sidBytes = decodeBase64UrlStrict(startJson.sessionId);
  const hostPublic = decodeBase64UrlStrict(startJson.hostPublic);
  if (
    !sidBytes
    || sidBytes.length < MIN_SESSION_ID_BYTES
    || sidBytes.length > MAX_SESSION_ID_BYTES
    || !hostPublic
    || hostPublic.length !== CPACE255_FIELD_SIZE_BYTES
  ) {
    return { ok: false, errorCode: "wrong-server" };
  }

  const prs = Buffer.from(normalized.normalized, "utf8");
  let generator: Buffer;
  try {
    generator = calculateCpace255Generator({
      prs,
      ci: PAIRING_CPACE_CI,
      sid: sidBytes,
    });
  } finally {
    prs.fill(0);
  }
  const clientScalar = sampleCpace255Scalar();
  let clientPublic: Buffer | null = null;
  let sharedPoint: Buffer | null = null;
  let isk: Buffer | undefined;
  let macKey: Buffer | undefined;
  let aesKey: Buffer | undefined;
  try {
    try {
      clientPublic = cpace255ScalarMultVfy(clientScalar, generator);
      if (!clientPublic) {
        return { ok: false, errorCode: "wrong-server" };
      }
      sharedPoint = cpace255ScalarMultVfy(clientScalar, hostPublic);
      if (!sharedPoint) {
        // Host sent a low-order point; abort immediately per draft-irtf-cfrg-cpace-21.
        return { ok: false, errorCode: "wrong-server" };
      }
      isk = deriveCpace255Isk({
        sid: sidBytes,
        k: sharedPoint,
        ya: hostPublic,
        ada: PAIRING_CPACE_AD_HOST,
        yb: clientPublic,
        adb: PAIRING_CPACE_AD_CLIENT,
      });
      ({ macKey, aesKey } = await derivePairingKeys({
        isk,
        sid: sidBytes,
      }));
    } catch {
      return { ok: false, errorCode: "wrong-server" };
    } finally {
      clientScalar.fill(0);
      sharedPoint?.fill(0);
      isk?.fill(0);
    }

    const transcript = buildPairingTranscript({
      version: FEDERATION_PAIRING_PROTOCOL_VERSION,
      hostPublic,
      clientPublic,
      sessionId: startJson.sessionId,
    });
    const claimMac = computePairingMac(macKey, "claim", transcript);

    // Step 2: POST <base>/claim
    const claimRes = await postJson(`${base}/claim`, {
      v: FEDERATION_PAIRING_PROTOCOL_VERSION,
      sessionId: startJson.sessionId,
      clientPublic: clientPublic.toString("base64url"),
      mac: claimMac.toString("base64url"),
    });
    if (!claimRes.ok) {
      return { ok: false, errorCode: "unreachable", reason: claimRes.error };
    }
    let claimJson: Record<string, unknown> | undefined;
    try {
      const parsed: unknown = JSON.parse(claimRes.text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        claimJson = parsed as Record<string, unknown>;
      }
    } catch {
      claimJson = undefined;
    }

    if (claimRes.response.status === 403 && claimJson?.error === "wrong-code") {
      return {
        ok: false,
        errorCode: "wrong-code",
        attemptsLeft:
          typeof claimJson.attemptsLeft === "number"
            ? claimJson.attemptsLeft
            : undefined,
      };
    }
    if (
      isCloudflareAccessAuthChallenge({
        status: claimRes.response.status,
        isHttps: httpsTarget,
        getHeader: (name) => claimRes.response.headers.get(name),
        bodyText: claimRes.text,
      })
    ) {
      return { ok: false, errorCode: "auth-required" };
    }
    if (claimRes.response.status === 429) {
      return { ok: false, errorCode: "rate-limited" };
    }
    if (claimRes.response.status === 400 && claimJson?.error === "unsupported-version") {
      return { ok: false, errorCode: "version" };
    }
    if (claimRes.response.status === 410) {
      if (claimJson?.error === "locked") return { ok: false, errorCode: "locked" };
      if (claimJson?.error === "expired") return { ok: false, errorCode: "expired" };
      return { ok: false, errorCode: "not-open" };
    }
    if (
      claimRes.response.status !== 200
      || !claimJson
      || typeof claimJson.hostMac !== "string"
      || typeof claimJson.nonce !== "string"
      || typeof claimJson.ciphertext !== "string"
    ) {
      return { ok: false, errorCode: "wrong-server" };
    }

    const receivedHostMac = decodeBase64UrlStrict(claimJson.hostMac);
    const expectedHostMac = computePairingMac(macKey, "host", transcript);
    if (
      !receivedHostMac
      || receivedHostMac.length !== expectedHostMac.length
      || !timingSafeEqual(receivedHostMac, expectedHostMac)
    ) {
      return { ok: false, errorCode: "wrong-server" };
    }

    const nonce = decodeBase64UrlStrict(claimJson.nonce);
    const ciphertext = decodeBase64UrlStrict(claimJson.ciphertext);
    if (!nonce || !ciphertext) {
      return { ok: false, errorCode: "wrong-server" };
    }

    try {
      const plaintext = decryptPairingPayload({
        aesKey,
        transcript,
        nonce,
        ciphertext,
      });
      const parsedInvite = JSON.parse(plaintext) as FederationInvitePayload;
      const encodedInvite = encodeFederationInvite(parsedInvite);
      // Re-decode through the canonical invite validator so every required
      // field, key, URL, and version is verified before enrollment.
      const validated = decodeFederationInvite(encodedInvite);
      return {
        ok: true,
        invite: validated,
        encodedInvite,
      };
    } catch {
      return { ok: false, errorCode: "wrong-server" };
    }
  } finally {
    macKey?.fill(0);
    aesKey?.fill(0);
  }
}
