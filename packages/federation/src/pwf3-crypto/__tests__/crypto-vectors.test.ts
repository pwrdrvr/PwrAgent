import { execFileSync } from "node:child_process";
import { createPrivateKey, createPublicKey, sign, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import * as crypto from "../index";
import { hash } from "../errors";
import { seal } from "../record-cipher";

const fill = (byte: number) => Buffer.alloc(32, byte);
const hex = (data: string) => Buffer.from(data, "hex");
const hostSeed = hex("302e020100300506032b6570042204209d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60");
const viewerSeed = hex("302e020100300506032b6570042204204ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb");

function identity(id: string, privateKey: KeyObject, name: string) {
  const key = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32);
  return {
    id,
    key,
    scopes: 15n,
    name,
    sign: (data: Uint8Array) => sign(null, data, privateKey),
  };
}

const host = identity("peer-host-01", createPrivateKey({ key: hostSeed, format: "der", type: "pkcs8" }), "Mac Studio");
const viewer = identity("peer-viewer-01", createPrivateKey({ key: viewerSeed, format: "der", type: "pkcs8" }), "MacBook Pro");

const VECTOR_FILE = resolve(import.meta.dirname, "../../../test-vectors/pwf3-crypto-vectors.hex");
const ORACLE_SCRIPT = resolve(import.meta.dirname, "../../../test-vectors/verify_pwf3_crypto_vectors.py");

function loadVectors(): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  for (const line of readFileSync(VECTOR_FILE, "utf8").split(/\r?\n/)) {
    if (!line.trim() || line.startsWith("#")) continue;
    const [name, data] = line.split(/\s+/);
    out.set(name!, hex(data!));
  }
  return out;
}

