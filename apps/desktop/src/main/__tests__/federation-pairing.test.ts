import {
  createSign,
  generateKeyPairSync,
  randomBytes,
} from "node:crypto";
import http from "node:http";
import net from "node:net";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { ConnectComputerJoin } from "../federation/connect-computer";
import { CloudflareAccessJwtVerifier } from "@pwragent/federation/cloudflare-access-jwt";
import {
  buildCpaceGeneratorString,
  calculateCpace255Generator,
  cpace255ScalarMultVfy,
  deriveCpace255Isk,
  elligator2Curve25519,
  lvCat,
  prependLen,
  sampleCpace255Scalar,
} from "@pwragent/federation/cpace-x25519";
import {
  FEDERATION_INVITE_VERSION,
  type FederationInstanceId,
} from "@pwragent/shared/contracts/federation";
import {
  connectComputerEndpoint,
  FEDERATION_PAIRING_CODE_ALPHABET,
  FEDERATION_PAIRING_PROTOCOL_VERSION,
} from "@pwragent/shared/federation-pairing";
import {
  createFederationEnrollmentInvite,
  decodeFederationInvite,
  encodeFederationInvite,
  type FederationInvitePayload,
} from "@pwragent/federation/federation-enrollment";
import { generateFederationIdentityKeyPair } from "@pwragent/federation/federation-identity";
import { generateNoiseStaticKeyPair } from "@pwragent/federation/federation-noise";
import {
  buildPairingTranscript,
  classifyPairingHelloResponse,
  computePairingMac,
  decryptPairingPayload,
  derivePairingKeys,
  encryptPairingPayload,
  FederationPairingSessions,
  generatePairingCode,
  PAIRING_CLOSED_HEADER,
  PAIRING_CLOSED_HEADER_VALUE,
  PAIRING_CPACE_AD_CLIENT,
  PAIRING_CPACE_AD_HOST,
  PAIRING_CPACE_CI,
  probePairingHello,
  runFederationPairingHandshake,
  type PairingFetch,
} from "@pwragent/federation/federation-pairing";
import type { FederationEnrollmentEntry, FederationStore } from "@pwragent/federation/federation-store";
import {
  connectFederationClient,
  FederationGatewayWebSocketServer,
  matchPairingHttpRoute,
} from "@pwragent/federation/federation-transport";

const LOW_ORDER_CURVE25519_POINTS = [
  "0000000000000000000000000000000000000000000000000000000000000000",
  "0100000000000000000000000000000000000000000000000000000000000000",
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800",
  "5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157",
  "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
] as const;

const P_25519 = (1n << 255n) - 19n;
const A_25519 = 486662n;

function modPowBigInt(base: bigint, exp: bigint, mod: bigint): bigint {
  let result = 1n;
  let b = ((base % mod) + mod) % mod;
  let e = exp;
  while (e > 0n) {
    if ((e & 1n) === 1n) {
      result = (result * b) % mod;
    }
    b = (b * b) % mod;
    e >>= 1n;
  }
  return result;
}

function elligator2BigIntOracle(uBytes: Buffer): Buffer {
  const copy = Buffer.from(uBytes);
  copy[31] = copy[31]! & 0x7f;
  let r = 0n;
  for (let i = 31; i >= 0; i -= 1) {
    r = (r << 8n) | BigInt(copy[i]!);
  }
  r %= P_25519;
  const denom = (1n + 2n * ((r * r) % P_25519)) % P_25519;
  const invDenom = modPowBigInt(denom, P_25519 - 2n, P_25519);
  const v = (P_25519 - ((A_25519 * invDenom) % P_25519)) % P_25519;
  const v2 = (v * v) % P_25519;
  const rhs = (((v2 * v) % P_25519) + ((A_25519 * v2) % P_25519) + v) % P_25519;
  const eps = modPowBigInt(rhs, (P_25519 - 1n) >> 1n, P_25519);
  const inv2 = (P_25519 + 1n) >> 1n;
  const oneMinusEps = (1n - eps + P_25519) % P_25519;
  const x =
    (((eps * v) % P_25519)
      - (((oneMinusEps * A_25519) % P_25519) * inv2) % P_25519
      + P_25519)
    % P_25519;
  const out = Buffer.alloc(32);
  let rem = x;
  for (let i = 0; i < 32; i += 1) {
    out[i] = Number(rem & 0xffn);
    rem >>= 8n;
  }
  return out;
}

function createMemoryFederationStore(): FederationStore {
  const peers = new Map<string, Parameters<FederationStore["upsertPeer"]>[0]["peer"]>();
  const enrollments: Array<FederationEnrollmentEntry & { rawToken: string }> = [];
  let seq = 0;
  return {
    upsertPeer({ peer }) {
      peers.set(peer.id, peer);
    },
    getPeer(peerId) {
      return peers.get(peerId);
    },
    createEnrollment(params) {
      seq += 1;
      const entry: FederationEnrollmentEntry = {
        id: `enroll-${seq}`,
        generatedAt: params.generatedAt,
        expiresAt: params.expiresAt,
        status: "pending",
        ...(params.label ? { label: params.label } : {}),
        ...(params.permissionRole ? { permissionRole: params.permissionRole } : {}),
        ...(params.role ? { role: params.role } : {}),
        ...(params.endpoint ? { endpoint: params.endpoint } : {}),
        ...(params.gatewayInstanceId ? { gatewayInstanceId: params.gatewayInstanceId } : {}),
      };
      enrollments.push({ ...entry, rawToken: params.token });
      return entry;
    },
    findMatchingPendingEnrollment({ token, now }) {
      const hit = enrollments.find(
        (item) =>
          item.status === "pending" && item.rawToken === token && item.expiresAt > now,
      );
      if (!hit) return undefined;
      const { rawToken: _raw, ...rest } = hit;
      return rest;
    },
    markEnrollmentUsed({ enrollmentId, peerId, usedAt }) {
      const hit = enrollments.find((item) => item.id === enrollmentId);
      if (!hit) return undefined;
      hit.status = "used";
      hit.peerId = peerId;
      hit.usedAt = usedAt;
      const { rawToken: _raw, ...rest } = hit;
      return rest;
    },
    appendAudit(params) {
      seq += 1;
      return {
        eventId: seq,
        kind: params.kind,
        createdAt: params.createdAt,
        ...(params.peerId ? { peerId: params.peerId } : {}),
        ...(params.sessionId ? { sessionId: params.sessionId } : {}),
        ...(params.detail ? { detail: params.detail } : {}),
      };
    },
  };
}

function makeSampleInvite(
  overrides: Partial<FederationInvitePayload> = {},
): FederationInvitePayload {
  const gatewayId = "pwr_11111111-1111-4111-8111-111111111111" as FederationInstanceId;
  const identity = generateFederationIdentityKeyPair();
  const noise = generateNoiseStaticKeyPair();
  return {
    version: FEDERATION_INVITE_VERSION,
    token: overrides.token ?? randomBytes(24).toString("base64url"),
    gatewayInstanceId: overrides.gatewayInstanceId ?? gatewayId,
    gatewayPublicKeyPem: overrides.gatewayPublicKeyPem ?? identity.publicKeyPem,
    gatewayNoisePublicKey:
      overrides.gatewayNoisePublicKey ?? noise.publicKeyRaw.toString("base64"),
    gatewayUrl: overrides.gatewayUrl ?? "ws://127.0.0.1:47830",
    gatewayEndpoints: overrides.gatewayEndpoints ?? ["ws://127.0.0.1:47830"],
    expiresAt: overrides.expiresAt ?? Date.now() + 300_000,
  };
}

async function prepareClientClaim(params: {
  startBody: Record<string, unknown>;
  code: string;
}) {
  const sessionId = String(params.startBody.sessionId);
  const sidBytes = Buffer.from(sessionId, "base64url");
  const hostPublic = Buffer.from(String(params.startBody.hostPublic), "base64url");
  const generator = calculateCpace255Generator({
    prs: Buffer.from(params.code, "utf8"),
    ci: PAIRING_CPACE_CI,
    sid: sidBytes,
  });
  const clientScalar = sampleCpace255Scalar();
  const clientPublic = cpace255ScalarMultVfy(clientScalar, generator)!;
  const sharedPoint = cpace255ScalarMultVfy(clientScalar, hostPublic)!;
  const isk = deriveCpace255Isk({
    sid: sidBytes,
    k: sharedPoint,
    ya: hostPublic,
    ada: PAIRING_CPACE_AD_HOST,
    yb: clientPublic,
    adb: PAIRING_CPACE_AD_CLIENT,
  });
  const { macKey, aesKey } = await derivePairingKeys({ isk, sid: sidBytes });
  const transcript = buildPairingTranscript({
    version: FEDERATION_PAIRING_PROTOCOL_VERSION,
    hostPublic,
    clientPublic,
    sessionId,
  });
  const claimMac = computePairingMac(macKey, "claim", transcript);
  return { sessionId, clientPublic, claimMac, macKey, aesKey, transcript };
}

async function performValidClaimOnCoordinator(
  coordinator: FederationPairingSessions,
  code: string,
  remoteAddress = "100.64.0.12",
) {
  const startRes = coordinator.handleStart({
    body: { v: FEDERATION_PAIRING_PROTOCOL_VERSION },
    remoteAddress,
  });
  if (startRes.status !== 200 || !startRes.body) {
    return { startRes, claimRes: undefined };
  }
  const prepared = await prepareClientClaim({
    startBody: startRes.body,
    code,
  });
  const claimRes = await coordinator.handleClaim({
    body: {
      v: FEDERATION_PAIRING_PROTOCOL_VERSION,
      sessionId: prepared.sessionId,
      clientPublic: prepared.clientPublic.toString("base64url"),
      mac: prepared.claimMac.toString("base64url"),
    },
    remoteAddress,
  });
  return {
    startRes,
    claimRes,
    macKey: prepared.macKey,
    aesKey: prepared.aesKey,
    transcript: prepared.transcript,
  };
}

