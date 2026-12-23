import { PWF3_CORE_FEATURE_MASK } from "@pwragent/shared/contracts/pwf3";
import { checkNegotiation, ProfileId } from "@pwragent/shared/contracts/pwf3-registry";
import { CborReader, cborBytes, cborProfileMap, cborText, cborUint, cborUintMap } from "./cbor-mini";
import { type Bytes, check, fixed, hash, join, lp, u64 } from "./errors";
import { type Identity, type Peer, type Pin, pinnedScopes } from "./pairing-guard";
import { canonicalProfiles, type Negotiation, NegotiationError, verifyIdentity } from "./sigma-i";

// Carrier B (PWF3 §3.3). TLS 1.3 provides the keys. Each peer signs the TLS
// exporter with its pinned Ed25519 key, so a proof is valid only on the one
// connection that produced it. A relay that terminates TLS has two exporters.
export const exporterLabel = "EXPORTER-pwragent-fed-v3";
export const maxHelloBytes = 4096;

export interface Hello extends Negotiation {
  peer: Peer;
  signature: Bytes;
}

const knownScopes = 8191n;

function negotiation({ features, profiles, scopes }: Negotiation) {
  return [u64(features), canonicalProfiles(profiles), u64(scopes)];
}

function clientInput(exporter: Bytes, client: Peer, offer: Negotiation, server: Peer) {
  return join("PWF3-quic-client-v3\0", fixed(exporter), lp(client.id), fixed(client.key),
    ...negotiation(offer), lp(server.id), fixed(server.key));
}

function serverInput(exporter: Bytes, hello: Bytes, server: Peer, selection: Negotiation) {
  return join("PWF3-quic-server-v3\0", fixed(exporter), hash(hello), lp(server.id), fixed(server.key),
    ...negotiation(selection));
}

export function encodeHello({ peer, features, profiles, scopes, signature }: Hello) {
  const bytes = cborUintMap([
    [1, cborUint(3)],
    [2, cborText(peer.id)],
    [3, cborBytes(fixed(peer.key))],
    [4, cborUint(features)],
    [5, cborProfileMap(profiles)],
    [6, cborUint(scopes)],
    [7, cborBytes(fixed(signature, 64))],
  ]);
  check(peer.id.length > 0 && bytes.length <= maxHelloBytes, "invalid hello");
  return bytes;
}

export function decodeHello(bytes: Bytes): Hello {
  check(bytes.length <= maxHelloBytes, "hello too large");
  const reader = new CborReader(Buffer.from(bytes));
  const key = (expected: number) => check(reader.readSmallUint(7) === expected, "invalid hello field");
  check(reader.readMapHeader(7) === 7, "invalid hello field count");
  key(1);
  check(reader.readSmallUint(0xff) === 3, "unsupported version");
  key(2);
  const id = reader.readText(128);
  check(id.length > 0, "empty peer id");
  key(3);
  const publicKey = Buffer.from(fixed(reader.readBytes(32)));
  key(4);
  const features = reader.readUint64();
  key(5);
  const profiles = reader.readProfileMap();
  key(6);
  const scopes = reader.readUint64();
  key(7);
  const signature = Buffer.from(fixed(reader.readBytes(64), 64));
  reader.finish();
  return { peer: { id, key: publicKey }, features, profiles, scopes, signature };
}

function binding(exporter: Bytes, hello: Bytes, ack: Bytes) {
  return hash("PWF3-quic-session-v3\0", fixed(exporter), hash(hello), hash(ack));
}

/** The dialer proves itself first, to the one responder it pinned. */
export function initiateExporter(identity: Identity, offer: Negotiation, pin: Pin, exporter: Bytes) {
  const offered = { features: offer.features, profiles: new Map(offer.profiles), scopes: offer.scopes };
  const hello = encodeHello({ ...offered, peer: identity,
    signature: identity.sign(clientInput(exporter, identity, offered, pin)) });
  return {
    hello,
    accept(ack: Bytes) {
      const { peer, signature, ...selection } = decodeHello(ack);
      verifyIdentity(peer.key, serverInput(exporter, hello, peer, selection), signature);
      pinnedScopes(peer, [pin]);
      const error = checkNegotiation(
        { coreFeatureBits: offered.features, profiles: offered.profiles },
        { coreFeatureBits: selection.features, profiles: selection.profiles },
        offered.scopes, selection.scopes,
      );
      if (error) throw new NegotiationError(error);
      return { peer, ...selection, sessionBindingId: binding(exporter, hello, ack) };
    },
  };
}

/** Nothing is sent to a dialer whose proof or pin does not verify. */
export function respondExporter(identity: Identity, local: Negotiation, pins: readonly Pin[], exporter: Bytes, hello: Bytes) {
  const { peer, signature, ...offer } = decodeHello(hello);
  verifyIdentity(peer.key, clientInput(exporter, peer, offer, identity), signature);
  const granted = pinnedScopes(peer, pins);
  const profiles = new Map<number, number>();
  for (const [id, version] of offer.profiles) {
    const own = local.profiles.get(id);
    if (own && id <= ProfileId.CONNECT) profiles.set(id, Math.min(own, version));
  }
  const selection = {
    features: local.features & offer.features & PWF3_CORE_FEATURE_MASK, profiles,
    scopes: local.scopes & offer.scopes & granted & knownScopes,
  };
  const error = checkNegotiation(
    { coreFeatureBits: offer.features, profiles: offer.profiles },
    { coreFeatureBits: selection.features, profiles: selection.profiles },
    offer.scopes, selection.scopes,
  );
  if (error) throw new NegotiationError(error);
  const ack = encodeHello({ ...selection, peer: identity,
    signature: identity.sign(serverInput(exporter, hello, identity, selection)) });
  return { ack, peer, ...selection, sessionBindingId: binding(exporter, hello, ack) };
}
