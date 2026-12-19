/**
 * The small part of the D-Bus wire protocol that asking the desktop portal
 * to open a link needs: message marshalling, the session-bus address and the
 * `EXTERNAL` authentication handshake.
 *
 * `gdbus call` cannot be used to learn the portal's answer. The portal sends
 * its `Response` signal only to the connection that made the request, and
 * drops the request when that connection closes, which `gdbus call` does as
 * soon as the method returns. PwrAgent therefore keeps its own connection
 * open until the answer arrives. Every message is encoded little-endian;
 * either byte order is decoded.
 *
 * Specification: https://dbus.freedesktop.org/doc/dbus-specification.html
 */

export interface DBusVariant {
  readonly signature: string;
  readonly value: DBusValue;
}

/**
 * A decoded value. Strings carry `s`, `o` and `g`; 64-bit integers are
 * bigints; arrays and structs are arrays; a dict entry is a `[key, value]`
 * pair inside its array.
 */
export type DBusValue = boolean | number | bigint | string | DBusVariant | readonly DBusValue[];

export const DBUS_MESSAGE_TYPE = {
  methodCall: 1,
  methodReturn: 2,
  error: 3,
  signal: 4,
} as const;

export type DBusMessageType = (typeof DBUS_MESSAGE_TYPE)[keyof typeof DBUS_MESSAGE_TYPE];

export interface DBusMessage {
  type: DBusMessageType;
  flags: number;
  serial: number;
  path?: string;
  interface?: string;
  member?: string;
  errorName?: string;
  replySerial?: number;
  destination?: string;
  sender?: string;
  /** The body's signature; empty for no body. */
  signature: string;
  body: readonly DBusValue[];
}

/** The specification's limit on one message. */
const MAX_MESSAGE_BYTES = 128 * 1024 * 1024;
/** Containers nest at most 32 arrays and 32 structs deep. */
const MAX_NESTING = 64;

const HEADER_FIELDS = [
  { code: 1, key: "path", signature: "o" },
  { code: 2, key: "interface", signature: "s" },
  { code: 3, key: "member", signature: "s" },
  { code: 4, key: "errorName", signature: "s" },
  { code: 5, key: "replySerial", signature: "u" },
  { code: 6, key: "destination", signature: "s" },
  { code: 7, key: "sender", signature: "s" },
  { code: 8, key: "signature", signature: "g" },
] as const;

export class DBusWireError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DBusWireError";
  }
}

/** Splits a signature into its complete types. */
export function splitSignature(signature: string): string[] {
  const types: string[] = [];
  let index = 0;
  while (index < signature.length) {
    const end = completeTypeEnd(signature, index, 0);
    types.push(signature.slice(index, end));
    index = end;
  }
  return types;
}

function completeTypeEnd(signature: string, start: number, depth: number): number {
  if (depth > MAX_NESTING) throw new DBusWireError("signature nests too deeply");
  const code = signature[start];
  if (code === undefined) throw new DBusWireError(`incomplete signature "${signature}"`);
  if ("ybnqiuxtdhsogv".includes(code)) return start + 1;
  if (code === "a") return completeTypeEnd(signature, start + 1, depth + 1);
  if (code === "(") {
    let index = start + 1;
    if (signature[index] === ")") throw new DBusWireError("empty struct in signature");
    while (signature[index] !== ")") index = completeTypeEnd(signature, index, depth + 1);
    return index + 1;
  }
  if (code === "{") {
    if (start === 0 || signature[start - 1] !== "a") {
      throw new DBusWireError("dict entry outside an array");
    }
    const key = signature[start + 1];
    if (key === undefined || !"ybnqiuxtdhsog".includes(key)) {
      throw new DBusWireError("dict key is not a basic type");
    }
    const valueEnd = completeTypeEnd(signature, start + 2, depth + 1);
    if (signature[valueEnd] !== "}") throw new DBusWireError("dict entry holds more than two types");
    return valueEnd + 1;
  }
  throw new DBusWireError(`unknown type code "${code}"`);
}

