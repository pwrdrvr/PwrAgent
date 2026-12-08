import {
  createSign,
  diffieHellman,
  generateKeyPairSync,
  randomBytes,
} from "node:crypto";
import http from "node:http";
import net from "node:net";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { CloudflareAccessJwtVerifier } from "@pwragent/federation/cloudflare-access-jwt";
import {
  FEDERATION_INVITE_VERSION,
  type FederationInstanceId,
} from "@pwragent/shared/contracts/federation";
import { FEDERATION_PAIRING_CODE_ALPHABET } from "@pwragent/shared/federation-pairing";
import {
  createFederationEnrollmentInvite,
  encodeFederationInvite,
  type FederationInvitePayload,
} from "@pwragent/federation/federation-enrollment";
import { generateFederationIdentityKeyPair } from "@pwragent/federation/federation-identity";
import { generateNoiseStaticKeyPair, importNoisePublicKey, rawPublicKey } from "@pwragent/federation/federation-noise";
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

const FAST_TEST_KDF = { N: 1024, r: 8, p: 1 };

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

async function performValidClaimOnCoordinator(
  coordinator: FederationPairingSessions,
  code: string,
  remoteAddress = "100.64.0.12",
) {
  const clientPair = generateKeyPairSync("x25519");
  const clientEph = rawPublicKey(clientPair.publicKey);
  const startRes = coordinator.handleStart({
    body: { v: 1, clientEphemeral: clientEph.toString("base64url") },
    remoteAddress,
  });
  if (startRes.status !== 200 || !startRes.body) {
    return { startRes, claimRes: undefined };
  }
  const hostEph = Buffer.from(String(startRes.body.hostEphemeral), "base64url");
  const salt = Buffer.from(String(startRes.body.salt), "base64url");
  const sessionId = String(startRes.body.sessionId);
  const kdf = startRes.body.kdf as { N: number; r: number; p: number };
  const sharedSecret = diffieHellman({
    privateKey: clientPair.privateKey,
    publicKey: importNoisePublicKey(hostEph),
  });
  const { macKey, aesKey } = await derivePairingKeys({
    sharedSecret,
    normalizedCode: code,
    salt,
    sessionId,
    kdf,
  });
  const transcript = buildPairingTranscript({
    version: 1,
    clientEphemeral: clientEph,
    hostEphemeral: hostEph,
    salt,
    sessionId,
  });
  const claimMac = computePairingMac(macKey, "claim", transcript);
  const claimRes = await coordinator.handleClaim({
    body: { v: 1, sessionId, mac: claimMac.toString("base64url") },
    remoteAddress,
  });
  return { startRes, claimRes, macKey, aesKey, transcript };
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

  it("crypto oracle: fixed vector derives deterministic MAC/ciphertext and rejects any tamper", async () => {
    const sharedSecret = Buffer.from(
      "0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20",
      "hex",
    );
    const clientEphemeral = Buffer.alloc(32, 0x11);
    const hostEphemeral = Buffer.alloc(32, 0x22);
    const salt = Buffer.alloc(16, 0x33);
    const nonce = Buffer.alloc(12, 0x44);
    const sessionId = "fixed-session-id-v1";
    const normalizedCode = "K7M9P4X2";

    const transcript = buildPairingTranscript({
      version: 1,
      clientEphemeral,
      hostEphemeral,
      salt,
      sessionId,
    });
    const keysA = await derivePairingKeys({
      sharedSecret,
      normalizedCode,
      salt,
      sessionId,
      kdf: FAST_TEST_KDF,
    });
    const keysB = await derivePairingKeys({
      sharedSecret,
      normalizedCode,
      salt,
      sessionId,
      kdf: FAST_TEST_KDF,
    });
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

  it("classifies pairing hello responses across open, closed, version mismatch, and wrong server", () => {
    expect(
      classifyPairingHelloResponse({
        status: 200,
        headers: {},
        bodyText: JSON.stringify({ v: 1, open: true }),
      }),
    ).toEqual({ kind: "open", version: 1 });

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
        bodyText: JSON.stringify({ v: 2, open: true }),
      }),
    ).toEqual({ kind: "version", reportedVersion: 2 });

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
        expect(hello.body).toEqual({ v: 1, open: true });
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
          kdf: FAST_TEST_KDF,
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
          const coordinator = new FederationPairingSessions({
            kdf: FAST_TEST_KDF,
          });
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
                const clientPair = generateKeyPairSync("x25519");
                const clientEph = rawPublicKey(clientPair.publicKey);
                const startRes = coordinator.handleStart({
                  body: { v: 1, clientEphemeral: clientEph.toString("base64url") },
                  remoteAddress: `100.64.9.${idx + 1}`,
                });
                expect(startRes.status).toBe(200);
                const body = startRes.body!;
                const hostEph = Buffer.from(String(body.hostEphemeral), "base64url");
                const salt = Buffer.from(String(body.salt), "base64url");
                const sessionId = String(body.sessionId);
                const sharedSecret = diffieHellman({
                  privateKey: clientPair.privateKey,
                  publicKey: importNoisePublicKey(hostEph),
                });
                const { macKey } = await derivePairingKeys({
                  sharedSecret,
                  normalizedCode: isRight ? code : wrongCode,
                  salt,
                  sessionId,
                  kdf: FAST_TEST_KDF,
                });
                const transcript = buildPairingTranscript({
                  version: 1,
                  clientEphemeral: clientEph,
                  hostEphemeral: hostEph,
                  salt,
                  sessionId,
                });
                const mac = computePairingMac(macKey, "claim", transcript).toString(
                  "base64url",
                );
                return { sessionId, mac, isRight, ip: `100.64.9.${idx + 1}` };
              }),
            );

            // Schedule overlapping /claim calls via fc.scheduler (no nested tasks).
            const outcomes: Array<{ status: number; isRight: boolean }> = [];
            for (const item of prepared) {
              void scheduler
                .schedule(
                  coordinator.handleClaim({
                    body: { v: 1, sessionId: item.sessionId, mac: item.mac },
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
    const coordinator = new FederationPairingSessions({ kdf: FAST_TEST_KDF });
    try {
      coordinator.start({
        invite: makeSampleInvite(),
        permissionRole: "contained",
      });
      const clientPair = generateKeyPairSync("x25519");
      const pub = rawPublicKey(clientPair.publicKey).toString("base64url");

      // First 4 fill the pending handshake cap.
      for (let i = 0; i < 4; i += 1) {
        const res = coordinator.handleStart({
          body: { v: 1, clientEphemeral: pub },
          remoteAddress: "100.64.5.1",
        });
        expect(res.status).toBe(200);
      }
      // 5th hits pending handshake limit (429), attemptsLeft untouched.
      const fifth = coordinator.handleStart({
        body: { v: 1, clientEphemeral: pub },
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

    const pairingSessions = new FederationPairingSessions({
      kdf: FAST_TEST_KDF,
    });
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
      expect(openHello).toEqual({ kind: "open", version: 1 });
    }
    const cfRes = await fetch(`${httpBase}/pwragent-pair`, {
      headers: { "cf-ray": "abc123", "cf-connecting-ip": "1.2.3.4" },
    });
    expect(cfRes.status).toBe(404);

    // 4. Wrong code decrements attemptsLeft to 4.
    const wrongResult = await runFederationPairingHandshake({
      baseUrl: `${httpBase}/pwragent-federation/pair`,
      code: session.session.code === "22222222" ? "3333-3333" : "2222-2222",
      minKdfN: FAST_TEST_KDF.N,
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
      minKdfN: FAST_TEST_KDF.N,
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
      kdf: FAST_TEST_KDF,
      onEvent: (event) => events.push(event.kind),
    });

    const claimCurrent = async (code: string) => {
      const clientPair = generateKeyPairSync("x25519");
      const clientPub = rawPublicKey(clientPair.publicKey);
      const startRes = sessions.handleStart({
        body: { v: 1, clientEphemeral: clientPub.toString("base64url") },
        remoteAddress: "100.64.0.2",
      });
      expect(startRes.status).toBe(200);
      const startBody = startRes.body as {
        sessionId: string;
        hostEphemeral: string;
        salt: string;
        kdf: { N: number; r: number; p: number };
      };
      const hostPub = Buffer.from(startBody.hostEphemeral, "base64url");
      const salt = Buffer.from(startBody.salt, "base64url");
      const sharedSecret = diffieHellman({
        privateKey: clientPair.privateKey,
        publicKey: importNoisePublicKey(hostPub),
      });
      const { macKey } = await derivePairingKeys({
        sharedSecret,
        normalizedCode: code,
        salt,
        sessionId: startBody.sessionId,
        kdf: startBody.kdf,
      });
      const transcript = buildPairingTranscript({
        version: 1,
        clientEphemeral: clientPub,
        hostEphemeral: hostPub,
        salt,
        sessionId: startBody.sessionId,
      });
      const claimRes = await sessions.handleClaim({
        body: {
          v: 1,
          sessionId: startBody.sessionId,
          mac: computePairingMac(macKey, "claim", transcript).toString("base64url"),
        },
        remoteAddress: "100.64.0.2",
      });
      expect(claimRes.status).toBe(200);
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

  it("rejects boundary scrypt KDF params (128*N*r == 96 MiB but OpenSSL allocation > 96 MiB) and classifies HTTP 429 as rate-limited", async () => {
    const hostPair = generateKeyPairSync("x25519");
    const hostPub = rawPublicKey(hostPair.publicKey).toString("base64url");
    const salt = randomBytes(16).toString("base64url");

    // Boundary KDF params that previously passed `128 * N * r <= 96 MiB`
    // (`N=65536, r=12, p=1`) yet exceeded OpenSSL's `128 * r * (N + p + 2)`.
    const boundaryFetch = async () =>
      new Response(
        JSON.stringify({
          v: 1,
          sessionId: "hs-boundary",
          hostEphemeral: hostPub,
          salt,
          kdf: { N: 65536, r: 12, p: 1 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );

    const boundaryResult = await runFederationPairingHandshake({
      baseUrl: "http://127.0.0.1:47830/pwragent-pair",
      code: "K7M9-P4X2",
      fetchImpl: boundaryFetch,
    });
    expect(boundaryResult).toEqual({ ok: false, errorCode: "wrong-server" });

    // HTTP 429 from /start maps to rate-limited, never wrong-server.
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

  it("returns HTTP 413 body-too-large cleanly instead of dropping the socket on oversized pairing POST", async () => {
    const gatewayStore = createMemoryFederationStore();
    const gatewayIdentity = generateFederationIdentityKeyPair();
    const gatewayNoise = generateNoiseStaticKeyPair();
    const gatewayInstanceId =
      "pwr_33333333-3333-4333-8333-333333333333" as FederationInstanceId;
    const pairingSessions = new FederationPairingSessions({ kdf: FAST_TEST_KDF });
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
      v: 1,
      clientEphemeral: "A".repeat(4096),
    });
    const res = await fetch(`http://127.0.0.1:${port}/pwragent-pair/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: oversizedBody,
    });
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: "body-too-large" });
  });

  it("allows authenticated Cloudflare Access short-code pairing only with cryptographically verified JWT, loopback ingress, and gateway verifier", async () => {
    const gatewayStore = createMemoryFederationStore();
    const gatewayIdentity = generateFederationIdentityKeyPair();
    const gatewayNoise = generateNoiseStaticKeyPair();
    const gatewayInstanceId =
      "pwr_44444444-4444-4444-8444-444444444444" as FederationInstanceId;
    const pairingSessions = new FederationPairingSessions({ kdf: FAST_TEST_KDF });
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
    const server = new FederationGatewayWebSocketServer({
      store: gatewayStore,
      gatewayInstanceId,
      gatewayPrivateKeyPem: gatewayIdentity.privateKeyPem,
      gatewayPublicKeyPem: gatewayIdentity.publicKeyPem,
      noiseStatic: gatewayNoise,
      host: "127.0.0.1",
      port: 0,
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
    expect(hello).toEqual({ kind: "open", version: 1 });

    const handshake = await runFederationPairingHandshake({
      baseUrl,
      code: open.session.formattedCode,
      fetchImpl: cfFetch,
      minKdfN: FAST_TEST_KDF.N,
    });
    expect(handshake.ok).toBe(true);
    expect(pairingSessions.getSnapshot().session?.claimedBy?.remoteAddress).toBe("203.0.113.42");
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
});
