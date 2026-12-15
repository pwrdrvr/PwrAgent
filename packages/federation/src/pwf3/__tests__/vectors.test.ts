/// <reference types="vite/client" />
import { createPublicKey, verify } from "node:crypto";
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
  Control: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
  InteractiveRpc: [1, 2, 3, 4, 5],
  EventStream: [1, 2, 3, 4, 5],
  RealtimeIo: [1, 2, 3, 4, 5],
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
  expect(decodeWireError(fixture("2").subarray(16)).ok).toBe(false);
  expect(decodeCollectionResponse(fixture("6").subarray(16)).ok).toBe(false);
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

it("rebuilds transcript, associated data, signature input and SAS", () => {
  const pk = Buffer.from("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a", "hex");
  const host = Buffer.from("\0\x0cpeer-host-01");
  const transcript = Buffer.concat([
    Buffer.from("PWF3-transcript-v3\0\x03"), Buffer.alloc(32, 17), Buffer.alloc(32, 51),
    Buffer.from("000000000000001f", "hex"), Buffer.alloc(32, 34), Buffer.alloc(32, 68),
    Buffer.from("000000000000000f", "hex"),
  ]);
  expect(revision(transcript)).toEqual(fixture("7.hash"));
  const key = createPublicKey({
    key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), pk]), type: "spki", format: "der",
  });
  const message = Buffer.concat([Buffer.from("PWF3-handshake-server-v3\0"), revision(transcript)]);
  expect(verify(null, message, key, fixture("7.signature"))).toBe(true);
  const ad = Buffer.concat([
    Buffer.from("PWF3-cpace-ad-host-v3\0"), host, Buffer.from("\0\nMac Studio"), pk, Buffer.alloc(7), Buffer.of(63),
  ]);
  expect(ad).toEqual(fixture("8"));
  expect(revision(ad)).toEqual(fixture("8.hash"));
  const sas = revision(Buffer.concat([
    Buffer.from("PWF3-pair-sas-v3\0\x03"), host, Buffer.from("\0\x0epeer-viewer-01"),
    pk, Buffer.alloc(32, 85), Buffer.alloc(32, 119), Buffer.alloc(32, 102), Buffer.alloc(7), Buffer.of(15),
  ]));
  expect(sas).toEqual(fixture("9"));
  expect(sas.readUInt32BE() % 1000000).toBe(560607);
});