describe("federation short-code pairing crypto, state machine, DST, and two-instance E2E", () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      const close = closers.pop()!;
      await close().catch(() => undefined);
    }
  });

  it("generates uniform 8-character codes across the 32-char alphabet (chi-square bound over 10k draws)", () => {
    const counts = new Map<string, number>();
    for (const ch of FEDERATION_PAIRING_CODE_ALPHABET) {
      counts.set(ch, 0);
    }
    const draws = 10_000;
    for (let i = 0; i < draws; i += 1) {
      const code = generatePairingCode();
      expect(code).toHaveLength(8);
      for (const ch of code) {
        expect(counts.has(ch)).toBe(true);
        counts.set(ch, (counts.get(ch) ?? 0) + 1);
      }
    }
    // 80,000 total characters across 32 buckets -> expected 2500 per bucket.
    // df = 31; p < 1e-6 critical value is ~79.5.
    const expected = (draws * 8) / FEDERATION_PAIRING_CODE_ALPHABET.length;
    let chiSquare = 0;
    for (const observed of counts.values()) {
      chiSquare += (observed - expected) ** 2 / expected;
    }
    expect(chiSquare).toBeLessThan(80);
  });

  it("CPace255 RFC/draft test vectors (draft-irtf-cfrg-cpace-21 Appendix B.1.1-B.1.5 and B.1.10 low-order/non-canonical points)", () => {
    // Appendix B.1.1: generator_string and calculate_generator
    const prs = Buffer.from("Password", "utf8");
    const ci = Buffer.from("0b415f696e69746961746f720b425f726573706f6e646572", "hex");
    const sid = Buffer.from("7e4b4791d6a8ef019b936c79fb7f2c57", "hex");
    const expectedGenStr =
      "0843506163653235350850617373776f72646d"
      + "00".repeat(109)
      + "180b415f696e69746961746f720b425f726573706f6e646572107e4b4791d6a8ef019b936c79fb7f2c57";
    expect(buildCpaceGeneratorString({ prs, ci, sid }).toString("hex")).toBe(expectedGenStr);

    const g = calculateCpace255Generator({ prs, ci, sid });
    expect(g.toString("hex")).toBe(
      "d04bf6d41f6a289632a2e929fa29bebd51092512a7829fdde7d314b62f05a73f",
    );

    // Appendix B.1.2, B.1.3, B.1.4: Ya, Yb, and shared point K
    const ya = Buffer.from(
      "21b4f4bd9e64ed355c3eb676a28ebedaf6d8f17bdc365995b319097153044080",
      "hex",
    );
    const yb = Buffer.from(
      "848b0779ff415f0af4ea14df9dd1d3c29ac41d836c7808896c4eba19c51ac40a",
      "hex",
    );
    const Ya = cpace255ScalarMultVfy(ya, g);
    const Yb = cpace255ScalarMultVfy(yb, g);
    expect(Ya?.toString("hex")).toBe(
      "1d13c89278cdadd826f6d8d7f887701430f8380ddc17611cdd6dc989ce0c9f32",
    );
    expect(Yb?.toString("hex")).toBe(
      "248cccf6d5cdc3646f0ad593f9e6cef4e69d4945f8372e623512ecea32185623",
    );

    const kFromA = cpace255ScalarMultVfy(ya, Yb!);
    const kFromB = cpace255ScalarMultVfy(yb, Ya!);
    const expectedK =
      "5b067effbdc0b2a0e1d907b21ebb25cfedb96a852179a847c37e43ee71322c6b";
    expect(kFromA?.toString("hex")).toBe(expectedK);
    expect(kFromB?.toString("hex")).toBe(expectedK);

    // Appendix B.1.5: ISK calculation (initiator/responder)
    const isk = deriveCpace255Isk({
      sid,
      k: kFromA!,
      ya: Ya!,
      ada: Buffer.from("ADa", "ascii"),
      yb: Yb!,
      adb: Buffer.from("ADb", "ascii"),
    });
    expect(isk.toString("hex")).toBe(
      "6e19b875f7a561d6b3ca3dbb9ef42ac55de3e717881018204b8922b4d5e53bb2aa82c300bea7b65d2b671da71922ddf6472301b79bc270adfa8bf413285f2263",
    );

    // Appendix B.1.10: low-order points must abort (null), and non-canonical
    // bit-255 u-coordinates must match q6, q8, q9, qa, qb exactly.
    const s = Buffer.from(
      "af46e36bf0527c9d3b16154b82465edd62144c0ac1fc5a18506a2244ba449aff",
      "hex",
    );
    for (const lowOrderHex of LOW_ORDER_CURVE25519_POINTS) {
      expect(cpace255ScalarMultVfy(s, Buffer.from(lowOrderHex, "hex"))).toBeNull();
    }
    const nonCanonicalVectors: ReadonlyArray<[string, string]> = [
      [
        "daffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
        "d8e2c776bbacd510d09fd9278b7edcd25fc5ae9adfba3b6e040e8d3b71b21806",
      ],
      [
        "dbffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
        "c85c655ebe8be44ba9c0ffde69f2fe10194458d137f09bbff725ce58803cdb38",
      ],
      [
        "d9ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
        "db64dafa9b8fdd136914e61461935fe92aa372cb056314e1231bc4ec12417456",
      ],
      [
        "cdeb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b880",
        "e062dcd5376d58297be2618c7498f55baa07d7e03184e8aada20bca28888bf7a",
      ],
      [
        "4c9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f11d7",
        "993c6ad11c4c29da9a56f7691fd0ff8d732e49de6250b6c2e80003ff4629a175",
      ],
    ];
    for (const [uHex, expectedQ] of nonCanonicalVectors) {
      expect(cpace255ScalarMultVfy(s, Buffer.from(uHex, "hex"))?.toString("hex")).toBe(
        expectedQ,
      );
    }
  });

  it("constant-time Elligator 2 matches exact GF(2^255 - 19) BigInt oracle across boundary and random 32-byte inputs", () => {
    const boundaryInputs = [
      Buffer.alloc(32, 0x00),
      Buffer.from("01" + "00".repeat(31), "hex"),
      Buffer.from("ec" + "ff".repeat(30) + "7f", "hex"), // p - 1
      Buffer.from("ed" + "ff".repeat(30) + "7f", "hex"), // p
      Buffer.from("ff".repeat(31) + "7f", "hex"), // 2^255 - 1
      Buffer.alloc(32, 0xff), // bit 255 set
    ];
    for (const input of boundaryInputs) {
      expect(elligator2Curve25519(input).equals(elligator2BigIntOracle(input))).toBe(true);
    }

    fc.assert(
      fc.property(fc.uint8Array({ minLength: 32, maxLength: 32 }), (bytes) => {
        const buf = Buffer.from(bytes);
        expect(elligator2Curve25519(buf).equals(elligator2BigIntOracle(buf))).toBe(true);
      }),
      { numRuns: 100 },
    );
  });

  it("crypto oracle: fixed CPace v2 vector derives deterministic MAC/ciphertext and rejects any tamper", async () => {
    const sid = Buffer.alloc(16, 0x33);
    const sessionId = sid.toString("base64url");
    const hostPublic = Buffer.alloc(32, 0x22);
    const clientPublic = Buffer.alloc(32, 0x11);
    const nonce = Buffer.alloc(12, 0x44);
    const sharedPoint = Buffer.from(
      "0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20",
      "hex",
    );
    const isk = deriveCpace255Isk({
      sid,
      k: sharedPoint,
      ya: hostPublic,
      ada: PAIRING_CPACE_AD_HOST,
      yb: clientPublic,
      adb: PAIRING_CPACE_AD_CLIENT,
    });

    const transcript = buildPairingTranscript({
      version: FEDERATION_PAIRING_PROTOCOL_VERSION,
      hostPublic,
      clientPublic,
      sessionId,
    });
    const keysA = await derivePairingKeys({ isk, sid });
    const keysB = await derivePairingKeys({ isk, sid });
    expect(keysA.macKey.equals(keysB.macKey)).toBe(true);
    expect(keysA.aesKey.equals(keysB.aesKey)).toBe(true);

    const claimMac = computePairingMac(keysA.macKey, "claim", transcript);
    const hostMac = computePairingMac(keysA.macKey, "host", transcript);
    expect(claimMac.equals(hostMac)).toBe(false);

    const payloadJson = JSON.stringify({ version: 1, token: "tok-fixed" });
    const encrypted = encryptPairingPayload({
      aesKey: keysA.aesKey,
      transcript,
      payloadJson,
      nonce,
    });
    expect(
      decryptPairingPayload({
        aesKey: keysA.aesKey,
        transcript,
        nonce: encrypted.nonce,
        ciphertext: encrypted.ciphertext,
      }),
    ).toBe(payloadJson);

    // Tampered transcript (AAD) fails closed.
    const badTranscript = Buffer.from(transcript);
    badTranscript[badTranscript.length - 1]! ^= 0xff;
    expect(() =>
      decryptPairingPayload({
        aesKey: keysA.aesKey,
        transcript: badTranscript,
        nonce: encrypted.nonce,
        ciphertext: encrypted.ciphertext,
      }),
    ).toThrow();

    // Tampered ciphertext fails closed.
    const badCiphertext = Buffer.from(encrypted.ciphertext);
    badCiphertext[0]! ^= 0x01;
    expect(() =>
      decryptPairingPayload({
        aesKey: keysA.aesKey,
        transcript,
        nonce: encrypted.nonce,
        ciphertext: badCiphertext,
      }),
    ).toThrow();
  });

  it("classifies pairing hello responses across open (v2), closed, v1/future version mismatch, and wrong server", () => {
    expect(
      classifyPairingHelloResponse({
        status: 200,
        headers: {},
        bodyText: JSON.stringify({ v: 2, open: true }),
      }),
    ).toEqual({ kind: "open", version: 2 });

    expect(
      classifyPairingHelloResponse({
        status: 404,
        headers: { [PAIRING_CLOSED_HEADER]: PAIRING_CLOSED_HEADER_VALUE },
        bodyText: "",
      }),
    ).toEqual({ kind: "not-open" });

    expect(
      classifyPairingHelloResponse({
        status: 200,
        headers: {},
        bodyText: JSON.stringify({ v: 1, open: true }),
      }),
    ).toEqual({ kind: "version", reportedVersion: 1 });

    expect(
      classifyPairingHelloResponse({
        status: 200,
        headers: {},
        bodyText: JSON.stringify({ v: 3, open: true }),
      }),
    ).toEqual({ kind: "version", reportedVersion: 3 });

    expect(
      classifyPairingHelloResponse({
        status: 200,
        headers: {},
        bodyText: "<html>Not PwrAgent</html>",
      }),
    ).toEqual({ kind: "wrong-server" });

    expect(
      classifyPairingHelloResponse({
        status: 404,
        headers: {},
        bodyText: "Not Found",
      }),
    ).toEqual({ kind: "wrong-server" });
  });

  it("matches exact pairing HTTP paths including Direct and Tailscale Serve mount forms", () => {
    expect(matchPairingHttpRoute("/pwragent-pair")).toBe("hello");
    expect(matchPairingHttpRoute("/pwragent-pair/start")).toBe("start");
    expect(matchPairingHttpRoute("/pwragent-pair/claim")).toBe("claim");
    expect(matchPairingHttpRoute("/pwragent-federation/pair")).toBe("hello");
    expect(matchPairingHttpRoute("/pwragent-federation/pair/start")).toBe("start");
    expect(matchPairingHttpRoute("/pwragent-federation/pair/claim")).toBe("claim");
    expect(matchPairingHttpRoute("/pair")).toBe("hello");
    expect(matchPairingHttpRoute("/pair/start")).toBe("start");
    expect(matchPairingHttpRoute("/pair/claim")).toBe("claim");
    expect(matchPairingHttpRoute("/pwragent-federation")).toBeUndefined();
    expect(matchPairingHttpRoute("/other/pair")).toBeUndefined();
  });

  it("model-based session invariants (fc.commands): single release, exact 5th-try lock, expiry, cancel, restart", async () => {
    type ModelState = {
      now: number;
      hasSession: boolean;
      state: "none" | "open" | "claimed" | "expired" | "locked" | "cancelled";
      code: string;
      expiresAt: number;
      attemptsLeft: number;
      releasesForSession: number;
      sessionSeq: number;
    };

    type RealEnv = {
      clock: { now: number };
      coordinator: FederationPairingSessions;
      sampleInvite: FederationInvitePayload;
    };

    const syncExpiry = (m: ModelState) => {
      if ((m.state === "open" || m.state === "claimed") && m.now >= m.expiresAt) {
        m.state = "expired";
      }
    };

    const assertHelloMatches = (m: ModelState, r: RealEnv) => {
      const hello = r.coordinator.handleHello();
      if (m.state === "open") {
        expect(hello.status).toBe(200);
        expect(hello.body).toEqual({ v: FEDERATION_PAIRING_PROTOCOL_VERSION, open: true });
      } else {
        expect(hello.status).toBe(404);
        expect(hello.headers?.[PAIRING_CLOSED_HEADER]).toBe(
          PAIRING_CLOSED_HEADER_VALUE,
        );
      }
    };

    class StartCmd implements fc.AsyncCommand<ModelState, RealEnv> {
      constructor(readonly role: "contained" | "full") {}
      check = () => true;
      async run(m: ModelState, r: RealEnv) {
        syncExpiry(m);
        m.sessionSeq += 1;
        const invite = {
          ...r.sampleInvite,
          token: `tok-${m.sessionSeq}`,
          expiresAt: m.now + 300_000,
        };
        const started = r.coordinator.start({
          invite,
          permissionRole: this.role,
        });
        m.hasSession = true;
        m.state = "open";
        m.code = started.session.code;
        m.expiresAt = m.now + 300_000;
        m.attemptsLeft = 5;
        m.releasesForSession = 0;
        assertHelloMatches(m, r);
      }
      toString = () => `start(${this.role})`;
    }

    class ClaimWrongCmd implements fc.AsyncCommand<ModelState, RealEnv> {
      check = () => true;
      async run(m: ModelState, r: RealEnv) {
        syncExpiry(m);
        const wrongCode = m.code === "22222222" ? "33333333" : "22222222";
        const { startRes, claimRes } = await performValidClaimOnCoordinator(
          r.coordinator,
          wrongCode,
          `100.64.1.${m.sessionSeq % 250}`,
        );
        if (m.state !== "open") {
          expect(startRes.status).toBe(410);
          expect(claimRes).toBeUndefined();
        } else {
          expect(startRes.status).toBe(200);
          m.attemptsLeft = Math.max(0, m.attemptsLeft - 1);
          if (m.attemptsLeft === 0) {
            m.state = "locked";
            expect(claimRes?.status).toBe(410);
            expect(claimRes?.body?.error).toBe("locked");
          } else {
            expect(claimRes?.status).toBe(403);
            expect(claimRes?.body?.attemptsLeft).toBe(m.attemptsLeft);
          }
        }
        expect(m.attemptsLeft).toBeGreaterThanOrEqual(0);
        assertHelloMatches(m, r);
      }
      toString = () => "claimWrong";
    }

    class ClaimRightCmd implements fc.AsyncCommand<ModelState, RealEnv> {
      check = () => true;
      async run(m: ModelState, r: RealEnv) {
        syncExpiry(m);
        const { startRes, claimRes } = await performValidClaimOnCoordinator(
          r.coordinator,
          m.code || "K7M9P4X2",
          `100.64.2.${m.sessionSeq % 250}`,
        );
        if (m.state !== "open") {
          expect(startRes.status).toBe(410);
          expect(claimRes).toBeUndefined();
        } else {
          expect(startRes.status).toBe(200);
          expect(claimRes?.status).toBe(200);
          m.releasesForSession += 1;
          expect(m.releasesForSession).toBe(1);
          m.state = "claimed";
        }
        assertHelloMatches(m, r);
      }
      toString = () => "claimRight";
    }

    class AdvanceClockCmd implements fc.AsyncCommand<ModelState, RealEnv> {
      constructor(readonly deltaMs: number) {}
      check = () => true;
      async run(m: ModelState, r: RealEnv) {
        m.now += this.deltaMs;
        r.clock.now = m.now;
        syncExpiry(m);
        assertHelloMatches(m, r);
      }
      toString = () => `advance(${this.deltaMs})`;
    }

    class CancelCmd implements fc.AsyncCommand<ModelState, RealEnv> {
      check = () => true;
      async run(m: ModelState, r: RealEnv) {
        syncExpiry(m);
        const res = r.coordinator.cancel();
        if (m.state === "open" || m.state === "claimed") {
          expect(res.cancelled).toBe(true);
          m.state = "cancelled";
        } else {
          expect(res.cancelled).toBe(false);
        }
        assertHelloMatches(m, r);
      }
      toString = () => "cancel";
    }

    class UpdateRoleCmd implements fc.AsyncCommand<ModelState, RealEnv> {
      constructor(readonly role: "contained" | "full") {}
      check = () => true;
      async run(m: ModelState, r: RealEnv) {
        syncExpiry(m);
        if (m.state === "open") {
          const updated = r.coordinator.updateRole({
            invite: { ...r.sampleInvite, token: `tok-upd-${m.now}` },
            permissionRole: this.role,
          });
          expect(updated.session.code).toBe(m.code);
          expect(updated.session.permissionRole).toBe(this.role);
        } else {
          expect(() =>
            r.coordinator.updateRole({
              invite: r.sampleInvite,
              permissionRole: this.role,
            }),
          ).toThrow();
        }
      }
      toString = () => `updateRole(${this.role})`;
    }

    const sampleInvite = makeSampleInvite();
    const commandsArb = fc.commands(
      [
        fc.constantFrom("contained" as const, "full" as const).map(
          (role) => new StartCmd(role),
        ),
        fc.constant(new ClaimWrongCmd()),
        fc.constant(new ClaimRightCmd()),
        fc.constantFrom(60_000, 180_000, 300_001).map(
          (delta) => new AdvanceClockCmd(delta),
        ),
        fc.constant(new CancelCmd()),
        fc.constantFrom("contained" as const, "full" as const).map(
          (role) => new UpdateRoleCmd(role),
        ),
      ],
      { maxCommands: 16 },
    );

    await fc.assert(
      fc.asyncProperty(commandsArb, async (cmds) => {
        const clock = { now: 1_700_000_000_000 };
        const coordinator = new FederationPairingSessions({
          now: () => clock.now,
        });
        try {
          const model: ModelState = {
            now: clock.now,
            hasSession: false,
            state: "none",
            code: "",
            expiresAt: 0,
            attemptsLeft: 5,
            releasesForSession: 0,
            sessionSeq: 0,
          };
          await fc.asyncModelRun(
            () => ({ model, real: { clock, coordinator, sampleInvite } }),
            cmds,
          );
        } finally {
          coordinator.dispose();
        }
      }),
      { numRuns: 20 },
    );
  });

  it("async seam DST (fc.scheduler): overlapping /claim requests yield at most one success and exact attempt accounting", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(fc.boolean(), { minLength: 2, maxLength: 4 }),
        async (scheduler, isRightFlags) => {
          const coordinator = new FederationPairingSessions();
          try {
            const started = coordinator.start({
              invite: makeSampleInvite(),
              permissionRole: "contained",
            });
            const code = started.session.code;
            const wrongCode = code === "22222222" ? "33333333" : "22222222";

            // Prepare valid start handshakes upfront (max 4 concurrent).
            const prepared = await Promise.all(
              isRightFlags.map(async (isRight, idx) => {
                const startRes = coordinator.handleStart({
                  body: { v: FEDERATION_PAIRING_PROTOCOL_VERSION },
                  remoteAddress: `100.64.9.${idx + 1}`,
                });
                expect(startRes.status).toBe(200);
                const claim = await prepareClientClaim({
                  startBody: startRes.body!,
                  code: isRight ? code : wrongCode,
                });
                return {
                  sessionId: claim.sessionId,
                  clientPublic: claim.clientPublic.toString("base64url"),
                  mac: claim.claimMac.toString("base64url"),
                  isRight,
                  ip: `100.64.9.${idx + 1}`,
                };
              }),
            );

            // Schedule overlapping /claim calls via fc.scheduler (no nested tasks).
            const outcomes: Array<{ status: number; isRight: boolean }> = [];
            for (const item of prepared) {
              void scheduler
                .schedule(
                  coordinator.handleClaim({
                    body: {
                      v: FEDERATION_PAIRING_PROTOCOL_VERSION,
                      sessionId: item.sessionId,
                      clientPublic: item.clientPublic,
                      mac: item.mac,
                    },
                    remoteAddress: item.ip,
                  }),
                )
                .then((res) => {
                  outcomes.push({ status: res.status, isRight: item.isRight });
                });
            }
            await scheduler.waitAll();

            const successes = outcomes.filter((o) => o.status === 200);
            const wrongRejections = outcomes.filter((o) => o.status === 403);
            expect(successes.length).toBeLessThanOrEqual(1);
            if (isRightFlags.some(Boolean)) {
              expect(successes.length).toBe(1);
              expect(successes[0]!.isRight).toBe(true);
            }
            const snap = coordinator.getSnapshot().session!;
            expect(snap.attemptsLeft).toBe(5 - wrongRejections.length);
            expect(snap.attemptsLeft).toBeGreaterThanOrEqual(0);
          } finally {
            coordinator.dispose();
          }
        },
      ),
      { numRuns: 15 },
    );
  });

  it("enforces rate limits (10 /start per IP per minute, max 4 pending handshakes) without spending attempts", () => {
    const coordinator = new FederationPairingSessions();
    try {
      coordinator.start({
        invite: makeSampleInvite(),
        permissionRole: "contained",
      });

      // First 4 fill the pending handshake cap.
      for (let i = 0; i < 4; i += 1) {
        const res = coordinator.handleStart({
          body: { v: FEDERATION_PAIRING_PROTOCOL_VERSION },
          remoteAddress: "100.64.5.1",
        });
        expect(res.status).toBe(200);
      }
      // 5th hits pending handshake limit (429), attemptsLeft untouched.
      const fifth = coordinator.handleStart({
        body: { v: FEDERATION_PAIRING_PROTOCOL_VERSION },
        remoteAddress: "100.64.5.2",
      });
      expect(fifth.status).toBe(429);
      expect(coordinator.getSnapshot().session?.attemptsLeft).toBe(5);
    } finally {
      coordinator.dispose();
    }
  });

  it("two isolated instances E2E: pairs over real HTTP + Noise IK WebSocket on Direct & Serve paths, and classifies broken/wrong-server/Cloudflare routes", async () => {
    const gatewayStore = createMemoryFederationStore();
    const gatewayIdentity = generateFederationIdentityKeyPair();
    const gatewayNoise = generateNoiseStaticKeyPair();
    const gatewayInstanceId =
      "pwr_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" as FederationInstanceId;
    const clientIdentity = generateFederationIdentityKeyPair();
    const clientInstanceId =
      "pwr_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" as FederationInstanceId;

    const pairingSessions = new FederationPairingSessions();
    const events: string[] = [];
    pairingSessions.subscribe((evt) => events.push(evt.kind));

    const server = new FederationGatewayWebSocketServer({
      gatewayInstanceId,
      gatewayPrivateKeyPem: gatewayIdentity.privateKeyPem,
      gatewayPublicKeyPem: gatewayIdentity.publicKeyPem,
      host: "127.0.0.1",
      port: 0,
      store: gatewayStore,
      noiseStatic: gatewayNoise,
      pairingSessions,
    });
    const startedServer = await server.start();
    closers.push(async () => {
      pairingSessions.dispose();
      await server.stop();
    });

    const httpBase = `http://127.0.0.1:${startedServer.port}`;

    // 1. Before starting a pairing session: hello returns 404 + X-PwrAgent-Pairing: closed (`not-open`).
    const closedHello = await probePairingHello({
      baseUrl: `${httpBase}/pwragent-pair`,
    });
    expect(closedHello).toEqual({ kind: "not-open" });

    // 2. Start a pairing session with a real enrollment invite minted in gatewayStore.
    const enrollmentEntry = createFederationEnrollmentInvite({
      store: gatewayStore,
      token: randomBytes(24).toString("base64url"),
      gatewayInstanceId,
      generatedAt: Date.now(),
      expiresAt: Date.now() + 300_000,
      permissionRole: "contained",
      role: "client",
      endpoint: startedServer.url,
    });
    const invitePayload: FederationInvitePayload = {
      version: FEDERATION_INVITE_VERSION,
      token: enrollmentEntry.token,
      gatewayInstanceId,
      gatewayPublicKeyPem: gatewayIdentity.publicKeyPem,
      gatewayNoisePublicKey: gatewayNoise.publicKeyRaw.toString("base64"),
      gatewayUrl: startedServer.url,
      gatewayEndpoints: [startedServer.url],
      expiresAt: enrollmentEntry.expiresAt,
    };
    const session = pairingSessions.start({
      invite: invitePayload,
      permissionRole: "contained",
      enrollmentId: enrollmentEntry.id,
    });

    // 3. Verify all 3 path aliases answer open hello, and Cloudflare headers are refused with 404.
    for (const path of ["/pwragent-pair", "/pwragent-federation/pair", "/pair"]) {
      const openHello = await probePairingHello({ baseUrl: `${httpBase}${path}` });
      expect(openHello).toEqual({ kind: "open", version: 2 });
    }
    const cfRes = await fetch(`${httpBase}/pwragent-pair`, {
      headers: { "cf-ray": "abc123", "cf-connecting-ip": "1.2.3.4" },
    });
    expect(cfRes.status).toBe(404);

    // 4. Wrong code decrements attemptsLeft to 4.
    const wrongResult = await runFederationPairingHandshake({
      baseUrl: `${httpBase}/pwragent-federation/pair`,
      code: session.session.code === "22222222" ? "3333-3333" : "2222-2222",
    });
    expect(wrongResult).toEqual({
      ok: false,
      errorCode: "wrong-code",
      attemptsLeft: 4,
    });

    // 5. Right code over `/pwragent-federation/pair` decrypts the exact pinned invite!
    const claimed = await runFederationPairingHandshake({
      baseUrl: `${httpBase}/pwragent-federation/pair`,
      code: session.session.formattedCode.toLowerCase(),
    });
    expect(claimed.ok).toBe(true);
    if (!claimed.ok) return;
    expect(claimed.encodedInvite).toBe(encodeFederationInvite(invitePayload));
    expect(claimed.invite.gatewayNoisePublicKey).toBe(
      gatewayNoise.publicKeyRaw.toString("base64"),
    );

    // 6. Real second instance connects over Noise IK WebSocket using the decrypted invite!
    const clientNoise = generateNoiseStaticKeyPair();
    const client = await connectFederationClient({
      url: claimed.invite.gatewayUrl,
      mode: "enroll",
      gatewayInstanceId: claimed.invite.gatewayInstanceId,
      gatewayPublicKeyPem: claimed.invite.gatewayPublicKeyPem,
      gatewayNoisePublicKey: Buffer.from(
        claimed.invite.gatewayNoisePublicKey,
        "base64",
      ),
      peerInstanceId: clientInstanceId,
      label: "MacBook Pro",
      privateKeyPem: clientIdentity.privateKeyPem,
      publicKeyPem: clientIdentity.publicKeyPem,
      noiseStatic: clientNoise,
      role: "client",
      capabilities: ["thread_navigation"],
      inviteToken: claimed.invite.token,
    });
    closers.push(async () => {
      client.close();
    });

    // 7. Gateway pairing session transitioned automatically to `enrolled` with exact peer metadata!
    const finalSnap = pairingSessions.getSnapshot().session;
    expect(finalSnap?.state).toBe("enrolled");
    expect(finalSnap?.enrolledPeer?.peerId).toBe(clientInstanceId);
    expect(finalSnap?.enrolledPeer?.label).toBe("MacBook Pro");
    expect(finalSnap?.enrolledPeer?.permissionRole).toBe("contained");
    expect(events).toContain("attempt-failed");
    expect(events).toContain("claimed");
    expect(events).toContain("enrolled");

    // 8. Authenticated security probe (`X-PwrAgent-Security-Probe`) succeeds against real gateway...
    const armed = server.securityProbes.arm();
    const okProbe = await fetch(`${httpBase}/`, {
      headers: { "X-PwrAgent-Security-Probe": armed.id },
    });
    expect(okProbe.status).toBe(204);
    expect(okProbe.headers.get("X-PwrAgent-Probe-Proof")).toBe(armed.proof);
    armed.close();

    // 9. ...and fails cleanly as wrong-server against an unrelated HTTP server...
    const rogueServer = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("not pwragent");
    });
    await new Promise<void>((resolve) => rogueServer.listen(0, "127.0.0.1", resolve));
    const rogueAddr = rogueServer.address() as net.AddressInfo;
    closers.push(
      () => new Promise<void>((resolve) => rogueServer.close(() => resolve())),
    );

    const rogueHello = await probePairingHello({
      baseUrl: `http://127.0.0.1:${rogueAddr.port}/pwragent-pair`,
    });
    expect(rogueHello).toEqual({ kind: "wrong-server" });

    // 10. ...and fails cleanly as unreachable against a closed ephemeral port.
    const deadServer = net.createServer();
    await new Promise<void>((resolve) => deadServer.listen(0, "127.0.0.1", resolve));
    const deadPort = (deadServer.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => deadServer.close(() => resolve()));

    const deadHello = await probePairingHello({
      baseUrl: `http://127.0.0.1:${deadPort}/pwragent-pair`,
      timeoutMs: 1_000,
    });
    expect(deadHello.kind).toBe("unreachable");
  });

  it("claimed session revokes enrollmentId on cancel or restart and expires cleanly after TTL", async () => {
    let clock = 1_700_000_000_000;
    const events: string[] = [];
    const sessions = new FederationPairingSessions({
      now: () => clock,
      onEvent: (event) => events.push(event.kind),
    });

    const claimCurrent = async (code: string) => {
      const res = await performValidClaimOnCoordinator(sessions, code, "100.64.0.2");
      expect(res.startRes.status).toBe(200);
      expect(res.claimRes?.status).toBe(200);
    };

    // 1. Cancel while claimed returns enrollmentId for revocation.
    const s1 = sessions.start({
      invite: makeSampleInvite({ expiresAt: clock + 300_000 }),
      permissionRole: "contained",
      enrollmentId: "enroll-claimed-1",
    });
    await claimCurrent(s1.session.code);
    expect(sessions.getSnapshot().session?.state).toBe("claimed");
    const cancelled = sessions.cancel();
    expect(cancelled).toEqual({
      cancelled: true,
      cancelledEnrollmentId: "enroll-claimed-1",
    });

    // 2. Restart while claimed returns replacedEnrollmentId for revocation.
    const s2 = sessions.start({
      invite: makeSampleInvite({ expiresAt: clock + 300_000 }),
      permissionRole: "contained",
      enrollmentId: "enroll-claimed-2",
    });
    await claimCurrent(s2.session.code);
    const s3 = sessions.start({
      invite: makeSampleInvite({ expiresAt: clock + 300_000 }),
      permissionRole: "full",
      enrollmentId: "enroll-claimed-3",
    });
    expect(s3.replacedEnrollmentId).toBe("enroll-claimed-2");

    // 3. Claimed session expires cleanly when TTL elapses without WebSocket enrollment.
    await claimCurrent(s3.session.code);
    expect(sessions.getSnapshot().session?.state).toBe("claimed");
    clock += 300_001;
    expect(sessions.getSnapshot().session?.state).toBe("expired");
    expect(events).toContain("expired");
    expect(
      sessions.notifyEnrollmentCompleted({
        inviteToken: "any",
        peerId: "pwr_99999999-9999-4999-8999-999999999999" as FederationInstanceId,
        label: "Late Peer",
        permissionRole: "full",
      }),
    ).toBe(false);
    sessions.dispose();
  });

  it("aborts on low-order Curve25519 points (both client and host), rejects v1 downgrade, rejects short sid, and classifies HTTP 429 as rate-limited", async () => {
    const validSid = randomBytes(16).toString("base64url");

    // 1. Client aborts before sending /claim when a malicious host returns any low-order point.
    for (const lowOrderHex of LOW_ORDER_CURVE25519_POINTS) {
      let claimAttempted = false;
      const lowOrderFetch: PairingFetch = async (url) => {
        if (url.endsWith("/claim")) {
          claimAttempted = true;
        }
        return new Response(
          JSON.stringify({
            v: FEDERATION_PAIRING_PROTOCOL_VERSION,
            sessionId: validSid,
            hostPublic: Buffer.from(lowOrderHex, "hex").toString("base64url"),
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      };
      const res = await runFederationPairingHandshake({
        baseUrl: "http://127.0.0.1:47830/pwragent-pair",
        code: "K7M9-P4X2",
        fetchImpl: lowOrderFetch,
      });
      expect(res).toEqual({ ok: false, errorCode: "wrong-server" });
      expect(claimAttempted).toBe(false);
    }

    // 2. Host rejects every low-order clientPublic in /claim with 400 invalid-key without burning attempts.
    const coordinator = new FederationPairingSessions();
    try {
      coordinator.start({
        invite: makeSampleInvite(),
        permissionRole: "contained",
      });
      for (const lowOrderHex of LOW_ORDER_CURVE25519_POINTS) {
        const startRes = coordinator.handleStart({
          body: { v: FEDERATION_PAIRING_PROTOCOL_VERSION },
          remoteAddress: `100.64.11.${LOW_ORDER_CURVE25519_POINTS.indexOf(lowOrderHex) + 1}`,
        });
        expect(startRes.status).toBe(200);
        const claimRes = await coordinator.handleClaim({
          body: {
            v: FEDERATION_PAIRING_PROTOCOL_VERSION,
            sessionId: String(startRes.body!.sessionId),
            clientPublic: Buffer.from(lowOrderHex, "hex").toString("base64url"),
            mac: randomBytes(32).toString("base64url"),
          },
          remoteAddress: "100.64.11.1",
        });
        expect(claimRes.status).toBe(400);
        expect(claimRes.body).toEqual({ error: "invalid-key" });
      }
      expect(coordinator.getSnapshot().session?.attemptsLeft).toBe(5);

      // 3. v1 client /start and /claim are rejected with 400 unsupported-version (no downgrade to v1).
      const v1Start = coordinator.handleStart({
        body: { v: 1, clientEphemeral: randomBytes(32).toString("base64url") },
        remoteAddress: "100.64.12.1",
      });
      expect(v1Start).toEqual({
        status: 400,
        body: { error: "unsupported-version", v: 2 },
      });
      const v1Claim = await coordinator.handleClaim({
        body: { v: 1, sessionId: validSid, mac: randomBytes(32).toString("base64url") },
        remoteAddress: "100.64.12.1",
      });
      expect(v1Claim).toEqual({
        status: 400,
        body: { error: "unsupported-version", v: 2 },
      });
    } finally {
      coordinator.dispose();
    }

    // 4. Client rejects a v1 host with errorCode: "version" and rejects weak (< 16 byte) sid.
    const v1HostFetch: PairingFetch = async () =>
      new Response(
        JSON.stringify({ v: 1, sessionId: validSid, hostEphemeral: randomBytes(32).toString("base64url") }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    expect(
      await runFederationPairingHandshake({
        baseUrl: "http://127.0.0.1:47830/pwragent-pair",
        code: "K7M9-P4X2",
        fetchImpl: v1HostFetch,
      }),
    ).toEqual({ ok: false, errorCode: "version" });

    const shortSidFetch: PairingFetch = async () =>
      new Response(
        JSON.stringify({
          v: FEDERATION_PAIRING_PROTOCOL_VERSION,
          sessionId: randomBytes(8).toString("base64url"),
          hostPublic: randomBytes(32).toString("base64url"),
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    expect(
      await runFederationPairingHandshake({
        baseUrl: "http://127.0.0.1:47830/pwragent-pair",
        code: "K7M9-P4X2",
        fetchImpl: shortSidFetch,
      }),
    ).toEqual({ ok: false, errorCode: "wrong-server" });

    // 5. HTTP 429 from /start maps to rate-limited, never wrong-server.
    const rateLimitedFetch = async () =>
      new Response(JSON.stringify({ error: "rate-limited" }), {
        status: 429,
        headers: { "Content-Type": "application/json" },
      });

    const rateLimitedResult = await runFederationPairingHandshake({
      baseUrl: "http://127.0.0.1:47830/pwragent-pair",
      code: "K7M9-P4X2",
      fetchImpl: rateLimitedFetch,
    });
    expect(rateLimitedResult).toEqual({ ok: false, errorCode: "rate-limited" });
  });

  it("active host impersonator committing to a wrong code cannot match client claimMac or forge hostMac", async () => {
    const realCode = "K7M9P4X2";
    const attackerGuess = "22222222";
    const sidBytes = randomBytes(16);
    const sessionId = sidBytes.toString("base64url");

    // Attacker commits to `attackerGuess` in /start before seeing client's /claim.
    const attackerGen = calculateCpace255Generator({
      prs: Buffer.from(attackerGuess, "utf8"),
      ci: PAIRING_CPACE_CI,
      sid: sidBytes,
    });
    const attackerScalar = sampleCpace255Scalar();
    const attackerHostPub = cpace255ScalarMultVfy(attackerScalar, attackerGen)!;

    let observedMacMismatch = false;
    const impersonatorFetch: PairingFetch = async (url, init) => {
      if (url.endsWith("/start")) {
        return new Response(
          JSON.stringify({
            v: FEDERATION_PAIRING_PROTOCOL_VERSION,
            sessionId,
            hostPublic: attackerHostPub.toString("base64url"),
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      const claimBody = JSON.parse(String(init?.body)) as {
        clientPublic: string;
        mac: string;
      };
      const clientPublic = Buffer.from(claimBody.clientPublic, "base64url");
      const kAttacker = cpace255ScalarMultVfy(attackerScalar, clientPublic)!;
      const iskAttacker = deriveCpace255Isk({
        sid: sidBytes,
        k: kAttacker,
        ya: attackerHostPub,
        ada: PAIRING_CPACE_AD_HOST,
        yb: clientPublic,
        adb: PAIRING_CPACE_AD_CLIENT,
      });
      const { macKey, aesKey } = await derivePairingKeys({
        isk: iskAttacker,
        sid: sidBytes,
      });
      const transcript = buildPairingTranscript({
        version: FEDERATION_PAIRING_PROTOCOL_VERSION,
        hostPublic: attackerHostPub,
        clientPublic,
        sessionId,
      });
      const expectedClaimMac = computePairingMac(macKey, "claim", transcript);
      observedMacMismatch = expectedClaimMac.toString("base64url") !== claimBody.mac;

      // Even if the impersonator tries to return a forged 200 response encrypted
      // under their wrong-guess key, the client rejects hostMac as wrong-server.
      const forgedHostMac = computePairingMac(macKey, "host", transcript);
      const forgedCipher = encryptPairingPayload({
        aesKey,
        transcript,
        payloadJson: JSON.stringify(makeSampleInvite()),
      });
      return new Response(
        JSON.stringify({
          hostMac: forgedHostMac.toString("base64url"),
          nonce: forgedCipher.nonce.toString("base64url"),
          ciphertext: forgedCipher.ciphertext.toString("base64url"),
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const result = await runFederationPairingHandshake({
      baseUrl: "http://127.0.0.1:47830/pwragent-pair",
      code: realCode,
      fetchImpl: impersonatorFetch,
    });
    expect(observedMacMismatch).toBe(true);
    expect(result).toEqual({ ok: false, errorCode: "wrong-server" });
  });

  it("returns HTTP 413 body-too-large cleanly instead of dropping the socket on oversized pairing POST", async () => {
    const gatewayStore = createMemoryFederationStore();
    const gatewayIdentity = generateFederationIdentityKeyPair();
    const gatewayNoise = generateNoiseStaticKeyPair();
    const gatewayInstanceId =
      "pwr_33333333-3333-4333-8333-333333333333" as FederationInstanceId;
    const pairingSessions = new FederationPairingSessions();
    closers.push(async () => pairingSessions.dispose());

    const server = new FederationGatewayWebSocketServer({
      store: gatewayStore,
      gatewayInstanceId,
      gatewayPrivateKeyPem: gatewayIdentity.privateKeyPem,
      gatewayPublicKeyPem: gatewayIdentity.publicKeyPem,
      noiseStatic: gatewayNoise,
      host: "127.0.0.1",
      port: 0,
      pairingSessions,
    });
    const started = await server.start();
    closers.push(() => server.stop());
    const port = started.port;

    pairingSessions.start({
      invite: makeSampleInvite({ expiresAt: Date.now() + 300_000 }),
      permissionRole: "contained",
    });

    const oversizedBody = JSON.stringify({
      v: FEDERATION_PAIRING_PROTOCOL_VERSION,
      padding: "A".repeat(4096),
    });
    const res = await fetch(`http://127.0.0.1:${port}/pwragent-pair/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: oversizedBody,
    });
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: "body-too-large" });
  });

  it("only accepts a single secure Connect hostname, with no URL credentials, port, path or fallback", () => {
    for (const scheme of ["", "https://", "wss://", "http://", "ws://"]) {
      for (const host of ["Studio.example.test", "user@studio.example.test", "localhost", "127.0.0.1", "a..test", "studio.test:443"]) {
        for (const suffix of ["", "/", "/other", "?redirect=other", "#secret", "/../", "\\evil.test"]) {
          const value = scheme + host + suffix;
          const allowed = ["", "https://", "wss://"].includes(scheme)
            && host === "Studio.example.test" && ["", "/"].includes(suffix);
          expect(connectComputerEndpoint(value), value).toBe(allowed ? "wss://studio.example.test" : undefined);
        }
      }
    }
  });

  it("does not enroll a correctly claimed code for another host or with a fallback route", async () => {
    const endpoint = "wss://studio.example.test";
    const other = "wss://elsewhere.example.test";
    for (const [gatewayUrl, gatewayEndpoints] of [[other, [other]], [endpoint, [endpoint, other]]] as const) {
      const sessions = new FederationPairingSessions();
      const { session } = sessions.start({
        invite: makeSampleInvite({ gatewayUrl, gatewayEndpoints: [...gatewayEndpoints] }), permissionRole: "contained",
      });
      let writes = 0;
      const join = new ConnectComputerJoin({
        access: () => ({
          signIn: async (address, options) => options?.stage?.({ version: 1, endpoint: address, accessToken: "synthetic" }),
          cancel: () => {},
        }),
        checkClient: async () => {},
        fetch: async (url, init) => {
          const request = { body: JSON.parse(String(init?.body)), remoteAddress: "127.0.0.1" };
          const response = url.endsWith("/start") ? sessions.handleStart(request) : await sessions.handleClaim(request);
          return new Response(JSON.stringify(response.body), { status: response.status });
        },
        enroll: async () => { writes++; },
      });
      try {
        await join.authorize(1, "attempt", endpoint);
        await expect(join.join(1, "attempt", session.code)).rejects.toThrow(/another gateway/);
        expect(sessions.getSnapshot().session?.state).toBe("claimed");
        expect(writes).toBe(0);
      } finally {
        join.cancel(1, "attempt");
        sessions.dispose();
      }
    }
  });

  it("allows authenticated Cloudflare Access short-code pairing only with cryptographically verified JWT, loopback ingress, and gateway verifier", async () => {
    const gatewayStore = createMemoryFederationStore();
    const gatewayIdentity = generateFederationIdentityKeyPair();
    const gatewayNoise = generateNoiseStaticKeyPair();
    const gatewayInstanceId =
      "pwr_44444444-4444-4444-8444-444444444444" as FederationInstanceId;
    const pairingSessions = new FederationPairingSessions();
    closers.push(async () => pairingSessions.dispose());

    // Generate a real RSA keypair to act as the Cloudflare Access team JWKS signer.
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const publicJwk = {
      ...rsa.publicKey.export({ format: "jwk" }),
      kid: "cf-key-1",
      use: "sig",
      alg: "RS256",
    };
    const teamDomain = "example-team.cloudflareaccess.com";
    const expectedAud = "aud-tag-1234567890abcdef";
    const signJwt = (
      headerObj: Record<string, unknown>,
      claimsObj: Record<string, unknown>,
    ): string => {
      const h = Buffer.from(JSON.stringify(headerObj)).toString("base64url");
      const p = Buffer.from(JSON.stringify(claimsObj)).toString("base64url");
      const signer = createSign("RSA-SHA256");
      signer.update(`${h}.${p}`);
      const sig = signer.sign(rsa.privateKey).toString("base64url");
      return `${h}.${p}.${sig}`;
    };
    const nowSec = Math.floor(Date.now() / 1000);
    const validJwt = signJwt(
      { alg: "RS256", kid: "cf-key-1", typ: "JWT" },
      {
        iss: `https://${teamDomain}`,
        aud: [expectedAud],
        sub: "operator@example.com",
        iat: nowSec - 10,
        exp: nowSec + 300,
      },
    );
    const wrongAudJwt = signJwt(
      { alg: "RS256", kid: "cf-key-1" },
      {
        iss: `https://${teamDomain}`,
        aud: ["other-aud"],
        exp: nowSec + 300,
      },
    );
    const expiredJwt = signJwt(
      { alg: "RS256", kid: "cf-key-1" },
      {
        iss: `https://${teamDomain}`,
        aud: [expectedAud],
        exp: nowSec - 120,
      },
    );
    const algNoneJwt = `${Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url")}.${Buffer.from(
      JSON.stringify({
        iss: `https://${teamDomain}`,
        aud: [expectedAud],
        exp: nowSec + 300,
      }),
    ).toString("base64url")}.forged`;

    const jwtVerifier = new CloudflareAccessJwtVerifier({
      fetchImpl: async (url) => {
        expect(url).toBe(`https://${teamDomain}/cdn-cgi/access/certs`);
        return new Response(JSON.stringify({ keys: [publicJwk] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });

    let cloudflareEnabled = true;
    let cfVerifierActive = true;
    const incoming = Promise.withResolvers<{ peerId: string; sessionId: string; via?: string }>();
    const server = new FederationGatewayWebSocketServer({
      store: gatewayStore,
      gatewayInstanceId,
      gatewayPrivateKeyPem: gatewayIdentity.privateKeyPem,
      gatewayPublicKeyPem: gatewayIdentity.publicKeyPem,
      noiseStatic: gatewayNoise,
      host: "127.0.0.1",
      port: 0,
      onConnection: connection => incoming.resolve(connection),
      cloudflareEnabled: () => cloudflareEnabled,
      verifyCloudflareAccessAssertion: async ({ token }) =>
        cfVerifierActive
        && (await jwtVerifier.verify({ token, expectedAud, teamDomain })),
      pairingSessions,
    });
    const started = await server.start();
    closers.push(() => server.stop());
    const baseUrl = `http://127.0.0.1:${started.port}/pwragent-pair`;

    const invite = makeSampleInvite({
      gatewayInstanceId,
      gatewayUrl: "wss://gateway.example.com",
      gatewayPublicKeyPem: gatewayIdentity.publicKeyPem,
      gatewayNoisePublicKey: gatewayNoise.publicKeyRaw.toString("base64"),
      expiresAt: Date.now() + 300_000,
    });
    const open = pairingSessions.start({
      invite,
      permissionRole: "contained",
    });

    // 1. Unauthenticated Cloudflare tunnel (cf-ray only, no JWT) -> 404.
    const unauthRes = await fetch(baseUrl, {
      headers: { "cf-ray": "ray-123", "cf-connecting-ip": "203.0.113.10" },
    });
    expect(unauthRes.status).toBe(404);

    // 2. Forged 3-part base64url syntax (`a.b.c`), wrong aud, expired, and alg:none -> all 404.
    for (const badToken of ["a.b.c", "not-a-jwt", wrongAudJwt, expiredJwt, algNoneJwt]) {
      const badRes = await fetch(baseUrl, {
        headers: {
          "cf-ray": "ray-123",
          "cf-access-jwt-assertion": badToken,
        },
      });
      expect(badRes.status).toBe(404);
    }

    // 3. Valid JWT when gateway verifier is inactive (e.g. non-Access setup) -> 404.
    cfVerifierActive = false;
    const optedOutRes = await fetch(baseUrl, {
      headers: {
        "cf-ray": "ray-123",
        "cf-access-jwt-assertion": validJwt,
      },
    });
    expect(optedOutRes.status).toBe(404);
    cfVerifierActive = true;

    // 4. Valid JWT when cloudflareEnabled=false -> rejected (403) before pairing.
    cloudflareEnabled = false;
    const disabledRes = await fetch(baseUrl, {
      headers: {
        "cf-ray": "ray-123",
        "cf-access-jwt-assertion": validJwt,
      },
    });
    expect(disabledRes.status).toBe(403);
    cloudflareEnabled = true;

    // 5. Cryptographically verified JWT + cf-connecting-ip over loopback -> 200 & full handshake succeeds.
    const cfFetch: PairingFetch = (url, init) =>
      fetch(url, {
        ...init,
        headers: {
          ...(init?.headers as Record<string, string> | undefined),
          "cf-ray": "ray-456",
          "cf-connecting-ip": "203.0.113.42",
          "cf-access-jwt-assertion": validJwt,
        },
      });
    const hello = await probePairingHello({ baseUrl, fetchImpl: cfFetch });
    expect(hello).toEqual({ kind: "open", version: 2 });

    const handshake = await runFederationPairingHandshake({
      baseUrl,
      code: open.session.formattedCode,
      fetchImpl: cfFetch,
    });
    expect(handshake.ok).toBe(true);
    expect(pairingSessions.getSnapshot().session?.claimedBy?.remoteAddress).toBe("203.0.113.42");

    // A clean Connect client must establish a real session with the same
    // incoming peer. The synthetic edge terminates HTTPS/WSS at loopback.
    const endpoint = "wss://gateway.example.com";
    const enrollment = createFederationEnrollmentInvite({
      store: gatewayStore, token: randomBytes(24).toString("base64url"), gatewayInstanceId,
      generatedAt: Date.now(), expiresAt: Date.now() + 300_000,
      permissionRole: "contained", role: "client", endpoint,
    });
    const session = pairingSessions.start({
      invite: { ...invite, token: enrollment.token }, connectEndpoint: endpoint,
      permissionRole: "contained", enrollmentId: enrollment.id,
    }).session;
    const peerInstanceId = "pwr_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" as FederationInstanceId;
    const identity = generateFederationIdentityKeyPair();
    let installed = false;
    const join = new ConnectComputerJoin({
      access: () => ({
        signIn: async (address, options) => options?.stage?.({ version: 1, endpoint: address, accessToken: "synthetic" }),
        cancel: () => {},
      }),
      checkClient: async () => {},
      fetch: (url, init) => {
        expect(url).toMatch(/^https:\/\/gateway\.example\.com\/pwragent-federation\/pair\/(start|claim)$/);
        expect(init?.redirect).toBe("manual");
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer synthetic");
        return cfFetch(`http://127.0.0.1:${started.port}${new URL(url).pathname}`, init);
      },
      enroll: async (grant, encoded) => {
        const claimed = decodeFederationInvite(encoded);
        expect(claimed.gatewayEndpoints).toEqual([endpoint]);
        expect(claimed.gatewayUrl).toBe(grant.endpoint);
        const client = await connectFederationClient({
          url: started.url, mode: "enroll",
          headers: { "cf-ray": "synthetic", "cf-connecting-ip": "203.0.113.42", "cf-access-jwt-assertion": validJwt },
          gatewayInstanceId: claimed.gatewayInstanceId, gatewayPublicKeyPem: claimed.gatewayPublicKeyPem,
          gatewayNoisePublicKey: Buffer.from(claimed.gatewayNoisePublicKey, "base64"),
          peerInstanceId, label: "Clean desktop", privateKeyPem: identity.privateKeyPem, publicKeyPem: identity.publicKeyPem,
          noiseStatic: generateNoiseStaticKeyPair(), role: "client", capabilities: ["thread_navigation"], inviteToken: claimed.token,
        });
        closers.push(async () => { client.close(); });
        expect(await incoming.promise).toMatchObject({ peerId: peerInstanceId, sessionId: client.sessionId, via: "cloudflare-tunnel" });
        installed = true;
      },
    });
    await join.authorize(1, "first", endpoint);
    await expect(join.join(2, "first", session.code)).rejects.toThrow(/expired/);
    join.cancel(1, "first");
    await expect(join.join(1, "first", session.code)).rejects.toThrow(/expired/);
    await join.authorize(1, "retry", endpoint);
    const wrong = (session.code.startsWith("A") ? "B" : "A") + session.code.slice(1);
    await expect(join.join(1, "retry", wrong)).rejects.toThrow(/didn’t match/);
    expect(installed).toBe(false);
    await expect(join.join(1, "retry", session.formattedCode)).resolves.toBe(endpoint);
    expect(installed).toBe(true);
    expect(pairingSessions.getSnapshot().session?.enrolledPeer).toMatchObject({
      peerId: peerInstanceId, label: "Clean desktop", permissionRole: "contained",
    });
    await join.authorize(1, "replay", endpoint);
    await expect(join.join(1, "replay", session.code)).rejects.toThrow(/closed/);
    join.cancel(1, "replay");
  });

  it("classifies only HTTPS Cloudflare Access challenges as auth-required (not generic 401/403) and never attaches auth headers to http:// URLs", async () => {
    // Plain HTTP or unrelated HTTPS 401/403 (and origin disabled-gateway 403) -> wrong-server, never auth-required.
    expect(
      classifyPairingHelloResponse({
        status: 401,
        headers: {},
        bodyText: "Unauthorized",
        isHttps: false,
      }),
    ).toEqual({ kind: "wrong-server" });
    expect(
      classifyPairingHelloResponse({
        status: 403,
        headers: {},
        bodyText: "Forbidden",
        isHttps: true,
      }),
    ).toEqual({ kind: "wrong-server" });
    expect(
      classifyPairingHelloResponse({
        status: 403,
        headers: { "cf-ray": "ray-disabled", server: "cloudflare" },
        bodyText: "Cloudflare ingress is disabled.",
        isHttps: true,
      }),
    ).toEqual({ kind: "wrong-server" });

    // Real HTTPS Cloudflare Access challenges -> auth-required.
    expect(
      classifyPairingHelloResponse({
        status: 401,
        headers: { "cf-ray": "ray-1", server: "cloudflare" },
        bodyText: "Unauthorized",
        isHttps: true,
      }),
    ).toEqual({ kind: "auth-required" });
    expect(
      classifyPairingHelloResponse({
        status: 403,
        headers: { "cf-ray": "ray-2", "cf-access-domain": "team.cloudflareaccess.com" },
        bodyText: "Forbidden",
        isHttps: true,
      }),
    ).toEqual({ kind: "auth-required" });
    expect(
      classifyPairingHelloResponse({
        status: 302,
        headers: { location: "https://team.cloudflareaccess.com/cdn-cgi/access/login/gateway.example.com" },
        bodyText: "",
        isHttps: true,
      }),
    ).toEqual({ kind: "auth-required" });

    // Auth headers must only be forwarded to https:// URLs, never http://.
    const seenHeaders: Array<{ url: string; auth?: string; clientId?: string }> = [];
    const spyFetch: PairingFetch = async (url, init) => {
      const hdrs = (init?.headers ?? {}) as Record<string, string>;
      seenHeaders.push({
        url,
        auth: hdrs.Authorization,
        clientId: hdrs["CF-Access-Client-Id"],
      });
      return new Response("Unauthorized", {
        status: 401,
        headers: { "cf-ray": "ray-edge", server: "cloudflare" },
      });
    };

    const httpProbe = await probePairingHello({
      baseUrl: "http://100.64.0.9:47830/pwragent-pair",
      fetchImpl: spyFetch,
      headers: {
        Authorization: "Bearer secret-token",
        "CF-Access-Client-Id": "id-1",
      },
    });
    expect(httpProbe).toEqual({ kind: "wrong-server" });
    expect(seenHeaders[0]).toEqual({
      url: "http://100.64.0.9:47830/pwragent-pair",
      auth: undefined,
      clientId: undefined,
    });

    const httpsProbe = await probePairingHello({
      baseUrl: "https://gateway.example.com/pwragent-pair",
      fetchImpl: spyFetch,
      headers: {
        Authorization: "Bearer secret-token",
        "CF-Access-Client-Id": "id-1",
      },
    });
    expect(httpsProbe).toEqual({ kind: "auth-required" });
    expect(seenHeaders[1]).toEqual({
      url: "https://gateway.example.com/pwragent-pair",
      auth: "Bearer secret-token",
      clientId: "id-1",
    });

    const startAuthFail = await runFederationPairingHandshake({
      baseUrl: "https://gateway.example.com/pwragent-pair",
      code: "K7M4-R9T2",
      fetchImpl: spyFetch,
      headers: { Authorization: "Bearer expired" },
    });
    expect(startAuthFail).toEqual({ ok: false, errorCode: "auth-required" });
  });

  it("matches draft-irtf-cfrg-cpace-21 Appendix A.1.2/A.1.4 prepend_len, lv_cat, and zero-padding boundary", () => {
    expect(prependLen(Buffer.alloc(0)).toString("hex")).toBe("00");
    expect(prependLen(Buffer.from("1234", "ascii")).toString("hex")).toBe("0431323334");
    const seq127 = Buffer.from(Array.from({ length: 127 }, (_, i) => i));
    const enc127 = prependLen(seq127);
    expect(enc127.length).toBe(128);
    expect(enc127[0]).toBe(0x7f);
    expect(enc127.subarray(1).equals(seq127)).toBe(true);

    const seq128 = Buffer.from(Array.from({ length: 128 }, (_, i) => i));
    const enc128 = prependLen(seq128);
    expect(enc128.length).toBe(130);
    expect(enc128[0]).toBe(0x80);
    expect(enc128[1]).toBe(0x01);
    expect(enc128.subarray(2).equals(seq128)).toBe(true);

    expect(
      lvCat(
        Buffer.from("1234", "ascii"),
        Buffer.from("5", "ascii"),
        Buffer.alloc(0),
        Buffer.from("678", "ascii"),
      ).toString("hex"),
    ).toBe("043132333401350003363738");

    // Long PRS (> blockSizeBytes - dsiEncoded.length - 1) produces zero-length zpad (0x00).
    const longPrs = Buffer.alloc(120, 0x41);
    const genStr = buildCpaceGeneratorString({
      prs: longPrs,
      ci: Buffer.from("ci", "ascii"),
      sid: Buffer.from("sid", "ascii"),
    });
    expect(genStr.equals(
      lvCat(
        Buffer.from("CPace255", "ascii"),
        longPrs,
        Buffer.alloc(0),
        Buffer.from("ci", "ascii"),
        Buffer.from("sid", "ascii"),
      ),
    )).toBe(true);
  });

  it("scaling audit: bounds startsByIp table to <= 256 active keys in O(1) per request and skips allocation when closed", () => {
    const clock = { now: 1_700_000_000_000 };
    const coordinator = new FederationPairingSessions({
      now: () => clock.now,
    });
    const internal = coordinator as unknown as {
      startsByIp: Map<string, number[]>;
      pendingHandshakes: Map<string, unknown>;
    };
    try {
      // Closed session: 500 distinct IPs must not allocate any rate-limit state.
      for (let i = 0; i < 500; i += 1) {
        const res = coordinator.handleStart({
          body: { v: FEDERATION_PAIRING_PROTOCOL_VERSION },
          remoteAddress: `2001:db8::${i.toString(16)}`,
        });
        expect(res.status).toBe(410);
      }
      expect(internal.startsByIp.size).toBe(0);

      // Open session: burst of 1,000 distinct IPs in a single 60s window must keep
      // startsByIp strictly bounded to <= 256 entries (no unbounded growth or O(N^2) scan).
      coordinator.start({
        invite: makeSampleInvite(),
        permissionRole: "contained",
      });
      for (let i = 0; i < 1_000; i += 1) {
        coordinator.handleStart({
          body: { v: FEDERATION_PAIRING_PROTOCOL_VERSION },
          remoteAddress: `2001:db8:1::${i.toString(16)}`,
        });
      }
      expect(internal.startsByIp.size).toBeLessThanOrEqual(256);
    } finally {
      coordinator.dispose();
    }
  });

  it("DST backward clock jump: NTP step-back does not pin rate-limit timestamps in the future", () => {
    const clock = { now: 1_700_000_120_000 };
    const coordinator = new FederationPairingSessions({
      now: () => clock.now,
    });
    try {
      coordinator.start({
        invite: makeSampleInvite(),
        permissionRole: "contained",
      });
      // Send 10 malformed/version-mismatched /start requests from the same IP to fill its 10/min quota.
      for (let i = 0; i < 10; i += 1) {
        const res = coordinator.handleStart({
          body: { v: 1 },
          remoteAddress: "100.64.8.1",
        });
        expect(res.status).toBe(400);
      }
      // 11th request at same timestamp is rate-limited.
      expect(
        coordinator.handleStart({
          body: { v: FEDERATION_PAIRING_PROTOCOL_VERSION },
          remoteAddress: "100.64.8.1",
        }).status,
      ).toBe(429);

      // Simulate backward clock jump of 2 minutes (e.g. NTP step-back).
      clock.now -= 120_000;
      const afterStepBack = coordinator.handleStart({
        body: { v: FEDERATION_PAIRING_PROTOCOL_VERSION },
        remoteAddress: "100.64.8.1",
      });
      expect(afterStepBack.status).toBe(200);
    } finally {
      coordinator.dispose();
    }
  });

  it("DST async seam: dispose() before or during in-flight handleClaim aborts invite release and closes post-dispose routes", async () => {
    for (const yieldBeforeDispose of [false, true]) {
      const coordinator = new FederationPairingSessions();
      const started = coordinator.start({
        invite: makeSampleInvite(),
        permissionRole: "contained",
      });
      const startRes = coordinator.handleStart({
        body: { v: FEDERATION_PAIRING_PROTOCOL_VERSION },
        remoteAddress: "100.64.7.1",
      });
      expect(startRes.status).toBe(200);
      const prepared = await prepareClientClaim({
        startBody: startRes.body!,
        code: started.session.code,
      });

      const claimPromise = coordinator.handleClaim({
        body: {
          v: FEDERATION_PAIRING_PROTOCOL_VERSION,
          sessionId: prepared.sessionId,
          clientPublic: prepared.clientPublic.toString("base64url"),
          mac: prepared.claimMac.toString("base64url"),
        },
        remoteAddress: "100.64.7.1",
      });
      if (yieldBeforeDispose) {
        // Yield a microtask so evaluateClaimSerialized advances past
        // deletePendingHandshake and suspends inside async HKDF.
        await Promise.resolve();
      }
      coordinator.dispose();

      const claimRes = await claimPromise;
      expect(claimRes).toEqual({ status: 410, body: { error: "closed" } });
      expect(coordinator.handleHello().status).toBe(404);
      expect(
        coordinator.handleStart({
          body: { v: FEDERATION_PAIRING_PROTOCOL_VERSION },
          remoteAddress: "100.64.7.2",
        }).status,
      ).toBe(410);
      expect(() =>
        coordinator.start({
          invite: makeSampleInvite(),
          permissionRole: "contained",
        }),
      ).toThrow(/disposed/i);
    }
  });

  it("boundary parity: non-PwrAgent 200 JSON responses on /start classify as wrong-server (not version) and reject arrays", async () => {
    const nonPwrAgentBodies = ["{}", '{"ok":true}', "[]", '{"v":"2"}', "null"];
    for (const body of nonPwrAgentBodies) {
      const fetchImpl: PairingFetch = async () =>
        new Response(body, {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      const res = await runFederationPairingHandshake({
        baseUrl: "http://100.64.0.1:47830/pwragent-pair",
        code: "K7M4-R9T2",
        fetchImpl,
      });
      expect(res).toEqual({ ok: false, errorCode: "wrong-server" });
    }

    // Server-side /start and /claim reject arrays and missing-v payloads as invalid-request (not unsupported-version).
    const coordinator = new FederationPairingSessions();
    try {
      coordinator.start({
        invite: makeSampleInvite(),
        permissionRole: "contained",
      });
      expect(
        coordinator.handleStart({ body: [], remoteAddress: "100.64.6.1" }),
      ).toEqual({ status: 400, body: { error: "invalid-request" } });
      expect(
        coordinator.handleStart({ body: {}, remoteAddress: "100.64.6.2" }),
      ).toEqual({ status: 400, body: { error: "invalid-request" } });
      expect(
        await coordinator.handleClaim({ body: [], remoteAddress: "100.64.6.3" }),
      ).toEqual({ status: 400, body: { error: "invalid-request" } });
    } finally {
      coordinator.dispose();
    }
  });
});
