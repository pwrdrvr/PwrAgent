/// <reference types="vite/client" />
import { expect, it } from "vitest";
import {
  Pwf3FrameType, Pwf3Lane, WireErrorCode, wireRetryable,
} from "@pwragent/shared/contracts/pwf3";
import vectors from "../../../test-vectors/pwf3-vectors.hex?raw";
import {
  decodeCbor, decodeCollectionResponse, decodeWireError, encodeCbor,
  encodeWireError, Pwf3Codec, responseTags, revision,
} from "../index";

// Adding a frame type requires explicit coverage even before the fixture runs.
const frameCases = {
  Control: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
  InteractiveRpc: [1, 2, 3, 4, 5],
  EventStream: [1, 2, 3, 4, 5],
  RealtimeIo: [1, 2, 3, 4, 5, 6, 7],
  BulkBlob: [1, 2, 3, 4, 5],
} satisfies Record<keyof typeof Pwf3FrameType, number[]>;

const entries = new Map(vectors.trim().split("\n").map((line) => {
  const [key, hex] = line.split(" ");
  return [key, Buffer.from(hex, "hex")] as const;
}));

function fixture(key: string) {
  const data = entries.get(key);
  if (!data) throw new Error(key);
  return data;
}

it("round trips each lane and type and every RFC frame", () => {
  const frames = ["1", "2", "3", "4", "5", "6"];
  for (const name of Object.keys(Pwf3Lane) as (keyof typeof Pwf3Lane)[]) {
    expect(Object.values(Pwf3FrameType[name])).toEqual(frameCases[name]);
    for (const type of frameCases[name]) {
      frames.push(`frame.${Pwf3Lane[name]}.${type}`);
    }
  }
  for (const key of frames) {
    const bytes = fixture(key);
    const decoded = Pwf3Codec.decode(bytes);
    if (!decoded.ok) throw new Error(key);
    expect(Pwf3Codec.encode(decoded.value)).toEqual({ ok: true, value: bytes });
    if (decoded.value.lane <= 3) {
      const cbor = decodeCbor(decoded.value.payload);
      if (!cbor.ok) throw new Error(key);
      expect(encodeCbor(cbor.value)).toEqual(decoded.value.payload);
    }
    for (let n = 0; n < bytes.length; n++) expect(Pwf3Codec.decode(bytes.subarray(0, n)).ok).toBe(false);
  }
  expect(decodeWireError(fixture("2").subarray(16))).toEqual({
    ok: true, value: { code: WireErrorCode.ERR_ITEM_TOO_LARGE, retryable: false, message: "budget" },
  });
});

it("covers the complete typed registries", () => {
  for (const code of Object.values(WireErrorCode)) {
    const error = { code, retryable: wireRetryable[code] };
    const data = fixture(`error.${code}`);
    expect(encodeWireError(error)).toEqual(data);
    expect(decodeWireError(data)).toEqual({ ok: true, value: error });
  }
  for (const [kind, tag] of Object.entries(responseTags)) {
    const data = fixture(`response.${tag}`);
    expect(decodeCollectionResponse(data)).toMatchObject({ ok: true, value: { kind } });
  }
});

it("matches the collection revision in RFC frame 6", () => {
  const payload = decodeCbor(fixture("6").subarray(16));
  if (!payload.ok || !(payload.value instanceof Map)) throw new Error("missing RPC_OK envelope");
  expect([...payload.value.keys()]).toEqual([1]);
  expect(decodeCollectionResponse(encodeCbor(payload.value.get(1)))).toEqual({
    ok: true,
    value: { kind: "Unchanged", collection_rev: revision(Buffer.from("pwf3-page-0")), resume_seq: 0n },
  });
});
