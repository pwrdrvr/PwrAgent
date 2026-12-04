import { mkdtemp, open, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FEDERATION_BACKEND_CONTAINED_DECISIONS,
  FEDERATION_BACKEND_METHODS,
  FEDERATION_BACKEND_METHOD_CAPABILITIES,
} from "@pwragent/federation/federation-backend-methods";
import {
  FEDERATION_MAX_FRAME_BYTES,
  federationTransportCodecForTest,
} from "@pwragent/federation/federation-transport";
import type {
  FederationCapability,
  FederationProtocolEnvelope,
} from "@pwragent/shared/contracts/federation";
import { storeThreadAsset } from "../app-server/thread-assets";
import {
  FederationRemoteBackendClient,
  MAX_TRANSCRIPT_PDF_READ_CHUNKS,
  readFederatedTranscriptPdf,
  registerFederationBackendHandlers,
  TRANSCRIPT_PDF_READ_UNSUPPORTED_MESSAGE,
  type FederationBackendOperations,
  type FederationReadTranscriptPdfResponse,
} from "../federation/federation-backend-bridge";
import { FederationRouter } from "../federation/federation-router";
import { FederationRpcEndpoint } from "../federation/federation-rpc";
import {
  MAX_TRANSCRIPT_PDF_CHUNK_BYTES,
  MAX_TRANSCRIPT_PDF_VIEW_FILE_BYTES,
  readRetainedTranscriptPdfChunk,
} from "../pdf/transcript-pdf-cover";

const PDF_PREFIX = Buffer.from("%PDF-");
const ownerThread = { backend: "claude" as const, threadId: "federated-pdf-thread" };

let testRoot: string;

beforeEach(async () => {
  testRoot = await mkdtemp(path.join(os.tmpdir(), "pwragent-federated-pdf-prop-"));
  vi.stubEnv("PWRAGENT_HOME", testRoot);
  vi.stubEnv("PWRAGENT_PROFILE", "test");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(testRoot, { recursive: true, force: true });
});

