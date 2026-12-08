// Short-code pairing protocol (v1) built solely on Node's audited crypto
// primitives (X25519, scrypt, HKDF-SHA256, HMAC-SHA256, AES-256-GCM).
//
// Security notes:
// - A passive observer learns nothing: X25519 ECDH mixes ephemeral secrets
//   into the key derivation before any MAC or ciphertext is sent.
// - An active attacker impersonating the host could test candidate 40-bit
//   codes offline against one captured client claim MAC. scrypt (N=65536, r=8,
//   p=1) combined with the 5-minute TTL makes searching 2^40 keys within the
//   session lifetime impractical, and the one-time enrollment token dies with
//   the session. Upgrading to a balanced PAKE (CPace over X25519) removes the
//   offline test entirely and is tracked as a separate follow-up.
// - After decryption, the joining client feeds the decrypted invite straight
//   into the existing Noise_IK_25519_AESGCM_SHA256 pinned-key enrollment. A
//   substituted invite cannot impersonate a different gateway because the
//   client only accepts an invite decrypted and authenticated under keys bound
//   to the pairing code and handshake transcript.

import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  diffieHellman,
  generateKeyPairSync,
  hkdf,
  randomBytes,
  randomInt,
  scrypt,
  timingSafeEqual,
  type KeyObject,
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
  decodeFederationInvite,
  encodeFederationInvite,
  type FederationInvitePayload,
} from "./federation-enrollment";
import { importNoisePublicKey, rawPublicKey } from "./federation-noise";

export const PAIRING_CLOSED_HEADER = "X-PwrAgent-Pairing";
export const PAIRING_CLOSED_HEADER_VALUE = "closed";
export const PAIRING_MAX_BODY_BYTES = 2 * 1024;
export const PAIRING_HANDSHAKE_TTL_MS = 30_000;
export const PAIRING_MAX_PENDING_HANDSHAKES = 4;
export const PAIRING_MAX_STARTS_PER_IP_PER_MINUTE = 10;
export const PAIRING_RATE_WINDOW_MS = 60_000;
export const PAIRING_HKDF_INFO = "pwragent-pair v1";

export type PairingKdfParams = {
  N: number;
  r: number;
  p: number;
};

export const DEFAULT_PAIRING_KDF: PairingKdfParams = {
  N: 65_536,
  r: 8,
  p: 1,
};

const MIN_CLIENT_KDF_N = 1_024;
const MAX_CLIENT_KDF_N = 131_072;
const MAX_CLIENT_KDF_R = 16;
const MAX_CLIENT_KDF_P = 4;
const SCRYPT_MAXMEM_BYTES = 96 * 1024 * 1024;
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

function lengthPrefix(chunk: Buffer | string): Buffer {
  const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
  const header = Buffer.alloc(4);
  header.writeUInt32BE(bytes.length, 0);
  return Buffer.concat([header, bytes]);
}

export type PairingTranscriptInput = {
  version: number;
  clientEphemeral: Buffer;
  hostEphemeral: Buffer;
  salt: Buffer;
  sessionId: string;
};

/**
 * Unambiguous length-prefixed transcript binding protocol version, ephemeral
 * X25519 public keys, scrypt salt, and handshake sessionId.
 *
 * Intentionally excludes gatewayInstanceId so unauthenticated `/start`
 * responses reveal no gateway identity before the caller proves the code;
 * the gateway's identity and pinned keys travel inside the AES-256-GCM
 * ciphertext bound to this transcript as AAD.
 */
export function buildPairingTranscript(input: PairingTranscriptInput): Buffer {
  return Buffer.concat([
    lengthPrefix(String(input.version)),
    lengthPrefix(input.clientEphemeral),
    lengthPrefix(input.hostEphemeral),
    lengthPrefix(input.salt),
    lengthPrefix(input.sessionId),
  ]);
}

function runScryptAsync(
  normalizedCode: string,
  salt: Buffer,
  kdf: PairingKdfParams,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(
      normalizedCode,
      salt,
      32,
      { N: kdf.N, r: kdf.r, p: kdf.p, maxmem: SCRYPT_MAXMEM_BYTES },
      (err, derivedKey) => {
        if (err) reject(err);
        else resolve(derivedKey);
      },
    );
  });
}

function runHkdfAsync(ikm: Buffer, sessionId: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    hkdf(
      "sha256",
      ikm,
      Buffer.from(sessionId, "utf8"),
      Buffer.from(PAIRING_HKDF_INFO, "utf8"),
      64,
      (err, derivedKey) => {
        if (err) reject(err);
        else resolve(Buffer.from(derivedKey));
      },
    );
  });
}