function alignment(type: string): number {
  switch (type[0]) {
    case "y":
    case "g":
    case "v":
      return 1;
    case "n":
    case "q":
      return 2;
    case "x":
    case "t":
    case "d":
    case "(":
    case "{":
      return 8;
    default:
      return 4;
  }
}

class WireWriter {
  private buffer = Buffer.alloc(256);
  length = 0;

  bytes(): Buffer {
    return this.buffer.subarray(0, this.length);
  }

  /**
   * Makes room for `count` bytes and returns where they start. It can
   * replace `buffer`, so read `this.buffer` only after calling it.
   */
  private reserve(count: number): number {
    const offset = this.length;
    if (offset + count > this.buffer.length) {
      const grown = Buffer.alloc(Math.max(this.buffer.length * 2, offset + count));
      this.buffer.copy(grown, 0, 0, offset);
      this.buffer = grown;
    }
    this.length += count;
    return offset;
  }

  align(boundary: number): void {
    const padding = (boundary - (this.length % boundary)) % boundary;
    const offset = this.reserve(padding);
    this.buffer.fill(0, offset, this.length);
  }

  byte(value: number): void {
    const offset = this.reserve(1);
    this.buffer.writeUInt8(value, offset);
  }

  uint32(value: number): void {
    this.align(4);
    const offset = this.reserve(4);
    this.buffer.writeUInt32LE(value, offset);
  }

  setUint32(offset: number, value: number): void {
    this.buffer.writeUInt32LE(value, offset);
  }

  raw(bytes: Uint8Array): void {
    const offset = this.reserve(bytes.length);
    this.buffer.set(bytes, offset);
  }

  write(type: string, value: DBusValue): void {
    switch (type[0]) {
      case "y":
        this.byte(expectInteger(value, type, 0, 0xff));
        return;
      case "b":
        if (typeof value !== "boolean") throw mismatch(type, value);
        this.uint32(value ? 1 : 0);
        return;
      case "n":
      case "q": {
        const signed = type === "n";
        const integer = expectInteger(value, type, signed ? -0x8000 : 0, signed ? 0x7fff : 0xffff);
        this.align(2);
        const offset = this.reserve(2);
        if (signed) this.buffer.writeInt16LE(integer, offset);
        else this.buffer.writeUInt16LE(integer, offset);
        return;
      }
      case "i":
      case "u":
      case "h": {
        const signed = type === "i";
        const integer = expectInteger(value, type, signed ? -0x80000000 : 0, signed ? 0x7fffffff : 0xffffffff);
        this.align(4);
        const offset = this.reserve(4);
        if (signed) this.buffer.writeInt32LE(integer, offset);
        else this.buffer.writeUInt32LE(integer, offset);
        return;
      }
      case "x":
      case "t": {
        if (typeof value !== "bigint") throw mismatch(type, value);
        this.align(8);
        const offset = this.reserve(8);
        if (type === "x") this.buffer.writeBigInt64LE(value, offset);
        else this.buffer.writeBigUInt64LE(value, offset);
        return;
      }
      case "d": {
        if (typeof value !== "number") throw mismatch(type, value);
        this.align(8);
        const offset = this.reserve(8);
        this.buffer.writeDoubleLE(value, offset);
        return;
      }
      case "s":
      case "o": {
        if (typeof value !== "string") throw mismatch(type, value);
        const encoded = encodeText(value);
        this.uint32(encoded.length);
        this.raw(encoded);
        this.byte(0);
        return;
      }
      case "g": {
        if (typeof value !== "string") throw mismatch(type, value);
        const encoded = encodeText(value);
        if (encoded.length > 0xff) throw new DBusWireError("signature longer than 255 bytes");
        this.byte(encoded.length);
        this.raw(encoded);
        this.byte(0);
        return;
      }
      case "v": {
        if (!isVariant(value)) throw mismatch(type, value);
        const [inner, ...rest] = splitSignature(value.signature);
        if (inner === undefined || rest.length > 0) {
          throw new DBusWireError(`variant holds "${value.signature}", not one complete type`);
        }
        this.write("g", value.signature);
        this.write(inner, value.value);
        return;
      }
      case "a": {
        if (!Array.isArray(value)) throw mismatch(type, value);
        const element = type.slice(1);
        this.uint32(0);
        const lengthOffset = this.length - 4;
        this.align(alignment(element));
        const start = this.length;
        for (const item of value as readonly DBusValue[]) this.write(element, item);
        this.setUint32(lengthOffset, this.length - start);
        return;
      }
      case "(":
      case "{": {
        if (!Array.isArray(value)) throw mismatch(type, value);
        const fields = splitSignature(type.slice(1, -1));
        const items = value as readonly DBusValue[];
        if (items.length !== fields.length) throw mismatch(type, value);
        this.align(8);
        fields.forEach((field, index) => this.write(field, items[index]!));
        return;
      }
      default:
        throw new DBusWireError(`cannot encode type "${type}"`);
    }
  }
}