describe("federated transcript PDF owner guard and routing properties", () => {
  it("owner chunk guard accepts iff path resolves inside thread assets, starts with %PDF-, and range is valid", async () => {
    const outsidePdf = path.join(testRoot, "outside.pdf");
    const outsideBytes = Buffer.from("%PDF-1.7\noutside-secret");
    await writeFile(outsidePdf, outsideBytes);

    const retainedPdf = await storeThreadAsset(
      ownerThread,
      Buffer.from("%PDF-1.7\nretained-pdf-body-0123456789"),
      "report.pdf",
    );
    const retainedNoExt = await storeThreadAsset(
      ownerThread,
      Buffer.from("%PDF-1.7\nextensionless-body"),
      "Receipt",
    );
    const retainedNonPdf = await storeThreadAsset(
      ownerThread,
      Buffer.from("#!/bin/sh\necho nope\n"),
      "tool.sh",
    );
    const symlinkToOutside = path.join(path.dirname(retainedPdf), "escape.pdf");
    await symlink(outsidePdf, symlinkToOutside);
    const symlinkToRetained = path.join(path.dirname(retainedPdf), "alias.pdf");
    await symlink(retainedPdf, symlinkToRetained);

    const candidates = [
      { path: retainedPdf, bytes: Buffer.from("%PDF-1.7\nretained-pdf-body-0123456789"), allowed: true },
      { path: retainedNoExt, bytes: Buffer.from("%PDF-1.7\nextensionless-body"), allowed: true },
      { path: symlinkToRetained, bytes: Buffer.from("%PDF-1.7\nretained-pdf-body-0123456789"), allowed: true },
      { path: retainedNonPdf, bytes: Buffer.from("#!/bin/sh\necho nope\n"), allowed: false },
      { path: outsidePdf, bytes: outsideBytes, allowed: false },
      { path: symlinkToOutside, bytes: outsideBytes, allowed: false },
      { path: path.dirname(retainedPdf), bytes: Buffer.alloc(0), allowed: false },
      { path: "relative/report.pdf", bytes: Buffer.alloc(0), allowed: false },
      { path: "", bytes: Buffer.alloc(0), allowed: false },
    ] as const;

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...candidates),
        fc.integer({ min: -4, max: 48 }),
        fc.oneof(
          fc.integer({ min: -2, max: 32 }),
          fc.constant(MAX_TRANSCRIPT_PDF_CHUNK_BYTES * 2),
        ),
        async (candidate, offset, maxBytes) => {
          const expectedOk =
            candidate.allowed
            && offset >= 0
            && offset < candidate.bytes.byteLength
            && maxBytes >= 1;
          const call = readRetainedTranscriptPdfChunk({
            path: candidate.path,
            offset,
            maxBytes,
          });
          if (!expectedOk) {
            await expect(call).rejects.toThrow();
            return;
          }
          const result = await call;
          const clampedMax = Math.min(maxBytes, MAX_TRANSCRIPT_PDF_CHUNK_BYTES);
          const expectedSlice = candidate.bytes.subarray(
            offset,
            Math.min(candidate.bytes.byteLength, offset + clampedMax),
          );
          expect(result.totalBytes).toBe(candidate.bytes.byteLength);
          expect(result.offset).toBe(offset);
          expect(result.bytesRead).toBe(expectedSlice.byteLength);
          expect(result.bytesRead).toBeLessThanOrEqual(MAX_TRANSCRIPT_PDF_CHUNK_BYTES);
          expect(Buffer.from(result.dataBase64, "base64").equals(expectedSlice)).toBe(true);
        },
      ),
      { numRuns: 50 },
    );
  });

  it("chunked wire transfer round-trips arbitrary PDFs with exact ceil(size / chunk) RPCs and bounded frames", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uint8Array({ minLength: 0, maxLength: 4096, size: "max" }),
        fc.integer({ min: 8, max: 512 }),
        async (tail, chunkBytes) => {
          const pdfBytes = Buffer.concat([PDF_PREFIX, Buffer.from(tail)]);
          let rpcCalls = 0;
          const responseFrames: number[] = [];

          const backend = {
            readTranscriptPdf: vi.fn(async (req: { path: string; offset?: number; maxBytes?: number }) => {
              rpcCalls += 1;
              const offset = req.offset ?? 0;
              const maxBytes = Math.min(req.maxBytes ?? chunkBytes, chunkBytes);
              const slice = pdfBytes.subarray(offset, Math.min(pdfBytes.byteLength, offset + maxBytes));
              return {
                dataBase64: slice.toString("base64"),
                totalBytes: pdfBytes.byteLength,
                offset,
                bytesRead: slice.byteLength,
              };
            }),
          } as unknown as FederationBackendOperations;

          const router = new FederationRouter({
            localInstanceId: "owner-1",
            methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
            now: () => 2_000,
          });
          let rpc!: FederationRpcEndpoint;
          router.registerConnection({
            peerId: "viewer-1",
            capabilities: ["thread_detail"],
            sendEnvelope: (envelope) => {
              const encoded = federationTransportCodecForTest.encodeEnvelope(envelope);
              responseFrames.push(encoded.byteLength);
              const decoded = federationTransportCodecForTest.decodeEnvelope(encoded);
              expect(decoded).toBeDefined();
              rpc.receiveEnvelope(decoded!);
            },
          });
          registerFederationBackendHandlers({ router, backend });
          rpc = new FederationRpcEndpoint({
            localInstanceId: "viewer-1",
            remoteInstanceId: "owner-1",
            sendEnvelope: (envelope) => {
              void router.routeEnvelope({ sourcePeerId: "viewer-1", envelope });
            },
          });

          const assembled = await readFederatedTranscriptPdf(
            async (chunkRequest) =>
              await rpc.request<FederationReadTranscriptPdfResponse>({
                method: FEDERATION_BACKEND_METHODS.readTranscriptPdf,
                params: chunkRequest,
              }),
            { path: "/owner/state/thread-assets/claude/t1/abc/doc.pdf" },
            { chunkBytes, maxChunks: Math.ceil(pdfBytes.byteLength / chunkBytes) + 1 },
          );

          expect(Buffer.from(assembled.data).equals(pdfBytes)).toBe(true);
          expect(rpcCalls).toBe(Math.ceil(pdfBytes.byteLength / chunkBytes));
          for (const frameBytes of responseFrames) {
            expect(frameBytes).toBeLessThan(FEDERATION_MAX_FRAME_BYTES);
          }
        },
      ),
      { numRuns: 40 },
    );
  });

  it("enforces thread_detail capability, contained-peer denial, and strips viewer federationTarget", async () => {
    const otherCapabilities: FederationCapability[] = [
      "thread_navigation",
      "turn_control",
      "file_pull",
      "remote_window",
    ];
    expect(FEDERATION_BACKEND_CONTAINED_DECISIONS[FEDERATION_BACKEND_METHODS.readTranscriptPdf])
      .toBe("deny");

    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        fc.boolean(),
        fc.subarray(otherCapabilities),
        fc.string({ minLength: 1, maxLength: 64 }),
        fc.integer({ min: 0, max: 1024 }),
        fc.integer({ min: 1, max: 4096 }),
        async (hasThreadDetail, contained, extras, filePath, offset, maxBytes) => {
          const capabilities: FederationCapability[] = hasThreadDetail
            ? ["thread_detail", ...extras]
            : [...extras];
          const expectedResponse: FederationReadTranscriptPdfResponse = {
            dataBase64: PDF_PREFIX.toString("base64"),
            totalBytes: PDF_PREFIX.byteLength,
            offset: 0,
            bytesRead: PDF_PREFIX.byteLength,
          };
          const readTranscriptPdf = vi.fn(async () => expectedResponse);
          const replies: FederationProtocolEnvelope[] = [];
          const router = new FederationRouter({
            localInstanceId: "owner-1",
            methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
            peerRole: () => contained ? "contained" : "full",
            now: () => 2_000,
          });
          router.registerConnection({
            peerId: "viewer-1",
            capabilities,
            sendEnvelope: (envelope) => replies.push(envelope),
          });
          registerFederationBackendHandlers({
            router,
            backend: { readTranscriptPdf } as unknown as FederationBackendOperations,
          });

          const routeResult = await router.routeEnvelope({
            sourcePeerId: "viewer-1",
            envelope: {
              id: "req-1",
              kind: "request",
              method: FEDERATION_BACKEND_METHODS.readTranscriptPdf,
              params: {
                path: filePath,
                offset,
                maxBytes,
                federationTarget: { scope: "remote", instanceId: "other-peer" },
              },
              protocolVersion: 1,
              sourceInstanceId: "viewer-1",
              targetInstanceId: "owner-1",
              createdAt: 1_000,
            },
          });

          if (contained) {
            expect(routeResult).toMatchObject({
              status: "rejected",
              code: "capability_denied",
              message: "Contained peer request is not allowed.",
            });
            expect(readTranscriptPdf).not.toHaveBeenCalled();
          } else if (!hasThreadDetail) {
            expect(routeResult).toMatchObject({ status: "rejected", code: "capability_denied" });
            expect(readTranscriptPdf).not.toHaveBeenCalled();
          } else {
            expect(routeResult).toMatchObject({ status: "handled" });
            expect(readTranscriptPdf).toHaveBeenCalledExactlyOnceWith({
              path: filePath,
              offset,
              maxBytes,
            });
            expect(replies[0]).toMatchObject({
              kind: "response",
              requestId: "req-1",
              result: expectedResponse,
            });
          }
        },
      ),
      { numRuns: 40 },
    );
  });

  it("defends the viewer against malformed, oversized, non-PDF, and tiny-chunk owner responses", async () => {
    // 1. Oversized totalBytes rejected before allocating the output buffer.
    await expect(
      readFederatedTranscriptPdf(
        async () => ({
          dataBase64: PDF_PREFIX.toString("base64"),
          totalBytes: MAX_TRANSCRIPT_PDF_VIEW_FILE_BYTES + 1,
          offset: 0,
          bytesRead: PDF_PREFIX.byteLength,
        }),
        { path: "/owner/a.pdf" },
      ),
    ).rejects.toThrow("This PDF is too large to preview.");

    // 2. Non-PDF bytes fail fast on chunk 0 without fetching remaining chunks.
    let nonPdfCalls = 0;
    await expect(
      readFederatedTranscriptPdf(
        async ({ offset = 0 }) => {
          nonPdfCalls += 1;
          return {
            dataBase64: Buffer.from("NOTPDF!!").toString("base64"),
            totalBytes: 1024,
            offset,
            bytesRead: 8,
          };
        },
        { path: "/owner/fake.pdf" },
        { chunkBytes: 8 },
      ),
    ).rejects.toThrow("not a PDF");
    expect(nonPdfCalls).toBe(1);

    // 3. Tiny-chunk stall hits MAX_TRANSCRIPT_PDF_READ_CHUNKS and stops.
    let stallCalls = 0;
    await expect(
      readFederatedTranscriptPdf(
        async ({ offset = 0 }) => {
          stallCalls += 1;
          const byte = offset < PDF_PREFIX.byteLength ? PDF_PREFIX.subarray(offset, offset + 1) : Buffer.from([0x20]);
          return {
            dataBase64: byte.toString("base64"),
            totalBytes: MAX_TRANSCRIPT_PDF_READ_CHUNKS + 64,
            offset,
            bytesRead: 1,
          };
        },
        { path: "/owner/stall.pdf" },
      ),
    ).rejects.toThrow("maximum number of transfer chunks");
    expect(stallCalls).toBe(MAX_TRANSCRIPT_PDF_READ_CHUNKS);

    // 4. Mid-stream size mutation is refused.
    let mutateCalls = 0;
    await expect(
      readFederatedTranscriptPdf(
        async ({ offset = 0 }) => {
          mutateCalls += 1;
          return {
            dataBase64: Buffer.from("%PDF-123").toString("base64"),
            totalBytes: mutateCalls === 1 ? 16 : 24,
            offset,
            bytesRead: 8,
          };
        },
        { path: "/owner/mutated.pdf" },
        { chunkBytes: 8 },
      ),
    ).rejects.toThrow("changed while it was being read");

    // 5. Wrong offset, zero bytes, over-requested chunk, and malformed base64 are refused.
    await expect(
      readFederatedTranscriptPdf(
        async () => ({
          dataBase64: PDF_PREFIX.toString("base64"),
          totalBytes: 10,
          offset: 1,
          bytesRead: 5,
        }),
        { path: "/owner/bad-offset.pdf" },
      ),
    ).rejects.toThrow("out-of-bounds");
    await expect(
      readFederatedTranscriptPdf(
        async () => ({
          dataBase64: "",
          totalBytes: 10,
          offset: 0,
          bytesRead: 0,
        }),
        { path: "/owner/empty-chunk.pdf" },
      ),
    ).rejects.toThrow("out-of-bounds");
    await expect(
      readFederatedTranscriptPdf(
        async () => ({
          dataBase64: "!!!!!!!!",
          totalBytes: 6,
          offset: 0,
          bytesRead: 6,
        }),
        { path: "/owner/bad-b64.pdf" },
      ),
    ).rejects.toThrow("malformed chunk data");

    // 6. Older owner returning method_not_found translates to upgrade guidance.
    const olderRouter = new FederationRouter({
      localInstanceId: "old-owner",
      methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
      now: () => 2_000,
    });
    let clientRpc!: FederationRpcEndpoint;
    olderRouter.registerConnection({
      peerId: "viewer-1",
      capabilities: ["thread_detail"],
      sendEnvelope: (envelope) => {
        clientRpc.receiveEnvelope(envelope);
      },
    });
    clientRpc = new FederationRpcEndpoint({
      localInstanceId: "viewer-1",
      remoteInstanceId: "old-owner",
      sendEnvelope: (envelope) => {
        void olderRouter.routeEnvelope({ sourcePeerId: "viewer-1", envelope });
      },
    });
    const client = new FederationRemoteBackendClient(clientRpc);
    await expect(client.readTranscriptPdfBytes({ path: "/owner/old.pdf" }))
      .rejects.toThrow(TRANSCRIPT_PDF_READ_UNSUPPORTED_MESSAGE);
  });

  it("scales linearly across n, 2n, 4n PDF sizes and keeps a max-size chunk far below FEDERATION_MAX_FRAME_BYTES", async () => {
    const chunkBytes = 64 * 1024;
    const baseSize = 128 * 1024;
    const measured: Array<{ size: number; rpcs: number; maxFrameBytes: number }> = [];

    for (const multiplier of [1, 2, 4]) {
      const size = baseSize * multiplier;
      const body = Buffer.alloc(size, 0x41);
      PDF_PREFIX.copy(body, 0);
      const retained = await storeThreadAsset(ownerThread, body, `scale-${multiplier}.pdf`);
      let rpcs = 0;
      let maxFrameBytes = 0;
      const result = await readFederatedTranscriptPdf(
        async (req) => {
          rpcs += 1;
          const chunk = await readRetainedTranscriptPdfChunk(req);
          const wire = federationTransportCodecForTest.encodeEnvelope({
            id: `resp-${rpcs}`,
            kind: "response",
            requestId: `req-${rpcs}`,
            result: chunk,
            protocolVersion: 1,
            sourceInstanceId: "owner-1",
            targetInstanceId: "viewer-1",
            createdAt: 1_000,
          });
          maxFrameBytes = Math.max(maxFrameBytes, wire.byteLength);
          return chunk;
        },
        { path: retained },
        { chunkBytes },
      );
      expect(Buffer.from(result.data).equals(body)).toBe(true);
      measured.push({ size, rpcs, maxFrameBytes });
    }

    // Strictly linear RPC growth: 2, 4, 8 chunks.
    expect(measured.map((entry) => entry.rpcs)).toEqual([2, 4, 8]);
    // Frame size stays O(chunkBytes), independent of file size (allowing only
    // a few bytes for longer numeric offset/totalBytes fields in JSON).
    expect(measured[2]!.maxFrameBytes).toBeLessThanOrEqual(Math.ceil(chunkBytes / 3) * 4 + 512);
    expect(Math.abs(measured[2]!.maxFrameBytes - measured[0]!.maxFrameBytes)).toBeLessThanOrEqual(16);

    // A full 2 MiB chunk from a 64 MiB sparse PDF fits comfortably under the 16 MiB wire cap.
    const maxPdf = await storeThreadAsset(ownerThread, PDF_PREFIX, "max-64mb.pdf");
    const handle = await open(maxPdf, "r+");
    try {
      await handle.truncate(MAX_TRANSCRIPT_PDF_VIEW_FILE_BYTES);
    } finally {
      await handle.close();
    }
    const maxChunk = await readRetainedTranscriptPdfChunk({
      path: maxPdf,
      offset: 0,
      maxBytes: MAX_TRANSCRIPT_PDF_CHUNK_BYTES,
    });
    const maxWire = federationTransportCodecForTest.encodeEnvelope({
      id: "resp-max",
      kind: "response",
      requestId: "req-max",
      result: maxChunk,
      protocolVersion: 1,
      sourceInstanceId: "owner-1",
      targetInstanceId: "viewer-1",
      createdAt: 1_000,
    });
    expect(maxWire.byteLength).toBeLessThan(3 * 1024 * 1024);
    expect(maxWire.byteLength).toBeLessThan(FEDERATION_MAX_FRAME_BYTES);
  });
});
