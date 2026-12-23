import { constants, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import {
  PWF3_CORE_FEATURE_MASK, PWF3_HEADER_BYTES, PWF3_MAGIC, PWF3_PRE_AUTH_BYTES, PWF3_VERSION,
  Pwf3Flag, Pwf3FrameType, Pwf3Lane, WireErrorCode, wireRetryable,
  type DetCbor, type Pwf3IpcResult, type WireError,
} from "@pwragent/shared/contracts/pwf3";
import { CORE_NATIVE, hello, sessionRole } from "@pwragent/shared/contracts/pwf3-registry";
import { decodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { check, decodeCbor, encodeCbor, failure, isCanonicalCbor } from "./cbor";
import { encodeCollectionPage } from "./budget-encoder";

const lanes = {
  1: [65536, Pwf3FrameType.Control],
  2: [262144, Pwf3FrameType.InteractiveRpc],
  3: [65536, Pwf3FrameType.EventStream],
  4: [65536, Pwf3FrameType.RealtimeIo],
  5: [262144, Pwf3FrameType.BulkBlob],
} as const satisfies Record<Pwf3Lane, [number, Record<string, number>]>;

export const PWF3_ZSTD_MIN_PAYLOAD_BYTES = 256;

const compressibleLanes = new Set<Pwf3Lane>([
  Pwf3Lane.InteractiveRpc,
  Pwf3Lane.EventStream,
  Pwf3Lane.BulkBlob,
]);

export interface Pwf3CodecOptions {
  preAuth?: boolean;
  zstd?: boolean;
  /** Enable adaptive outbound ZSTD compression on eligible post-auth lanes. */
  compress?: boolean;
}

interface Fields {
  lane: Pwf3Lane;
  flags: number;
  frameType: number;
  streamId: number;
}

export interface Pwf3Frame extends Fields {
  route?: Uint8Array;
  payload: Uint8Array;
}

function limit(lane: Pwf3Lane, options: Pwf3CodecOptions) {
  return options.preAuth ? PWF3_PRE_AUTH_BYTES - PWF3_HEADER_BYTES : lanes[lane][0];
}

function uint(n: number, max: number) {
  return Number.isInteger(n) && n >= 0 && n <= max;
}

function isHandshakeControl(lane: Pwf3Lane, frameType: number) {
  const { HELLO, HELLO_ACK, SESSION_ROLE } = Pwf3FrameType.Control;
  return lane === Pwf3Lane.Control
    && (frameType === HELLO || frameType === HELLO_ACK || frameType === SESSION_ROLE);
}

function valid({ lane, flags, frameType, streamId }: Fields, options: Pwf3CodecOptions) {
  return uint(lane, 5) && lane > 0 && uint(flags, 7)
    && (!(flags & Pwf3Flag.COMPRESSED_ZSTD) || (Boolean(options.zstd) && !options.preAuth && !isHandshakeControl(lane, frameType)))
    && Object.values<number>(lanes[lane][1]).includes(frameType)
    && uint(streamId, 0x7fffffff)
    && (lane === Pwf3Lane.Control || lane === Pwf3Lane.EventStream) === (streamId === 0);
}

function decodeHeader(bytes: Uint8Array, options: Pwf3CodecOptions = {}): Pwf3IpcResult<Fields & { payloadLen: number }> {
  if (bytes.length < PWF3_HEADER_BYTES) return failure();
  const view = new DataView(bytes.buffer, bytes.byteOffset, PWF3_HEADER_BYTES);
  if (view.getUint32(0) !== PWF3_MAGIC) return failure();
  if (bytes[4] !== PWF3_VERSION) return failure(WireErrorCode.ERR_UNSUPPORTED_VERSION);
  const value = {
    lane: bytes[5] as Pwf3Lane, flags: bytes[6], frameType: bytes[7],
    streamId: view.getUint32(8), payloadLen: view.getUint32(12),
  };
  if (!valid(value, options)) return failure();
  if (value.payloadLen > limit(value.lane, options)) return failure(WireErrorCode.ERR_FRAME_TOO_LARGE);
  return { ok: true, value };
}

function controlError(type: number, payload: Uint8Array) {
  const { HELLO, HELLO_ACK, SESSION_ROLE } = Pwf3FrameType.Control;
  if (type !== HELLO && type !== HELLO_ACK && type !== SESSION_ROLE) return;
  const decoded = decodeCbor(payload);
  if (!decoded.ok) return WireErrorCode.ERR_PROTOCOL_VIOLATION;
  const value = decoded.value;
  try {
    if (type === SESSION_ROLE) decodeValue(sessionRole, value);
    else {
      const bits = value instanceof Map ? value.get(4) : undefined;
      if ((typeof bits === "number" || typeof bits === "bigint") && !(BigInt(bits) & CORE_NATIVE)) {
        return WireErrorCode.ERR_UNSUPPORTED_VERSION;
      }
      const message = decodeValue(hello, value);
      if (type === HELLO_ACK && (message.features & ~PWF3_CORE_FEATURE_MASK)) return WireErrorCode.ERR_PROTOCOL_VIOLATION;
    }
  } catch {
    return WireErrorCode.ERR_PROTOCOL_VIOLATION;
  }
}

function decode(bytes: Uint8Array, options: Pwf3CodecOptions = {}): Pwf3IpcResult<Pwf3Frame> {
  const header = decodeHeader(bytes, options);
  if (!header.ok) return header;
  const { payloadLen, ...fields } = header.value;
  if (bytes.length !== PWF3_HEADER_BYTES + payloadLen) return failure();
  const routeLen = fields.flags & Pwf3Flag.HAS_ROUTE_HOP ? 17 : 0;
  if (payloadLen < routeLen) return failure();
  const start = PWF3_HEADER_BYTES + routeLen;
  let payload = bytes.subarray(start);
  if (fields.flags & Pwf3Flag.COMPRESSED_ZSTD) {
    if (payload.length <= 4) return failure();
    const size = new DataView(payload.buffer, payload.byteOffset, 4).getUint32(0);
    const ceiling = limit(fields.lane, options);
    if (size + routeLen > ceiling) return failure(WireErrorCode.ERR_FRAME_TOO_LARGE);
    try {
      payload = zstdDecompressSync(payload.subarray(4), {
        maxOutputLength: Math.max(1, size),
        rejectGarbageAfterEnd: true,
        params: { [constants.ZSTD_d_windowLogMax]: Math.ceil(Math.log2(ceiling)) },
      });
    } catch {
      return failure();
    }
    if (payload.length !== size) return failure();
  }
  if (fields.lane <= 3 && !isCanonicalCbor(payload)) return failure();
  const error = fields.lane === 1 && controlError(fields.frameType, payload);
  if (error) return failure(error);
  const route = routeLen ? { route: bytes.subarray(PWF3_HEADER_BYTES, start) } : {};
  return { ok: true, value: { ...fields, ...route, payload } };
}

function encode(frame: Pwf3Frame, options: Pwf3CodecOptions = {}): Pwf3IpcResult<Buffer> {
  const { lane, flags, frameType, streamId, route, payload } = frame;
  if (!valid(frame, options)) return failure();
  const routeLen = flags & Pwf3Flag.HAS_ROUTE_HOP ? 17 : 0;
  if ((route?.length ?? 0) !== routeLen) return failure();
  const ceiling = limit(lane, options);
  if (payload.length + routeLen > ceiling) return failure(WireErrorCode.ERR_FRAME_TOO_LARGE);
  if (lane <= 3 && !isCanonicalCbor(payload)) return failure();
  const error = lane === 1 && controlError(frameType, payload);
  if (error) return failure(error);
  const windowLog = Math.ceil(Math.log2(ceiling));
  let wireFlags = flags;
  let body: Uint8Array = payload;
  if (flags & Pwf3Flag.COMPRESSED_ZSTD) {
    body = zstdCompressSync(payload, { params: { [constants.ZSTD_c_windowLog]: windowLog } });
  } else if (
    options.compress
    && options.zstd
    && !options.preAuth
    && compressibleLanes.has(lane)
    && payload.length >= PWF3_ZSTD_MIN_PAYLOAD_BYTES
  ) {
    const compressedBody = zstdCompressSync(payload, { params: { [constants.ZSTD_c_windowLog]: windowLog } });
    if (compressedBody.length + 4 < payload.length && routeLen + 4 + compressedBody.length <= ceiling) {
      wireFlags = flags | Pwf3Flag.COMPRESSED_ZSTD;
      body = compressedBody;
    }
  }
  const compressed = (wireFlags & Pwf3Flag.COMPRESSED_ZSTD) !== 0;
  const length = routeLen + (compressed ? 4 : 0) + body.length;
  if (length > ceiling) return failure(WireErrorCode.ERR_FRAME_TOO_LARGE);
  const value = Buffer.alloc(PWF3_HEADER_BYTES + length);
  value.writeUInt32BE(PWF3_MAGIC);
  value.set([PWF3_VERSION, lane, wireFlags, frameType], 4);
  value.writeUInt32BE(streamId, 8);
  value.writeUInt32BE(length, 12);
  if (route) value.set(route, PWF3_HEADER_BYTES);
  if (compressed) value.writeUInt32BE(payload.length, PWF3_HEADER_BYTES + routeLen);
  value.set(body, value.length - body.length);
  return { ok: true, value };
}

export const Pwf3Codec = { decodeHeader, decode, encode, encodeCollectionPage };

export function decodeWireError(bytes: Uint8Array): Pwf3IpcResult<WireError> {
  const decoded = decodeCbor(bytes);
  if (!decoded.ok) return decoded;
  const map = decoded.value;
  if (!(map instanceof Map)) return failure();
  const code: WireErrorCode = map.get(1);
  if (!uint(code, 65535) || !Object.hasOwn(wireRetryable, code)
    || map.get(2) !== wireRetryable[code]) return failure();
  const error: WireError = { code, retryable: wireRetryable[code] };
  if (map.has(3) && (!error.retryable || !uint(map.get(3), 0xffffffff))) return failure();
  if (map.has(4) && !uint(map.get(4), 65535)) return failure();
  if (map.has(5) && (typeof map.get(5) !== "string" || Buffer.byteLength(map.get(5)) > 256)) return failure();
  return { ok: true, value: {
    ...error,
    ...(map.has(3) && { retry_after_ms: map.get(3) }),
    ...(map.has(4) && { detail_code: map.get(4) }),
    ...(map.has(5) && { message: map.get(5) }),
  } };
}

export function encodeWireError(error: WireError) {
  const fields = new Map<number, DetCbor>([[1, error.code], [2, error.retryable]]);
  if (error.retry_after_ms !== undefined) fields.set(3, error.retry_after_ms);
  if (error.detail_code !== undefined) fields.set(4, error.detail_code);
  if (error.message !== undefined) fields.set(5, error.message);
  const bytes = encodeCbor(fields);
  check(decodeWireError(bytes).ok);
  return bytes;
}
