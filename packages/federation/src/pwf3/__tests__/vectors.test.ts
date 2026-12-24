/// <reference types="vite/client" />
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { canonicalDurableTurnRequest } from "@pwragent/shared/durable-turn-request";
import {
  Pwf3FrameType, Pwf3Lane, WireErrorCode, wireRetryable,
} from "@pwragent/shared/contracts/pwf3";
import { decodeCanonical, encodeCanonical, SchemaError } from "@pwragent/shared/contracts/pwf3-schema";
import { goldenJson, vectors as applicationVectors } from "@pwragent/shared/contracts/pwf3-vectors";
import application from "../../../../shared/src/contracts/pwf3-golden-vectors.json?raw";
import vectors from "../../../test-vectors/pwf3-vectors.hex?raw";
import {
  decodeCbor, decodeCollectionResponse, decodeWireError, encodeCbor,
  encodeWireError, Pwf3Codec, responseTags, revision,
} from "../index";

// Adding a frame type requires explicit coverage even before the fixture runs.
const frameCases = {
  Control: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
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
  const frames = ["1", "2", "3", "4", "5", "6", "6.scalar"];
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
    value: { kind: "Unchanged", collection_rev: revision(Buffer.from("pwf3-page-0")), resume_epoch: 7n, resume_seq: 0n },
  });
});

it("retains the pre-epoch scalar frame for the compatibility codec", () => {
  const payload = decodeCbor(fixture("6.scalar").subarray(16));
  if (!payload.ok || !(payload.value instanceof Map)) throw new Error("missing RPC_OK envelope");
  expect(decodeCollectionResponse(encodeCbor(payload.value.get(1)))).toEqual({
    ok: true,
    value: { kind: "Unchanged", collection_rev: revision(Buffer.from("pwf3-page-0")), resume_seq: 0n },
  });
});

it("keeps the V1 inbox digest when the file vector is staged under another transfer ID", () => {
  const canonical = canonicalDurableTurnRequest("o", {
    clientRequest: { version: 1, createdAt: 1 },
    request: { backend: "codex", threadId: "t", input: [
      { type: "text", text: "Go" },
      { type: "file", name: "notes.txt", mimeType: "text/plain", data: "" },
    ] },
  });
  const expected = revision(Buffer.from(canonical));
  for (const id of ["f", "restaged"]) {
    const file = applicationVectors({ encodeCbor, decodeCbor }, revision, id)
      .find(v => v.name === "command.dispatch.files")!;
    expect(file.expected).toMatchObject({
      payloadHash: Uint8Array.from(expected), typedInput: { resources: [{ transferId: id }] },
    });
  }
});

it("matches every application fixture through the production deterministic codec", () => {
  const codec = { encodeCbor, decodeCbor };
  const fixture: {
    positive: { hex: string }[];
    negative: { name: string; schema?: string; hex: string }[];
  } = JSON.parse(application);
  expect(JSON.parse(goldenJson(codec, revision))).toEqual(fixture);
  const examples = applicationVectors(codec, revision);
  const schemas = new Map(examples.map(v => [v.name, v.schema]));
  for (const [i, { name, schema, expected }] of examples.entries()) {
    const bytes = Buffer.from(fixture.positive[i].hex, "hex");
    const value = decodeCanonical(codec, schema, bytes);
    expect(structuredClone(value), name).toEqual(expected); // Normalize Node Buffer views to Uint8Array.
    expect(encodeCanonical(codec, schema, value), name).toEqual(bytes);
  }
  for (const { name, schema, hex } of fixture.negative) {
    if (!schema) continue; // Direction and grant failures are valid CBOR requests.
    expect(() => decodeCanonical(codec, schemas.get(schema)!, Buffer.from(hex, "hex")), name).toThrow(SchemaError);
  }
});

it("checks frame and application bytes independently in Python", () => {
  const python = process.platform === "win32" ? "python" : "python3";
  for (const script of ["verify_pwf3_vectors.py", "verify_pwf3_application.py"]) {
    const output = execFileSync(python, [resolve(import.meta.dirname, "../../../test-vectors", script)], { encoding: "utf8" });
    expect(output).toContain("Verified");
  }
});
