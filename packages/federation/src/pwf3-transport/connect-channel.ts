import { array, bool, bytes, decodeValue, encodeValue, enumeration, integer, literal, optional,
  refine, struct, text, union, type Infer } from "@pwragent/shared/contracts/pwf3-schema";
import { check, decodeCbor, encodeBytes } from "../pwf3/cbor-values";
import { connectKey, hostId } from "../connect";

// RFC §11.3.1. One ordered, credit-controlled channel per adjacent link.
// Circuit numbers have meaning only on that link. The gateway replaces
// them and never parses or authenticates the enclosed phone records.
const id = refine(text(36), "Connect owner", value => hostId.test(value));
const key = refine(text(43), "Connect key", value => connectKey.test(value));
const channel = integer(1, 0xffffffff);
const grant = enumeration(3, 7, 15);
const offer = struct({
  id, key, label: text(256, 1), grant,
  nonce: optional(refine(text(32), "invite", value => /^[a-zA-Z0-9_-]{32}$/.test(value))),
  expires: optional(integer(1, Number.MAX_SAFE_INTEGER)),
});
export type Offer = Infer<typeof offer>;
const packet = union(
  struct({ kind: literal(1), offers: array(offer, 32) }),
  struct({ kind: literal(2), channel, id, key, grant }),
  struct({ kind: literal(3), channel, bytes: bytes(60000, 1), more: bool }),
  struct({ kind: literal(4), channel }),
  struct({ kind: literal(5), channel, bytes: bytes(60000, 1), more: bool }),
  struct({ kind: literal(6), channel }),
);
export type Packet = Infer<typeof packet>;

export function packetValue(value: Packet) {
  const encoded = encodeValue(packet, value);
  check(encoded instanceof Map);
  return encoded;
}

export function pack(value: Packet) {
  return encodeBytes(packetValue(value));
}

export function unpackPacket(data: Uint8Array) {
  const value = decodeCbor(data);
  check(value.ok);
  return decodeValue(packet, value.value);
}

export function writeRecord(send: (value: Packet) => void, kind: 3 | 5, channel: number, bytes: Uint8Array) {
  check(bytes.length > 0 && bytes.length <= 65559);
  if (bytes.length > 60000) {
    send({ kind, channel, bytes: bytes.subarray(0, 60000), more: true });
    bytes = bytes.subarray(60000);
  }
  send({ kind, channel, bytes, more: false });
}

export function assemble(deliver: (bytes: Uint8Array<ArrayBuffer>) => void) {
  let partial: Uint8Array | undefined;
  return (bytes: Uint8Array, more: boolean) => {
    if (more) {
      check(!partial && bytes.length === 60000);
      partial = bytes;
      return;
    }
    const offset = partial?.length ?? 0;
    check(offset + bytes.length <= 65559);
    const record = new Uint8Array(offset + bytes.length);
    if (partial) record.set(partial);
    partial = undefined;
    record.set(bytes, offset);
    deliver(record);
  };
}