function expectInteger(value: DBusValue, type: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw mismatch(type, value);
  }
  return value;
}

function mismatch(type: string, value: DBusValue): DBusWireError {
  return new DBusWireError(`value ${describeValue(value)} does not fit type "${type}"`);
}

function describeValue(value: DBusValue): string {
  if (Array.isArray(value)) return "array";
  if (isVariant(value)) return "variant";
  return typeof value;
}

function isVariant(value: DBusValue): value is DBusVariant {
  return typeof value === "object" && !Array.isArray(value);
}

function encodeText(value: string): Buffer {
  if (value.includes("\0")) throw new DBusWireError("D-Bus strings cannot contain NUL");
  return Buffer.from(value, "utf8");
}

const textDecoder = new TextDecoder("utf-8", { fatal: true });

class WireReader {
  offset: number;

  constructor(
    private readonly view: DataView,
    private readonly littleEndian: boolean,
    offset: number,
    private readonly end: number,
  ) {
    this.offset = offset;
  }

  private take(count: number): number {
    const at = this.offset;
    if (at + count > this.end) throw new DBusWireError("message ends inside a value");
    this.offset += count;
    return at;
  }

  align(boundary: number): void {
    const padding = (boundary - (this.offset % boundary)) % boundary;
    this.take(padding);
  }

  uint32(): number {
    this.align(4);
    return this.view.getUint32(this.take(4), this.littleEndian);
  }

  private text(length: number): string {
    const at = this.take(length + 1);
    if (this.view.getUint8(at + length) !== 0) throw new DBusWireError("string is not NUL-terminated");
    const bytes = new Uint8Array(this.view.buffer, this.view.byteOffset + at, length);
    try {
      return textDecoder.decode(bytes);
    } catch {
      throw new DBusWireError("string is not valid UTF-8");
    }
  }

  read(type: string, depth = 0): DBusValue {
    if (depth > MAX_NESTING) throw new DBusWireError("value nests too deeply");
    switch (type[0]) {
      case "y":
        return this.view.getUint8(this.take(1));
      case "b": {
        const value = this.uint32();
        if (value > 1) throw new DBusWireError("boolean is neither 0 nor 1");
        return value === 1;
      }
      case "n":
        this.align(2);
        return this.view.getInt16(this.take(2), this.littleEndian);
      case "q":
        this.align(2);
        return this.view.getUint16(this.take(2), this.littleEndian);
      case "i":
        this.align(4);
        return this.view.getInt32(this.take(4), this.littleEndian);
      case "u":
      case "h":
        return this.uint32();
      case "x":
        this.align(8);
        return this.view.getBigInt64(this.take(8), this.littleEndian);
      case "t":
        this.align(8);
        return this.view.getBigUint64(this.take(8), this.littleEndian);
      case "d":
        this.align(8);
        return this.view.getFloat64(this.take(8), this.littleEndian);
      case "s":
      case "o":
        return this.text(this.uint32());
      case "g":
        return this.text(this.view.getUint8(this.take(1)));
      case "v": {
        const signature = this.read("g") as string;
        const [inner, ...rest] = splitSignature(signature);
        if (inner === undefined || rest.length > 0) {
          throw new DBusWireError(`variant holds "${signature}", not one complete type`);
        }
        return { signature, value: this.read(inner, depth + 1) };
      }
      case "a": {
        const length = this.uint32();
        const element = type.slice(1);
        this.align(alignment(element));
        const end = this.offset + length;
        if (end > this.end) throw new DBusWireError("array runs past the message");
        const items: DBusValue[] = [];
        while (this.offset < end) items.push(this.read(element, depth + 1));
        if (this.offset !== end) throw new DBusWireError("array length splits an element");
        return items;
      }
      case "(":
      case "{":
        this.align(8);
        return splitSignature(type.slice(1, -1)).map((field) => this.read(field, depth + 1));
      default:
        throw new DBusWireError(`cannot decode type "${type}"`);
    }
  }
}

