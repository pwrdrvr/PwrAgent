import fc from "fast-check";
import { expect, it } from "vitest";
import { WireErrorCode, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import {
  applyCollectionDelta, collectionDelta, decodeCbor, decodeCollectionResponse, decodeWireError,
  encodeCbor, encodeWireError, failure, forwardCompatibleArray, Pwf3Codec, resolveId, StringTable,
} from "../index";

const raw = { lane: 4, frameType: 1, flags: 0, streamId: 1 } as const;
const tooLarge = failure(WireErrorCode.ERR_FRAME_TOO_LARGE);

it("accepts arbitrary bytes only as exact canonical encodings", () => {
  fc.assert(fc.property(fc.uint8Array(), (data) => {
    const result = decodeCbor(data);
    if (result.ok) expect(encodeCbor(result.value).equals(data)).toBe(true);
    else expect(result).toEqual(failure());
    const frame = Pwf3Codec.decode(data);
    if (frame.ok) expect(Pwf3Codec.encode(frame.value)).toEqual({ ok: true, value: Buffer.from(data) });
    const wrapped = Buffer.concat([Buffer.from("50574633030100030000000000000000", "hex"), data]);
    wrapped.writeUInt32BE(data.length, 12);
    expect(Pwf3Codec.decode(wrapped).ok).toBe(result.ok);
  }));
});

it("rejects alternate encodings, impossible lengths, bad UTF-8 and excessive nesting", () => {
  for (const hex of [
    "1800", "190018", "1a0000ffff", "1b0000000000000001", "3801", "a202000100", "a201000101",
    "9fff", "bf01ffff", "61ff", "5bffffffffffffffff", "9affffffff", "f97e00", "810001", "81".repeat(65) + "01",
  ]) expect(decodeCbor(Buffer.from(hex, "hex"))).toEqual(failure());
  const fields = new Map<number, DetCbor>([[2, 0xffffffffffffffffn], [1, -1]]);
  expect(encodeCbor(fields).toString("hex")).toBe("a20120021bffffffffffffffff");
  expect(decodeCbor(encodeCbor(fields))).toEqual({ ok: true, value: fields });
});

it("requires positive keys at every map depth while permitting zero values", () => {
  expect(encodeCbor(new Map([[1, 0]])).toString("hex")).toBe("a10100");
  for (const hex of ["a10001", "a101a10001"]) {
    const payload = Buffer.from(hex, "hex");
    expect(decodeCbor(payload)).toEqual(failure());
    expect(Pwf3Codec.encode({ ...raw, lane: 2, payload })).toEqual(failure());
  }
  expect(() => encodeCbor(new Map([[0, 1]]))).toThrow();
});

it("checks all ceilings from a header alone", () => {
  for (const lane of [1, 2, 3, 4, 5]) {
    for (const preAuth of [false, true]) {
      const size = preAuth ? 4080 : lane === 2 || lane === 5 ? 262144 : 65536;
      const header = Buffer.from("50574633030100010000000000000000", "hex");
      header[5] = lane;
      header[11] = lane === 1 || lane === 3 ? 0 : 1;
      header.writeUInt32BE(size, 12);
      expect(Pwf3Codec.decodeHeader(header, { preAuth }).ok).toBe(true);
      header.writeUInt32BE(size + 1, 12);
      expect(Pwf3Codec.decodeHeader(header, { preAuth })).toEqual(tooLarge);
    }
  }
});

it("rejects invalid magic, lanes, stream ids, reserved flags and unknown frame types", () => {
  const header = Buffer.from("50574633030400010000000100000000", "hex");
  for (const [pos, byte] of [[0, 0], [5, 0], [5, 6], [6, 8], [7, 7], [8, 128], [11, 0]]) {
    const copy = Buffer.from(header);
    copy[pos] = byte;
    expect(Pwf3Codec.decode(copy)).toEqual(failure());
  }
  header[4] = 2;
  expect(Pwf3Codec.decode(header)).toEqual(failure(WireErrorCode.ERR_UNSUPPORTED_VERSION));
});

it("bounds compressed output even when declared length lies", () => {
  const options = { zstd: true };
  const frame = { ...raw, flags: 6, route: Buffer.alloc(17), payload: Buffer.alloc(65536 - 17) };
  const encoded = Pwf3Codec.encode(frame, options);
  if (!encoded.ok) throw new Error("encode");
  const bytes = encoded.value;
  expect(Pwf3Codec.decode(bytes)).toEqual(failure());
  const decoded = Pwf3Codec.decode(bytes, options);
  expect(decoded.ok && frame.payload.equals(decoded.value.payload)).toBe(true);
  bytes.writeUInt32BE(65536, 33);
  expect(Pwf3Codec.decode(bytes, options)).toEqual(tooLarge);
  bytes.writeUInt32BE(1, 33);
  expect(Pwf3Codec.decode(bytes, options)).toEqual(failure());
  bytes.fill(0, 37);
  expect(Pwf3Codec.decode(bytes, options)).toEqual(failure());
});

it("matches reconstruction with duplicate rows and refuses index reuse", () => {
  const rows = fc.array(fc.integer({ min: 0, max: 3 }));
  fc.assert(fc.property(rows, rows, (prior, next) => {
    const ops = collectionDelta(prior, next, String);
    expect(applyCollectionDelta(prior, ops)).toEqual({ ok: true, value: next });
  }));
  const keep = (prior_idx: number) => ({ kind: "Keep" as const, prior_idx });
  for (const i of [-1, 0.5, 1, 65536, NaN]) expect(applyCollectionDelta([1], [keep(i)])).toEqual(failure());
  expect(applyCollectionDelta([1], [keep(0), keep(0)])).toEqual(failure());
});

it("admits the exact item budget in a single pass with cursor and baseline intact", () => {
  const metadata = () => ({
    collection_rev: Buffer.alloc(32), range_rev: Buffer.alloc(32), resume_seq: 1n,
    next_cursor: Buffer.alloc(64), baseline_token: Buffer.alloc(16), string_table: ["abc"],
  });
  const size = 252 * 1024 - 5;
  function* items() {
    yield Buffer.alloc(size);
    yield 0;
    throw new Error("read past overflow");
  }
  const page = Pwf3Codec.encodeCollectionPage(items(), metadata);
  if (!page.ok) throw new Error("page");
  expect(page.value.count).toBe(1);
  expect(page.value.bytes.length + 16).toBeLessThanOrEqual(262144);
  expect(decodeCollectionResponse(page.value.bytes)).toMatchObject({ ok: true, value: metadata() });
  expect(Pwf3Codec.encodeCollectionPage([Buffer.alloc(size + 1)], metadata))
    .toEqual(failure(WireErrorCode.ERR_ITEM_TOO_LARGE));
});

it("resolves per-frame IDs and skips only unknown variants", () => {
  const ids = new StringTable();
  expect(["a", "b", "a"].map((id) => ids.intern(id))).toEqual([0, 1, 0]);
  expect(resolveId(ids.entries(), 1)).toBe("b");
  expect(() => resolveId([], 0)).toThrow();
  const variants = new Map([[1, (map: ReadonlyMap<number, DetCbor>) => map.get(2)]]);
  const known = new Map([[1, 1], [2, 9]]);
  expect(forwardCompatibleArray([known, new Map([[1, 42]])], variants)).toEqual({ ok: true, value: [9] });
  expect(forwardCompatibleArray([new Map([[1, 1]])], variants)).toEqual(failure());
});

it("validates retry hints and diagnostic byte length", () => {
  const error = { code: WireErrorCode.ERR_RATE_LIMITED, retryable: true, retry_after_ms: 5, message: "é".repeat(128) };
  expect(decodeWireError(encodeWireError(error))).toEqual({ ok: true, value: error });
  expect(() => encodeWireError({ ...error, message: error.message + "a" })).toThrow();
  expect(decodeWireError(Buffer.from("a20119050602f4", "hex"))).toEqual(failure());
});

it("requires canonical lengths for every generated string and rejects truncated bodies", () => {
  fc.assert(fc.property(fc.uint8Array({ maxLength: 23 }), (data) => {
    const canonical = encodeCbor(data);
    expect(decodeCbor(canonical.subarray(0, -1))).toEqual(failure());
    expect(decodeCbor(Buffer.from([0x58, data.length, ...data]))).toEqual(failure());
    const result = Pwf3Codec.encode({ ...raw, payload: data });
    if (!result.ok) throw new Error("encode");
    expect(Pwf3Codec.decode(result.value.subarray(0, -1))).toEqual(failure());
  }));
});

it("bounds page metadata and encodes one row per admission", () => {
  const metadata = {
    collection_rev: Buffer.alloc(32), range_rev: Buffer.alloc(32), resume_seq: 1n,
    baseline_token: Buffer.alloc(16),
  };
  let visits = 0;
  function* rows() {
    for (let i = 0; i < 201; i++) {
      visits++;
      yield i;
    }
  }
  const page = Pwf3Codec.encodeCollectionPage(rows(), () => metadata, 200);
  if (!page.ok) throw new Error("page");
  expect(visits).toBe(200);
  expect(decodeCollectionResponse(page.value.bytes)).toMatchObject({
    ok: true, value: { kind: "Page", items: Array.from({ length: 200 }, (_, i) => i) },
  });
  expect(Pwf3Codec.encodeCollectionPage([], () => ({ ...metadata, string_table: ["x".repeat(4096)] })))
    .toEqual(tooLarge);
});

it("rejects sparse baseline references and duplicate table entries", () => {
  expect(applyCollectionDelta(new Array<number>(1), [{ kind: "Keep", prior_idx: 0 }])).toEqual(failure());
  const result = Pwf3Codec.encodeCollectionPage([], () => ({
    collection_rev: Buffer.alloc(32), range_rev: Buffer.alloc(32), resume_seq: 0n,
    baseline_token: Buffer.alloc(16), string_table: ["dup", "dup"],
  }));
  expect(result).toEqual(failure(WireErrorCode.ERR_INVALID_REQUEST));
});

const pageMetadata = (count: number) => ({
  collection_rev: Buffer.alloc(32), range_rev: Buffer.alloc(32), resume_seq: 1n,
  baseline_token: Buffer.alloc(16), next_cursor: Buffer.of(count),
});

it("caps complete pre-auth messages at 4096 bytes in both directions", () => {
  for (const size of [4080, 4081, 4096]) {
    const frame = { ...raw, payload: Buffer.alloc(size) };
    const wire = Pwf3Codec.encode(frame);
    if (!wire.ok) throw new Error("encode");
    const options = { preAuth: true };
    const expected = wire.value.length <= 4096;
    expect(Pwf3Codec.encode(frame, options).ok).toBe(expected);
    expect(Pwf3Codec.decode(wire.value, options).ok).toBe(expected);
  }
});

it("keeps the same admitted prefix on either side of the CBOR size cap", () => {
  for (const size of [262139, 262144, 262145]) {
    const row = Buffer.alloc(size);
    const result = Pwf3Codec.encodeCollectionPage([1, row], pageMetadata);
    if (!result.ok) throw new Error("lost admitted prefix");
    expect(decodeCollectionResponse(result.value.bytes)).toMatchObject({
      ok: true, value: { items: [1], next_cursor: Buffer.of(1) },
    });
    expect(Pwf3Codec.encodeCollectionPage([row], pageMetadata))
      .toEqual(failure(WireErrorCode.ERR_ITEM_TOO_LARGE));
  }
});

it("accounts for both enclosing levels when round-tripping nested page rows", () => {
  fc.assert(fc.property(fc.integer({ min: 60, max: 65 }), (depth) => {
    let row: DetCbor = 0;
    for (let i = 0; i < depth; i++) row = [row];
    const result = Pwf3Codec.encodeCollectionPage([row], pageMetadata);
    if (depth + 2 > 64) {
      expect(result).toEqual(failure(WireErrorCode.ERR_INVALID_REQUEST));
      return;
    }
    if (!result.ok) throw new Error("valid depth");
    expect(decodeCollectionResponse(result.value.bytes)).toMatchObject({ ok: true, value: { items: [row] } });
    expect(Pwf3Codec.encode({ ...raw, lane: 2, payload: result.value.bytes }).ok).toBe(true);
  }), { examples: [[62], [63]], numRuns: 10 });
});

it("rejects invalid items even after admitting valid rows", () => {
  for (const item of [0.5, "\ud800", new Map([[-1, 0]])]) {
    for (const rows of [[item], [1, item]]) {
      expect(Pwf3Codec.encodeCollectionPage(rows, pageMetadata)).toEqual(failure(WireErrorCode.ERR_INVALID_REQUEST));
    }
  }
});

it("stops reading IDs when the table alone exhausts metadata headroom", () => {
  let reads = 0;
  const table = Array.from({ length: 200 }, (_, i) => String(i).padStart(256, "x"));
  const ids = new Proxy(table, {
    get(target, key) {
      if (typeof key === "string" && /^\d+$/.test(key)) reads++;
      return Reflect.get(target, key);
    },
  });
  const result = Pwf3Codec.encodeCollectionPage([1], () => ({ ...pageMetadata(1), string_table: ids }));
  expect(result).toEqual(tooLarge);
  expect(reads).toBeLessThanOrEqual(16);
});

it("reports metadata overflow consistently above the standalone CBOR limit", () => {
  const result = Pwf3Codec.encodeCollectionPage([1], () => ({
    ...pageMetadata(1), string_table: ["x".repeat(262144)],
  }));
  expect(result).toEqual(tooLarge);
});

it("validates structured frames without slicing each embedded byte string", () => {
  const payload = encodeCbor(Array.from({ length: 100 }, () => new Map([[1, Buffer.of(42)]])));
  let slices = 0;
  const original = payload.subarray.bind(payload);
  payload.subarray = (start, end) => {
    slices++;
    return original(start, end);
  };
  expect(Pwf3Codec.encode({ ...raw, lane: 2, payload }).ok).toBe(true);
  expect(slices).toBe(0);
});

it("accepts the last available metadata byte and rejects the next one", () => {
  const page = (length: number) => Pwf3Codec.encodeCollectionPage([], () => ({
    ...pageMetadata(0), string_table: ["x".repeat(length)],
  }));
  const sample = page(256);
  if (!sample.ok) throw new Error("sample page");
  // Both strings have a two-byte length argument. Only their content grows.
  const capacity = 256 + 4096 - 16 - sample.value.bytes.length;
  const full = page(capacity);
  if (!full.ok) throw new Error("exact metadata budget");
  expect(full.value.bytes.length + 16).toBe(4096);
  expect(decodeCollectionResponse(full.value.bytes).ok).toBe(true);
  expect(page(capacity + 1)).toEqual(tooLarge);
});

it("checks nested values even when the frame discards the decoded tree", () => {
  for (const hex of ["81a10161ff", "81a201000100", "a101811800", "a18001", "818141"]) {
    const payload = Buffer.from(hex, "hex");
    expect(Pwf3Codec.encode({ ...raw, lane: 2, payload })).toEqual(failure());
  }
});

it.each([1, 2])("rejects pre-freeze HELLO flight %i in both codec directions", frameType => {
  const payload = encodeCbor(new Map<number, DetCbor>([
    [1, 3], [2, "peer"], [3, Buffer.alloc(32)], [4, 0xa8], [5, new Map()], [6, 1], [7, Buffer.alloc(64)],
  ]));
  const frame = { lane: 1 as const, streamId: 0, flags: 0, frameType, payload };
  const error = failure(WireErrorCode.ERR_UNSUPPORTED_VERSION);
  expect(Pwf3Codec.encode(frame)).toEqual(error);
  const wire = Pwf3Codec.encode({ ...frame, frameType: 3 });
  if (!wire.ok) throw new Error("missing test frame");
  wire.value[7] = frameType;
  expect(Pwf3Codec.decode(wire.value)).toEqual(error);
});