export async function derivePairingKeys(params: {
  sharedSecret: Buffer;
  normalizedCode: string;
  salt: Buffer;
  sessionId: string;
  kdf: PairingKdfParams;
}): Promise<{ macKey: Buffer; aesKey: Buffer }> {
  const scryptKey = await runScryptAsync(
    params.normalizedCode,
    params.salt,
    params.kdf,
  );
  const ikm = Buffer.concat([params.sharedSecret, scryptKey]);
  const okm = await runHkdfAsync(ikm, params.sessionId);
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

function isValidKdfParams(value: unknown, minN: number): value is PairingKdfParams {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  const N = candidate.N;
  const r = candidate.r;
  const p = candidate.p;
  if (
    typeof N !== "number"
    || typeof r !== "number"
    || typeof p !== "number"
    || !Number.isInteger(N)
    || !Number.isInteger(r)
    || !Number.isInteger(p)
  ) {
    return false;
  }
  // N must be a power of 2 within safe memory bounds.
  if (N < minN || N > MAX_CLIENT_KDF_N || (N & (N - 1)) !== 0) return false;
  if (r < 1 || r > MAX_CLIENT_KDF_R) return false;
  if (p < 1 || p > MAX_CLIENT_KDF_P) return false;
  // OpenSSL allocates 128 * r * (N + p + 2) bytes for scrypt; bound the full
  // formula so boundary parameters cannot trigger a native maxmem rejection.
  return 128 * r * (N + p + 2) <= SCRYPT_MAXMEM_BYTES;
}

function sanitizeRemoteAddress(remoteAddress: string | undefined): string | undefined {
  if (!remoteAddress) return undefined;
  const trimmed = remoteAddress.trim();
  if (!trimmed) return undefined;
  return trimmed.startsWith("::ffff:") ? trimmed.slice(7) : trimmed;
}

type PendingHandshake = {
  sessionId: string;
  pairingSessionId: string;
  hostPrivateKey: KeyObject;
  hostEphemeralRaw: Buffer;
  clientEphemeralRaw: Buffer;
  salt: Buffer;
  kdf: PairingKdfParams;
  expiresAt: number;
};

type ActivePairingSession = {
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
  kdf?: PairingKdfParams;
  generateCode?: () => string;
  onEvent?: (event: FederationPairingEvent) => void;
};

/**
 * In-memory short-code pairing session coordinator for a Federation gateway.
 *
 * Maintains at most one active pairing session at a time, enforces bounded
 * pending handshakes and per-IP `/start` rate limits, and serializes `/claim`
 * evaluations so concurrent requests can never double-spend `attemptsLeft` or
 * release an invite more than once. Zero SQLite writes.
 */
export class FederationPairingSessions {
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly maxAttempts: number;
  private readonly kdf: PairingKdfParams;
  private readonly generateCode: () => string;
  private readonly listeners = new Set<(event: FederationPairingEvent) => void>();
  private session?: ActivePairingSession;
  private readonly pendingHandshakes = new Map<string, PendingHandshake>();
  private readonly startsByIp = new Map<string, number[]>();
  private claimChain: Promise<void> = Promise.resolve();
  private expiryTimer?: ReturnType<typeof setTimeout>;

  constructor(options: FederationPairingSessionsOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.ttlMs = options.ttlMs ?? FEDERATION_PAIRING_TTL_MS;
    this.maxAttempts = options.maxAttempts ?? FEDERATION_PAIRING_MAX_ATTEMPTS;
    this.kdf = options.kdf ?? DEFAULT_PAIRING_KDF;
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

  private toSnapshot(session: ActivePairingSession): FederationPairingSessionSnapshot {
    return {
      id: session.id,
      code: session.code,
      formattedCode: formatPairingCode(session.code),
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
      this.pendingHandshakes.clear();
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
    invite: FederationInvitePayload;
    permissionRole: FederationPeerRole;
    enrollmentId?: string;
  }): {
    session: FederationPairingSessionSnapshot;
    fullInvite: string;
    replacedEnrollmentId?: string;
  } {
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
    this.pendingHandshakes.clear();
    const createdAt = this.now();
    const expiresAt = Math.min(createdAt + this.ttlMs, params.invite.expiresAt);
    const session: ActivePairingSession = {
      id: `pair-${randomBytes(12).toString("base64url")}`,
      code: this.generateCode(),
      permissionRole: params.permissionRole,
      invite: { ...params.invite, expiresAt },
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
    this.pendingHandshakes.clear();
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
    this.pendingHandshakes.clear();
    this.clearExpiryTimer();
    this.emit({
      kind: "enrolled",
      session: this.toSnapshot(session),
      peer,
    });
    return true;
  }

  dispose(): void {
    this.clearExpiryTimer();
    this.pendingHandshakes.clear();
    this.startsByIp.clear();
    this.listeners.clear();
  }

  handleHello(): PairingHttpResponse {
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
    const recent = (this.startsByIp.get(key) ?? []).filter((ts) => ts > cutoff);
    if (recent.length >= PAIRING_MAX_STARTS_PER_IP_PER_MINUTE) {
      this.startsByIp.set(key, recent);
      return false;
    }
    recent.push(now);
    this.startsByIp.set(key, recent);
    // Keep rate-limit map bounded against distinct spoofed keys.
    if (this.startsByIp.size > 256) {
      for (const [ip, timestamps] of this.startsByIp) {
        const fresh = timestamps.filter((ts) => ts > cutoff);
        if (fresh.length === 0) this.startsByIp.delete(ip);
        else this.startsByIp.set(ip, fresh);
      }
    }
    return true;
  }

  handleStart(params: {
    body: unknown;
    remoteAddress?: string;
  }): PairingHttpResponse {
    this.expireIfNeeded();
    if (!this.recordStartRateLimit(params.remoteAddress)) {
      return {
        status: 429,
        body: { error: "rate-limited" },
      };
    }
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
    if (!params.body || typeof params.body !== "object") {
      return { status: 400, body: { error: "invalid-request" } };
    }
    const payload = params.body as Record<string, unknown>;
    if (payload.v !== FEDERATION_PAIRING_PROTOCOL_VERSION) {
      return {
        status: 400,
        body: { error: "unsupported-version", v: FEDERATION_PAIRING_PROTOCOL_VERSION },
      };
    }
    if (typeof payload.clientEphemeral !== "string") {
      return { status: 400, body: { error: "invalid-request" } };
    }
    let clientEphemeralRaw: Buffer;
    try {
      clientEphemeralRaw = Buffer.from(payload.clientEphemeral, "base64url");
      importNoisePublicKey(clientEphemeralRaw);
    } catch {
      return { status: 400, body: { error: "invalid-key" } };
    }
    if (this.pendingHandshakes.size >= PAIRING_MAX_PENDING_HANDSHAKES) {
      return { status: 429, body: { error: "too-many-handshakes" } };
    }
    const hostPair = generateKeyPairSync("x25519");
    const hostEphemeralRaw = rawPublicKey(hostPair.publicKey);
    const salt = randomBytes(16);
    const handshakeId = randomBytes(16).toString("base64url");
    this.pendingHandshakes.set(handshakeId, {
      sessionId: handshakeId,
      pairingSessionId: session.id,
      hostPrivateKey: hostPair.privateKey,
      hostEphemeralRaw,
      clientEphemeralRaw,
      salt,
      kdf: this.kdf,
      expiresAt: Math.min(this.now() + PAIRING_HANDSHAKE_TTL_MS, session.expiresAt),
    });
    return {
      status: 200,
      body: {
        v: FEDERATION_PAIRING_PROTOCOL_VERSION,
        sessionId: handshakeId,
        hostEphemeral: hostEphemeralRaw.toString("base64url"),
        salt: salt.toString("base64url"),
        kdf: { ...this.kdf },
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
    this.expireIfNeeded();
    if (!params.body || typeof params.body !== "object") {
      return { status: 400, body: { error: "invalid-request" } };
    }
    const payload = params.body as Record<string, unknown>;
    if (
      typeof payload.sessionId !== "string"
      || typeof payload.mac !== "string"
    ) {
      return { status: 400, body: { error: "invalid-request" } };
    }

    const session = this.session;
    if (!session) {
      this.pendingHandshakes.delete(payload.sessionId);
      return { status: 410, body: { error: "closed" } };
    }
    if (session.state === "expired") {
      this.pendingHandshakes.delete(payload.sessionId);
      return { status: 410, body: { error: "expired" } };
    }
    if (session.state === "locked") {
      this.pendingHandshakes.delete(payload.sessionId);
      return { status: 410, body: { error: "locked" } };
    }
    if (session.state !== "open") {
      this.pendingHandshakes.delete(payload.sessionId);
      return { status: 410, body: { error: "closed" } };
    }

    const handshake = this.pendingHandshakes.get(payload.sessionId);
    if (
      !handshake
      || handshake.pairingSessionId !== session.id
      || handshake.expiresAt <= this.now()
    ) {
      this.pendingHandshakes.delete(payload.sessionId);
      return { status: 410, body: { error: "closed" } };
    }
    // Consume the handshake single-use before running scrypt.
    this.pendingHandshakes.delete(payload.sessionId);

    const clientMac = Buffer.from(payload.mac, "base64url");
    if (clientMac.length !== 32) {
      return { status: 400, body: { error: "invalid-request" } };
    }

    let sharedSecret: Buffer;
    try {
      sharedSecret = diffieHellman({
        privateKey: handshake.hostPrivateKey,
        publicKey: importNoisePublicKey(handshake.clientEphemeralRaw),
      });
    } catch {
      return { status: 400, body: { error: "invalid-key" } };
    }

    const { macKey, aesKey } = await derivePairingKeys({
      sharedSecret,
      normalizedCode: session.code,
      salt: handshake.salt,
      sessionId: handshake.sessionId,
      kdf: handshake.kdf,
    });

    // Re-check session liveness after awaiting scrypt (a cancel, restart, or
    // expiry could have landed while KDF ran).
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
      clientEphemeral: handshake.clientEphemeralRaw,
      hostEphemeral: handshake.hostEphemeralRaw,
      salt: handshake.salt,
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
        this.pendingHandshakes.clear();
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
    this.pendingHandshakes.clear();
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
  if (!parsed || typeof parsed !== "object") {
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
  /** Minimum scrypt N accepted from host (tests may pass a smaller bound). */
  minKdfN?: number;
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
  const clientPair = generateKeyPairSync("x25519");
  const clientEphemeralRaw = rawPublicKey(clientPair.publicKey);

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
    clientEphemeral: clientEphemeralRaw.toString("base64url"),
  });
  if (!startRes.ok) {
    return { ok: false, errorCode: "unreachable", reason: startRes.error };
  }
  let startJson: Record<string, unknown> | undefined;
  try {
    const parsed: unknown = JSON.parse(startRes.text);
    if (parsed && typeof parsed === "object") {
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
  if (startJson.v !== FEDERATION_PAIRING_PROTOCOL_VERSION) {
    return { ok: false, errorCode: "version" };
  }
  if (
    typeof startJson.sessionId !== "string"
    || typeof startJson.hostEphemeral !== "string"
    || typeof startJson.salt !== "string"
    || !isValidKdfParams(startJson.kdf, params.minKdfN ?? MIN_CLIENT_KDF_N)
  ) {
    return { ok: false, errorCode: "wrong-server" };
  }

  let hostEphemeralRaw: Buffer;
  let sharedSecret: Buffer;
  const salt = Buffer.from(startJson.salt, "base64url");
  if (salt.length < 16) {
    return { ok: false, errorCode: "wrong-server" };
  }
  try {
    hostEphemeralRaw = Buffer.from(startJson.hostEphemeral, "base64url");
    sharedSecret = diffieHellman({
      privateKey: clientPair.privateKey,
      publicKey: importNoisePublicKey(hostEphemeralRaw),
    });
  } catch {
    return { ok: false, errorCode: "wrong-server" };
  }

  let macKey: Buffer;
  let aesKey: Buffer;
  try {
    ({ macKey, aesKey } = await derivePairingKeys({
      sharedSecret,
      normalizedCode: normalized.normalized,
      salt,
      sessionId: startJson.sessionId,
      kdf: startJson.kdf,
    }));
  } catch {
    return { ok: false, errorCode: "wrong-server" };
  }

  const transcript = buildPairingTranscript({
    version: FEDERATION_PAIRING_PROTOCOL_VERSION,
    clientEphemeral: clientEphemeralRaw,
    hostEphemeral: hostEphemeralRaw,
    salt,
    sessionId: startJson.sessionId,
  });
  const claimMac = computePairingMac(macKey, "claim", transcript);

  // Step 2: POST <base>/claim
  const claimRes = await postJson(`${base}/claim`, {
    v: FEDERATION_PAIRING_PROTOCOL_VERSION,
    sessionId: startJson.sessionId,
    mac: claimMac.toString("base64url"),
  });
  if (!claimRes.ok) {
    return { ok: false, errorCode: "unreachable", reason: claimRes.error };
  }
  let claimJson: Record<string, unknown> | undefined;
  try {
    const parsed: unknown = JSON.parse(claimRes.text);
    if (parsed && typeof parsed === "object") {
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

  const receivedHostMac = Buffer.from(claimJson.hostMac, "base64url");
  const expectedHostMac = computePairingMac(macKey, "host", transcript);
  if (
    receivedHostMac.length !== expectedHostMac.length
    || !timingSafeEqual(receivedHostMac, expectedHostMac)
  ) {
    return { ok: false, errorCode: "wrong-server" };
  }

  try {
    const plaintext = decryptPairingPayload({
      aesKey,
      transcript,
      nonce: Buffer.from(claimJson.nonce, "base64url"),
      ciphertext: Buffer.from(claimJson.ciphertext, "base64url"),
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
}