/** Encodes a message little-endian, with its header fields in code order. */
export function encodeMessage(message: DBusMessage): Buffer {
  const body = new WireWriter();
  const bodyTypes = splitSignature(message.signature);
  if (bodyTypes.length !== message.body.length) {
    throw new DBusWireError(`body has ${message.body.length} values for signature "${message.signature}"`);
  }
  bodyTypes.forEach((type, index) => body.write(type, message.body[index]!));

  const fields: DBusValue[] = [];
  for (const field of HEADER_FIELDS) {
    const value = message[field.key];
    if (value === undefined || (field.key === "signature" && value === "")) continue;
    fields.push([field.code, { signature: field.signature, value }]);
  }

  const header = new WireWriter();
  header.byte(0x6c); // "l": little-endian
  header.byte(message.type);
  header.byte(message.flags);
  header.byte(1);
  header.uint32(body.length);
  header.uint32(message.serial);
  header.write("a(yv)", fields);
  header.align(8);
  header.raw(body.bytes());
  return Buffer.from(header.bytes());
}

/**
 * The byte length of the first message in `buffer`, or `undefined` while
 * its fixed header has not fully arrived.
 */
export function messageByteLength(
  buffer: Uint8Array,
  maxMessageBytes = MAX_MESSAGE_BYTES,
): number | undefined {
  if (buffer.length < 16) return undefined;
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const littleEndian = endianness(view);
  const bodyLength = view.getUint32(4, littleEndian);
  const fieldsLength = view.getUint32(12, littleEndian);
  const total = 16 + fieldsLength + ((8 - (fieldsLength % 8)) % 8) + bodyLength;
  if (total > maxMessageBytes) throw new DBusWireError(`message of ${total} bytes is over the ${maxMessageBytes}-byte limit`);
  return total;
}

function endianness(view: DataView): boolean {
  const marker = view.getUint8(0);
  if (marker === 0x6c) return true;
  if (marker === 0x42) return false;
  throw new DBusWireError(`unknown byte-order marker 0x${marker.toString(16)}`);
}

/** Decodes one complete message; `bytes` must hold exactly that message. */
export function decodeMessage(bytes: Uint8Array): DBusMessage {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const littleEndian = endianness(view);
  if (messageByteLength(bytes) !== bytes.length) throw new DBusWireError("message length mismatch");
  const type = view.getUint8(1);
  if (type < 1 || type > 4) throw new DBusWireError(`unknown message type ${type}`);
  if (view.getUint8(3) !== 1) throw new DBusWireError("unsupported protocol version");
  const bodyLength = view.getUint32(4, littleEndian);

  const reader = new WireReader(view, littleEndian, 12, bytes.length - bodyLength);
  const message: DBusMessage = {
    type: type as DBusMessageType,
    flags: view.getUint8(2),
    serial: view.getUint32(8, littleEndian),
    signature: "",
    body: [],
  };
  const fields = reader.read("a(yv)") as [number, DBusVariant][];
  for (const [code, variant] of fields) {
    const field = HEADER_FIELDS.find((candidate) => candidate.code === code);
    // Unknown header fields are allowed and ignored.
    if (!field) continue;
    if (variant.signature !== field.signature) {
      throw new DBusWireError(`header field ${code} has type "${variant.signature}"`);
    }
    (message as unknown as Record<string, DBusValue>)[field.key] = variant.value;
  }
  reader.align(8);
  if (reader.offset !== bytes.length - bodyLength) throw new DBusWireError("header padding mismatch");

  const body = new WireReader(view, littleEndian, reader.offset, bytes.length);
  // Body alignment counts from the body's own start, which is 8-aligned.
  message.body = splitSignature(message.signature).map((bodyType) => body.read(bodyType));
  if (body.offset !== bytes.length) throw new DBusWireError("body is longer than its signature");
  return message;
}

