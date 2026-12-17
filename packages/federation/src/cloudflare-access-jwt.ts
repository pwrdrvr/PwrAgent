import { createPublicKey, verify, type JsonWebKey, type KeyObject } from "node:crypto";

const CF_ACCESS_TEAM_DOMAIN_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/;
const COMPACT_JWS_PATTERN =
  /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const MAX_JWT_BYTES = 16 * 1024;
const CLOCK_SKEW_SECONDS = 60;
const JWKS_CACHE_TTL_MS = 10 * 60 * 1000;
const JWKS_REFRESH_COOLDOWN_MS = 30 * 1000;
const JWKS_FETCH_TIMEOUT_MS = 4 * 1000;
const MAX_JWKS_KEYS = 32;
const MAX_JWKS_BYTES = 256 * 1024;
const MAX_CACHED_TEAMS = 16;

const ALLOWED_JWT_ALGS: Record<string, string> = {
  RS256: "RSA-SHA256",
  ES256: "SHA256",
};

export type CloudflareAccessJwksFetch = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

type CachedJwksEntry = {
  keysByKid: Map<string, KeyObject>;
  allKeys: KeyObject[];
  fetchedAt: number;
  fetchedAtMonotonic: number;
  refreshAttempt?: { wall: number; monotonic: number };
};

type CloudflareAccessJwtHeader = {
  alg?: unknown;
  kid?: unknown;
};

type CloudflareAccessJwtClaims = {
  aud?: unknown;
  iss?: unknown;
  exp?: unknown;
  nbf?: unknown;
  iat?: unknown;
};

/**
 * Validates and normalizes a Cloudflare Access team domain
 * (`<team>.cloudflareaccess.com`), rejecting URLs, ports, paths, or
 * non-Cloudflare hosts.
 */
export function normalizeCloudflareTeamDomain(
  raw: string | undefined,
): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw
    .trim()
    .toLowerCase()
    .replace(/^https:\/\//, "")
    .replace(/\/+$/, "");
  if (!trimmed || !CF_ACCESS_TEAM_DOMAIN_PATTERN.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

function decodeJwtJsonPart<T>(segment: string): T | undefined {
  try {
    const json = Buffer.from(segment, "base64url").toString("utf8");
    const parsed: unknown = JSON.parse(json);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return undefined;
    }
    return parsed as T;
  } catch {
    return undefined;
  }
}

function audienceMatches(audClaim: unknown, expectedAud: string): boolean {
  if (typeof audClaim === "string") {
    return audClaim === expectedAud;
  }
  if (Array.isArray(audClaim)) {
    return audClaim.some((entry) => typeof entry === "string" && entry === expectedAud);
  }
  return false;
}

function parseJwksKeys(body: unknown): {
  keysByKid: Map<string, KeyObject>;
  allKeys: KeyObject[];
} {
  const keysByKid = new Map<string, KeyObject>();
  const allKeys: KeyObject[] = [];
  if (!body || typeof body !== "object") {
    return { keysByKid, allKeys };
  }
  const rawKeys = (body as { keys?: unknown }).keys;
  if (!Array.isArray(rawKeys)) {
    return { keysByKid, allKeys };
  }
  for (const raw of rawKeys.slice(0, MAX_JWKS_KEYS)) {
    if (!raw || typeof raw !== "object") continue;
    const jwk = raw as JsonWebKey & { kid?: unknown };
    if (jwk.kty !== "RSA" && jwk.kty !== "EC") continue;
    try {
      const keyObj = createPublicKey({ key: jwk, format: "jwk" });
      allKeys.push(keyObj);
      if (typeof jwk.kid === "string" && jwk.kid.trim()) {
        keysByKid.set(jwk.kid.trim(), keyObj);
      }
    } catch {
      // Skip malformed JWKs rather than aborting valid keys in the set.
    }
  }
  return { keysByKid, allKeys };
}

function verifySignatureWithKey(params: {
  alg: string;
  signingInput: Buffer;
  signature: Buffer;
  key: KeyObject;
}): boolean {
  const algorithm = ALLOWED_JWT_ALGS[params.alg];
  if (!algorithm) return false;
  try {
    if (params.alg === "ES256") {
      if (params.key.asymmetricKeyType !== "ec" || params.signature.length !== 64) {
        return false;
      }
      return verify(
        algorithm,
        params.signingInput,
        { key: params.key, dsaEncoding: "ieee-p1363" },
        params.signature,
      );
    }
    if (params.key.asymmetricKeyType !== "rsa") {
      return false;
    }
    return verify(algorithm, params.signingInput, params.key, params.signature);
  } catch {
    return false;
  }
}

async function readBoundedJson(response: Response, maxBytes: number): Promise<unknown> {
  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return undefined;
    }
  }
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      return undefined;
    }
    return JSON.parse(text) as unknown;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const text = Buffer.concat(chunks, total).toString("utf8");
  return JSON.parse(text) as unknown;
}