it("verifies all 43 cross-implementation crypto vectors against TypeScript and independent pure-Python oracle", () => {
  const vectors = loadVectors();
  expect(vectors.size).toBe(43);

  // Vector 7: SIGMA-I full reconciled transcript, CBOR, HKDF, Ed25519 & AEAD
  const basepoint = Buffer.alloc(32);
  basepoint[0] = 9;
  const eCSk = fill(0x11);
  const eSSk = fill(0x22);
  const eC = crypto.x25519(eCSk, basepoint);
  const eS = crypto.x25519(eSSk, basepoint);
  const nC = fill(0x33);
  const nS = fill(0x44);

  expect(eC).toEqual(vectors.get("7.e_c"));
  expect(eS).toEqual(vectors.get("7.e_s"));

  const clientInit: crypto.ClientInit = {
    version: 3,
    ephemeral: eC,
    nonce: nC,
    features: 0x12fn,
    profiles: new Map([[1, 1], [2, 3]]),
    scopes: 0x0fn,
  };
  const clientInitCbor = crypto.encodeClientInit(clientInit);
  expect(clientInitCbor).toEqual(vectors.get("7.client_init_cbor"));
  expect(crypto.decodeClientInit(clientInitCbor)).toEqual(clientInit);

  const serverHeader: crypto.HandshakeHeader = {
    version: 3,
    ephemeral: eS,
    nonce: nS,
    features: 0x12cn,
  };
  const t12 = crypto.transcript(clientInit, serverHeader);
  expect(t12).toEqual(vectors.get("7.transcript_1_2"));
  const th12 = hash(t12);
  expect(th12).toEqual(vectors.get("7.th_12"));

  const dh = crypto.x25519(eCSk, eS);
  expect(dh).toEqual(vectors.get("7.dh"));
  const keys = crypto.deriveHandshakeKeys(dh, th12);
  expect(keys.hsS2c).toEqual(vectors.get("7.k_hs_s2c"));
  expect(keys.hsC2s).toEqual(vectors.get("7.k_hs_c2s"));
  expect(keys.appC2s).toEqual(vectors.get("7.k_app_c2s"));
  expect(keys.appS2c).toEqual(vectors.get("7.k_app_s2c"));
  expect(keys.sessionBindingId).toEqual(vectors.get("7.session_id"));

  const selectedProfiles = new Map([[1, 1], [2, 2]]);
  const sigS = host.sign(crypto.serverSignatureInput(th12, host, selectedProfiles, 0x07n));
  expect(sigS).toEqual(vectors.get("7.sig_s"));
  crypto.verifyIdentity(host.key, crypto.serverSignatureInput(th12, host, selectedProfiles, 0x07n), sigS);

  const serverAuthCbor = crypto.encodeServerAuthPayload({
    peer: host,
    profiles: selectedProfiles,
    scopes: 0x07n,
    signature: sigS,
  });
  expect(serverAuthCbor).toEqual(vectors.get("7.server_auth_cbor"));
  expect(crypto.decodeServerAuthPayload(serverAuthCbor)).toEqual({
    peer: { id: host.id, key: host.key },
    profiles: selectedProfiles,
    scopes: 0x07n,
    signature: sigS,
  });

  const zeroNonce = Buffer.alloc(12);
  const encServerAuth = seal(keys.hsS2c, zeroNonce, th12, serverAuthCbor);
  expect(encServerAuth).toEqual(vectors.get("7.enc_server_auth"));

  const serverAccept: crypto.ServerAccept = { ...serverHeader, auth: encServerAuth };
  const serverAcceptCbor = crypto.encodeServerAccept(serverAccept);
  expect(serverAcceptCbor).toEqual(vectors.get("7.server_accept_cbor"));
  expect(crypto.decodeServerAccept(serverAcceptCbor)).toEqual(serverAccept);

  const thFull = hash(th12, encServerAuth);
  expect(thFull).toEqual(vectors.get("7.th_full"));

  const sigC = viewer.sign(crypto.clientSignatureInput(thFull, viewer));
  expect(sigC).toEqual(vectors.get("7.sig_c"));
  crypto.verifyIdentity(viewer.key, crypto.clientSignatureInput(thFull, viewer), sigC);

  const clientAuthCbor = crypto.encodeClientAuthPayload({ peer: viewer, signature: sigC });
  expect(clientAuthCbor).toEqual(vectors.get("7.client_auth_cbor"));
  expect(crypto.decodeClientAuthPayload(clientAuthCbor)).toEqual({
    peer: { id: viewer.id, key: viewer.key },
    signature: sigC,
  });

  const encClientAuth = seal(keys.hsC2s, zeroNonce, thFull, clientAuthCbor);
  expect(encClientAuth).toEqual(vectors.get("7.enc_client_auth"));

  const clientFinishCbor = crypto.encodeClientFinish({ auth: encClientAuth });
  expect(clientFinishCbor).toEqual(vectors.get("7.client_finish_cbor"));
  expect(crypto.decodeClientFinish(clientFinishCbor)).toEqual({ auth: encClientAuth });

  // Vector 8: CPace255 (draft-irtf-cfrg-cpace-17)
  expect(crypto.generator(
    Buffer.from("Password"),
    hex("6f630b425f726573706f6e6465720b415f696e69746961746f72"),
    hex("7e4b4791d6a8ef019b936c79fb7f2c57"),
  )).toEqual(vectors.get("8.cpace_b11_g"));

  const adHost = crypto.associatedData("host", { ...host, scopes: 0x3fn });
  const adViewer = crypto.associatedData("viewer", { ...viewer, scopes: 0x0fn });
  expect(adHost).toEqual(vectors.get("8.ad_host"));
  expect(hash(adHost)).toEqual(vectors.get("8.ad_host_hash"));
  expect(adViewer).toEqual(vectors.get("8.ad_viewer"));
  expect(hash(adViewer)).toEqual(vectors.get("8.ad_viewer_hash"));

  const ci = crypto.cpaceContext(viewer.id, host.id);
  expect(ci).toEqual(vectors.get("8.ci"));
  const sid = Buffer.alloc(16, 0xaa);
  const g = crypto.generator(Buffer.from("ABCDEFGHJKMNPQRS"), ci, sid);
  expect(g).toEqual(vectors.get("8.g"));
  const ya = crypto.x25519(fill(0x31), g);
  const yb = crypto.x25519(fill(0x42), g);
  const k = crypto.x25519(fill(0x31), yb);
  expect(ya).toEqual(vectors.get("8.ya"));
  expect(yb).toEqual(vectors.get("8.yb"));
  expect(k).toEqual(vectors.get("8.k"));
  const isk = crypto.cpaceIsk(sid, k, ya, adViewer, yb, adHost);
  expect(isk).toEqual(vectors.get("8.isk"));
  const confirmDigest = crypto.cpaceConfirmDigest(isk, adHost, adViewer);
  expect(confirmDigest).toEqual(vectors.get("8.confirm_digest"));
  expect(host.sign(crypto.cpaceConfirmInput("host", confirmDigest))).toEqual(vectors.get("8.sig_host"));
  expect(viewer.sign(crypto.cpaceConfirmInput("viewer", confirmDigest))).toEqual(vectors.get("8.sig_viewer"));
  const derived = crypto.cpaceDeriveKeys(isk, sid);
  expect(derived.confirmationKey).toEqual(vectors.get("8.confirm_key"));
  expect(derived.enrollmentKey).toEqual(vectors.get("8.enrollment_key"));

  // Vector 9: Nearby Commit-Reveal SAS
  expect(crypto.sasCommitment(fill(0x55), fill(0x66))).toEqual(vectors.get("9.commitment"));
  const sasResult = crypto.sas(host, { ...viewer, key: fill(0x55) }, fill(0x77), fill(0x66));
  expect(sasResult.digest).toEqual(vectors.get("9.sas_digest"));
  expect(sasResult.code).toBe(vectors.get("9.sas_code_utf8")!.toString("utf8"));
  expect(sasResult.words.join(" ")).toBe(vectors.get("9.sas_words_utf8")!.toString("utf8"));
  expect(sasResult.words).toEqual(["cepeba", "vajeva", "gunafo", "somuce"]);
  expect(new Set(crypto.SAS_SYLLABLES).size).toBe(16);

  // Vector 10: Dormer-style RecordCipher epoch 0 & epoch 1 HKDF rekey
  let now = 0;
  const sender = new crypto.RecordCipher(keys.appC2s, "send", () => now);
  const receiver = new crypto.RecordCipher(keys.appC2s, "receive", () => now);
  const rec0 = sender.send(Buffer.from("pwf3-record-epoch-0"))[0]!;
  expect(rec0).toEqual(vectors.get("10.record_epoch_0"));
  expect(receiver.receive(rec0).toString("utf8")).toBe("pwf3-record-epoch-0");
  now = 3600000;
  const [updateRec, rec1] = sender.send(Buffer.from("pwf3-record-epoch-1"), Buffer.from("rekey"));
  expect(receiver.receive(updateRec!).toString("utf8")).toBe("rekey");
  receiver.acceptKeyUpdate();
  expect(sender["key"]).toEqual(vectors.get("10.rekey_epoch_1"));
  expect(rec1).toEqual(vectors.get("10.record_epoch_1"));
  expect(receiver.receive(rec1!).toString("utf8")).toBe("pwf3-record-epoch-1");

  // Run independent pure-Python 3 cross-implementation oracle
  const pythonBin = process.platform === "win32" ? "python" : "python3";
  const output = execFileSync(pythonBin, [ORACLE_SCRIPT], { encoding: "utf8" });
  expect(output).toContain("Verified all 43 PWF3 cross-implementation crypto vectors");
});