/**
 * Collects stream chunks into whole messages; a message may arrive split
 * across chunks, or several in one.
 *
 * Validate the fixed header before allocating space for the body. Each
 * subsequent fragment goes straight to its final position.
 */
export class DBusMessageFramer {
  private readonly header = Buffer.alloc(16);
  private pending = this.header;
  private filled = 0;

  constructor(private readonly maxMessageBytes = MAX_MESSAGE_BYTES) {}

  push(chunk: Uint8Array): DBusMessage[] {
    const messages: DBusMessage[] = [];
    for (let offset = 0; offset < chunk.length;) {
      const count = Math.min(this.pending.length - this.filled, chunk.length - offset);
      this.pending.set(chunk.subarray(offset, offset + count), this.filled);
      offset += count;
      this.filled += count;
      if (this.filled < this.pending.length) break;
      if (this.pending === this.header) {
        const size = messageByteLength(this.header, this.maxMessageBytes)!;
        if (size > this.header.length) {
          this.pending = Buffer.allocUnsafe(size);
          this.pending.set(this.header);
          continue;
        }
      }
      messages.push(decodeMessage(this.pending));
      this.pending = this.header;
      this.filled = 0;
    }
    return messages;
  }
}

export type DBusSocketAddress = { kind: "path"; path: string } | { kind: "abstract"; name: string };

/**
 * Unix socket addresses from a D-Bus address string, in the order to try.
 * Transports other than `unix:path` and `unix:abstract` are skipped.
 */
export function parseDBusAddresses(address: string): DBusSocketAddress[] {
  const sockets: DBusSocketAddress[] = [];
  for (const entry of address.split(";")) {
    const colon = entry.indexOf(":");
    if (colon < 0 || entry.slice(0, colon) !== "unix") continue;
    const keys = new Map<string, string>();
    for (const pair of entry.slice(colon + 1).split(",")) {
      const equals = pair.indexOf("=");
      if (equals < 0) continue;
      try {
        keys.set(pair.slice(0, equals), decodeURIComponent(pair.slice(equals + 1)));
      } catch {
        // A malformed escape makes this one address unusable.
        keys.clear();
        break;
      }
    }
    const path = keys.get("path");
    const abstract = keys.get("abstract");
    if (path) sockets.push({ kind: "path", path });
    else if (abstract) sockets.push({ kind: "abstract", name: abstract });
  }
  return sockets;
}

/** The session bus sockets for an environment, in the order to try. */
export function sessionBusAddresses(env: NodeJS.ProcessEnv): DBusSocketAddress[] {
  const configured = env.DBUS_SESSION_BUS_ADDRESS;
  if (configured) return parseDBusAddresses(configured);
  // libdbus and GDBus fall back to the systemd user bus.
  return env.XDG_RUNTIME_DIR ? [{ kind: "path", path: `${env.XDG_RUNTIME_DIR}/bus` }] : [];
}

/** The `AUTH EXTERNAL` line, preceded by the NUL byte the handshake opens with. */
export function externalAuthRequest(uid: number): Buffer {
  return Buffer.from(`\0AUTH EXTERNAL ${Buffer.from(String(uid), "ascii").toString("hex")}\r\n`, "ascii");
}