/**
 * Cryptographic verifier for Cloudflare Access `cf-access-jwt-assertion` JWTs.
 *
 * Verifies RS256/ES256 signatures against the gateway's pinned team JWKS
 * (`https://<teamDomain>/cdn-cgi/access/certs`), checks `iss`, `aud`, `exp`,
 * `nbf`, and `iat`, and caches JWKS in memory with bounded single-flight
 * refreshes (zero disk/SQLite writes).
 */
export class CloudflareAccessJwtVerifier {
  private readonly cache = new Map<string, CachedJwksEntry>();
  private readonly inFlight = new Map<string, Promise<CachedJwksEntry | undefined>>();
  private readonly fetchImpl: CloudflareAccessJwksFetch;
  private readonly now: () => number;
  private readonly monotonicNow: () => number;

  constructor(options?: {
    fetchImpl?: CloudflareAccessJwksFetch;
    now?: () => number;
    monotonicNow?: () => number;
  }) {
    this.fetchImpl = options?.fetchImpl ?? globalThis.fetch;
    this.monotonicNow = options?.monotonicNow ?? (() => performance.now());
    this.now = options?.now ?? (() => Date.now());
  }

  private async loadJwks(
    teamDomain: string,
    forceRefresh: boolean,
  ): Promise<CachedJwksEntry | undefined> {
    const now = this.now();
    const existing = this.cache.get(teamDomain);
    const monotonicNow = this.monotonicNow();
    // Monotonic time can pause during sleep and wall time can step back.
    // Either clock can end the cooldown or expire the cache.
    const wallAge = existing ? now - existing.fetchedAt : -1;
    const monotonicAge = existing ? monotonicNow - existing.fetchedAtMonotonic : -1;
    const elapsed = Math.max(wallAge, monotonicAge);
    const existingUnexpired = wallAge >= 0 && monotonicAge >= 0 && elapsed < JWKS_CACHE_TTL_MS;
    const fallbackIfUnexpired = existingUnexpired ? existing : undefined;
    if (fallbackIfUnexpired && !forceRefresh) {
      return fallbackIfUnexpired;
    }
    const active = this.inFlight.get(teamDomain);
    if (active) {
      return await active;
    }
    if (fallbackIfUnexpired) {
      const attempt = fallbackIfUnexpired.refreshAttempt;
      const sinceAttempt = attempt
        ? Math.max(now - attempt.wall, monotonicNow - attempt.monotonic)
        : elapsed;
      if (sinceAttempt < JWKS_REFRESH_COOLDOWN_MS) {
        return fallbackIfUnexpired;
      }
      // Rate-limit unsuccessful key misses too, without renewing the keys' TTL.
      fallbackIfUnexpired.refreshAttempt = { wall: now, monotonic: monotonicNow };
    }
    const url = `https://${teamDomain}/cdn-cgi/access/certs`;
    const fetchPromise = (async (): Promise<CachedJwksEntry | undefined> => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error("timeout")), JWKS_FETCH_TIMEOUT_MS);
      try {
        const response = await this.fetchImpl(url, {
          method: "GET",
          headers: { Accept: "application/json" },
          redirect: "error",
          signal: controller.signal,
        });
        if (!response.ok) {
          return fallbackIfUnexpired;
        }
        const json = await readBoundedJson(response, MAX_JWKS_BYTES);
        const parsed = parseJwksKeys(json);
        if (parsed.allKeys.length === 0) {
          return fallbackIfUnexpired;
        }
        // Stamp fetchedAt at request start so a slow pre-rotation fetch cannot
        // suppress a post-rotation forceRefresh under the cooldown window.
        const entry: CachedJwksEntry = {
          ...parsed,
          fetchedAt: now,
          fetchedAtMonotonic: monotonicNow,
        };
        if (!this.cache.has(teamDomain) && this.cache.size >= MAX_CACHED_TEAMS) {
          const oldest = this.cache.keys().next().value;
          if (oldest !== undefined) {
            this.cache.delete(oldest);
          }
        }
        this.cache.set(teamDomain, entry);
        return entry;
      } catch {
        return fallbackIfUnexpired;
      } finally {
        clearTimeout(timer);
      }
    })().finally(() => {
      if (this.inFlight.get(teamDomain) === fetchPromise) {
        this.inFlight.delete(teamDomain);
      }
    });
    this.inFlight.set(teamDomain, fetchPromise);
    return await fetchPromise;
  }

  async verify(params: {
    token: string;
    expectedAud: string;
    teamDomain: string;
  }): Promise<boolean> {
    const token = params.token.trim();
    const expectedAud = params.expectedAud.trim();
    const teamDomain = normalizeCloudflareTeamDomain(params.teamDomain);
    if (!token || token.length > MAX_JWT_BYTES || !expectedAud || !teamDomain) {
      return false;
    }
    if (!COMPACT_JWS_PATTERN.test(token)) {
      return false;
    }

    const parts = token.split(".");
    if (parts.length !== 3) return false;
    const [headerB64, payloadB64, signatureB64] = parts as [string, string, string];
    const header = decodeJwtJsonPart<CloudflareAccessJwtHeader>(headerB64);
    const claims = decodeJwtJsonPart<CloudflareAccessJwtClaims>(payloadB64);
    if (!header || !claims) return false;

    const alg = typeof header.alg === "string" ? header.alg : "";
    if (!(alg in ALLOWED_JWT_ALGS)) {
      return false;
    }
    const kid = typeof header.kid === "string" ? header.kid.trim() : undefined;

    const expectedIssuer = `https://${teamDomain}`;
    if (typeof claims.iss !== "string" || claims.iss.replace(/\/+$/, "") !== expectedIssuer) {
      return false;
    }
    if (!audienceMatches(claims.aud, expectedAud)) {
      return false;
    }

    const nowSec = Math.floor(this.now() / 1000);
    if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp)) {
      return false;
    }
    if (claims.exp <= nowSec - CLOCK_SKEW_SECONDS) {
      return false;
    }
    if (
      claims.nbf !== undefined
      && (typeof claims.nbf !== "number"
        || !Number.isFinite(claims.nbf)
        || claims.nbf > nowSec + CLOCK_SKEW_SECONDS)
    ) {
      return false;
    }
    if (
      claims.iat !== undefined
      && (typeof claims.iat !== "number"
        || !Number.isFinite(claims.iat)
        || claims.iat > nowSec + CLOCK_SKEW_SECONDS)
    ) {
      return false;
    }

    const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, "ascii");
    const signature = Buffer.from(signatureB64, "base64url");
    if (signature.length === 0) {
      return false;
    }

    let jwks = await this.loadJwks(teamDomain, false);
    if (!jwks) return false;

    if (kid && !jwks.keysByKid.has(kid)) {
      jwks = await this.loadJwks(teamDomain, true);
      if (!jwks) return false;
    }

    const candidateKeys = kid
      ? (jwks.keysByKid.has(kid) ? [jwks.keysByKid.get(kid)!] : [])
      : jwks.allKeys;
    for (const key of candidateKeys) {
      if (verifySignatureWithKey({ alg, signingInput, signature, key })) {
        return true;
      }
    }
    return false;
  }
}
