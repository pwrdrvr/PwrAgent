import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mainBoundaryTripwire } from "@pwragent/shared/boundary-tripwire";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type {
  AppServerThreadImagePart,
  AppServerThreadSummary,
  AppServerTurnInputItem,
} from "@pwragent/shared/contracts/normalized-app-server";
import { MAX_TRANSCRIPT_IMAGE_BYTES } from "@pwragent/shared/transcript-image-sources";
import {
  detectRasterImageMimeType,
  isValidImageContentForMimeType,
  isValidSvgContent,
  SVG_HEADER_PROBE_BYTES,
  type RasterImageMimeType,
} from "../image-content-validation";
import {
  APP_SERVER_THREAD_IMAGE_PART_SANITIZE_POLICY,
  decodeFederatedTranscriptImageProtocolRequest,
  decodeFederatedTranscriptImageResponse,
  sanitizeFederatedNotificationImageContent,
  sanitizeFederatedRendererImageParts,
  sanitizeFederatedTranscriptImageUrlForRenderer,
  sanitizeFederatedTurnInputItems,
  toFederatedTranscriptImageProtocolUrl,
  toTranscriptImageProtocolUrl,
  transcriptImageResponse,
  type FederatedTranscriptImageResponse,
} from "../transcript-images";
import {
  isThreadWorkspaceFile,
  resolveTranscriptFiles,
  transcriptThreadDirectories,
} from "../transcript-files";

const { registerSchemesAsPrivilegedMock, protocolHandleMock } = vi.hoisted(() => ({
  registerSchemesAsPrivilegedMock: vi.fn(),
  protocolHandleMock: vi.fn(),
}));

vi.mock("electron", () => ({
  protocol: {
    registerSchemesAsPrivileged: registerSchemesAsPrivilegedMock,
    handle: protocolHandleMock,
  },
}));

const VALID_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
const VALID_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const VALID_GIF87A = Buffer.from("GIF87a\x01\x00\x01\x00", "latin1");
const VALID_GIF89A = Buffer.from("GIF89a\x01\x00\x01\x00", "latin1");
const VALID_WEBP = Buffer.from("RIFF\x24\x00\x00\x00WEBPVP8 ", "latin1");
const VALID_BMP = Buffer.from([
  0x42, 0x4d, // BM
  0x36, 0x00, 0x00, 0x00, // file size
  0x00, 0x00, 0x00, 0x00, // reserved
  0x36, 0x00, 0x00, 0x00, // pixel offset = 54 >= 14
]);
const VALID_AVIF_MAJOR = Buffer.from([
  0x00, 0x00, 0x00, 0x14, // box size = 20
  0x66, 0x74, 0x79, 0x70, // ftyp
  0x61, 0x76, 0x69, 0x66, // avif
  0x00, 0x00, 0x00, 0x00, // minor_version
  0x6d, 0x69, 0x66, 0x31, // mif1
]);
const VALID_AVIF_COMPATIBLE = Buffer.from([
  0x00, 0x00, 0x00, 0x18, // box size = 24
  0x66, 0x74, 0x79, 0x70, // ftyp
  0x6d, 0x69, 0x66, 0x31, // mif1
  0x00, 0x00, 0x00, 0x00, // minor_version
  0x6d, 0x69, 0x61, 0x66, // miaf
  0x61, 0x76, 0x69, 0x73, // avis
]);
const VALID_SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><rect width="1" height="1"/></svg>');

const RASTER_SAMPLES: ReadonlyArray<{ mime: RasterImageMimeType; bytes: Buffer }> = [
  { mime: "image/png", bytes: VALID_PNG },
  { mime: "image/jpeg", bytes: VALID_JPEG },
  { mime: "image/gif", bytes: VALID_GIF89A },
  { mime: "image/webp", bytes: VALID_WEBP },
  { mime: "image/bmp", bytes: VALID_BMP },
  { mime: "image/avif", bytes: VALID_AVIF_MAJOR },
];

describe("transcript image sanitizers, content validation, protocol & files matrix", () => {
  describe("image-content-validation exhaustive magic-byte and SVG matrix", () => {
    it("accepts matching raster magic bytes and rejects every cross-MIME mismatch", () => {
      let accepted = 0;
      let rejected = 0;

      for (const sample of RASTER_SAMPLES) {
        expect(detectRasterImageMimeType(sample.bytes)).toBe(sample.mime);
        for (const declared of [...RASTER_SAMPLES.map((s) => s.mime), "image/svg+xml"] as const) {
          const ok = isValidImageContentForMimeType(sample.bytes, declared.toUpperCase());
          const expected = declared === sample.mime;
          expect(ok, `bytes=${sample.mime} declared=${declared}`).toBe(expected);
          if (ok) accepted += 1;
          else rejected += 1;
        }
      }

      expect(detectRasterImageMimeType(VALID_GIF87A)).toBe("image/gif");
      expect(detectRasterImageMimeType(VALID_AVIF_COMPATIBLE)).toBe("image/avif");
      expect(accepted).toBe(RASTER_SAMPLES.length);
      expect(rejected).toBe(RASTER_SAMPLES.length * RASTER_SAMPLES.length);
    });

    it("rejects truncated, disguised BMP, and malformed ISO-BMFF AVIF headers", () => {
      const avifExact16 = Buffer.from([
        0x00, 0x00, 0x00, 0x10, // box size = 16
        0x66, 0x74, 0x79, 0x70, // ftyp
        0x61, 0x76, 0x69, 0x66, // avif
        0x00, 0x00, 0x00, 0x00,
      ]);
      expect(detectRasterImageMimeType(avifExact16)).toBe("image/avif");

      const webpExact12 = Buffer.from("RIFF\x00\x00\x00\x00WEBP", "latin1");
      expect(detectRasterImageMimeType(webpExact12)).toBe("image/webp");

      const bmpHighOffset = Buffer.from([
        0x42, 0x4d, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x01, // uint32LE = 0x01000000 >= 14
      ]);
      expect(detectRasterImageMimeType(bmpHighOffset)).toBe("image/bmp");

      const avifZeroBoxSize = Buffer.from([
        0x00, 0x00, 0x00, 0x00, // boxSize = 0 (extends to EOF)
        0x66, 0x74, 0x79, 0x70, // ftyp
        0x6d, 0x69, 0x61, 0x66, // miaf
        0x00, 0x00, 0x00, 0x00,
        0x61, 0x76, 0x69, 0x66, // avif
      ]);
      expect(detectRasterImageMimeType(avifZeroBoxSize)).toBe("image/avif");

      const bmpOffset14 = Buffer.from([
        0x42, 0x4d, 0x0e, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x0e, 0x00, 0x00, 0x00,
      ]);
      expect(detectRasterImageMimeType(bmpOffset14)).toBe("image/bmp");

      const rejectedBuffers: Array<[string, Buffer]> = [
        ["empty", Buffer.alloc(0)],
        ["truncated PNG", VALID_PNG.subarray(0, 7)],
        ["truncated JPEG", VALID_JPEG.subarray(0, 2)],
        ["truncated GIF", VALID_GIF89A.subarray(0, 5)],
        ["truncated WEBP", VALID_WEBP.subarray(0, 11)],
        ["RIFF non-WEBP", Buffer.from("RIFF\x24\x00\x00\x00WAVEfmt ", "latin1")],
        ["truncated BMP", VALID_BMP.subarray(0, 13)],
        ["BMP with non-zero reserved byte", Buffer.from([0x42, 0x4d, 0, 0, 0, 0, 1, 0, 0, 0, 14, 0, 0, 0])],
        ["BMP with pixel offset 13 (<14)", Buffer.from([0x42, 0x4d, 0, 0, 0, 0, 0, 0, 0, 0, 13, 0, 0, 0])],
        ["plain text starting with BM", Buffer.from("BM: plain text document")],
        ["truncated AVIF", VALID_AVIF_MAJOR.subarray(0, 15)],
        ["AVIF boxSize=1 (64-bit largesize)", Buffer.from([0, 0, 0, 1, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66, 0, 0, 0, 0])],
        ["AVIF boxSize=15 (<16)", Buffer.from([0, 0, 0, 15, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66, 0, 0, 0, 0])],
        ["AVIF unknown major brand mp41", Buffer.from([0, 0, 0, 20, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x31, 0, 0, 0, 0, 0x61, 0x76, 0x69, 0x66])],
        ["AVIF mif1 without avif compatible brand", Buffer.from([0, 0, 0, 20, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x69, 0x66, 0x31, 0, 0, 0, 0, 0x68, 0x65, 0x69, 0x63])],
        ["AVIF brand located past boxSize", Buffer.from([0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x69, 0x66, 0x31, 0, 0, 0, 0, 0x61, 0x76, 0x69, 0x66])],
      ];

      for (const [label, buf] of rejectedBuffers) {
        expect(detectRasterImageMimeType(buf), label).toBeUndefined();
      }
    });

    it("validates SVG XML prologues and rejects NUL-bearing, malformed, or non-SVG payloads", () => {
      const validSvgs: Array<[string, Buffer]> = [
        ["bare svg", Buffer.from("<svg/>")],
        ["uppercase SVG", Buffer.from("<SVG viewBox='0 0 1 1'></SVG>")],
        ["UTF-8 BOM + xml decl + comment + DOCTYPE with subset", Buffer.from(
          '\uFEFF  <?xml version="1.0"?>\n<!-- header -->\n<!DOCTYPE svg [<!ENTITY x "1">]>\n<svg xmlns="http://www.w3.org/2000/svg"></svg>',
        )],
        ["long opening tag extending past SVG_HEADER_PROBE_BYTES", Buffer.from(
          `<svg data-pad="${"a".repeat(SVG_HEADER_PROBE_BYTES + 16)}"></svg>`,
        )],
      ];
      for (const [label, buf] of validSvgs) {
        expect(isValidSvgContent(buf), label).toBe(true);
        expect(isValidImageContentForMimeType(buf, "image/svg+xml"), label).toBe(true);
      }

      const invalidSvgs: Array<[string, Buffer]> = [
        ["empty", Buffer.alloc(0)],
        ["NUL byte inside SVG", Buffer.from("<svg>\0</svg>")],
        ["unclosed xml declaration", Buffer.from("<?xml version='1.0' <svg/>")],
        ["unclosed comment", Buffer.from("<!-- comment <svg/>")],
        ["unclosed DOCTYPE", Buffer.from("<!DOCTYPE svg [<svg/>")],
        ["wrong root tag prefix <svgfoo>", Buffer.from("<svgfoo></svgfoo>")],
        ["unclosed short <svg opening tag", Buffer.from("<svg viewBox='0 0 1 1'")],
        ["HTML document", Buffer.from("<!DOCTYPE html><html><script>alert(1)</script></html>")],
        ["plain env file", Buffer.from("API_KEY=secret\n")],
      ];
      for (const [label, buf] of invalidSvgs) {
        expect(isValidSvgContent(buf), label).toBe(false);
        expect(isValidImageContentForMimeType(buf, "image/svg+xml"), label).toBe(false);
      }
    });
  });

  describe("federated URL, turn input, rendererImageParts, and notification sanitizers", () => {
    const OWNER = "owner_alpha";
    const OTHER = "peer_beta";
    const LOCAL_OWNER_URL = toTranscriptImageProtocolUrl("file:///Users/owner/shot.png");
    const SCOPED_OWNER_URL = toFederatedTranscriptImageProtocolUrl(OWNER, LOCAL_OWNER_URL);
    const OTHER_PEER_URL = toFederatedTranscriptImageProtocolUrl(OTHER, LOCAL_OWNER_URL);
    const BAD_INNER_FEDERATED_URL = toFederatedTranscriptImageProtocolUrl(OWNER, "file:///etc/passwd");

    it("enforces exhaustive URL allow/rewrite/drop policy in sanitizeFederatedTranscriptImageUrlForRenderer", () => {
      const cases: Array<{ label: string; input: unknown; expected: string | undefined }> = [
        { label: "owner local protocol URL rewrites to scoped federated URL", input: LOCAL_OWNER_URL, expected: SCOPED_OWNER_URL },
        { label: "already-scoped same-peer URL stays unchanged", input: SCOPED_OWNER_URL, expected: SCOPED_OWNER_URL },
        { label: "cross-peer federated URL dropped", input: OTHER_PEER_URL, expected: undefined },
        { label: "federated URL with non-protocol inner payload dropped", input: BAD_INNER_FEDERATED_URL, expected: undefined },
        { label: "malformed protocol URL dropped", input: "pwragent-image://bogus/x", expected: undefined },
        { label: "file:// URL dropped", input: "file:///etc/passwd", expected: undefined },
        { label: "blob: URL dropped (peer-local browser blob is unresolvable)", input: "blob:https://example.test/uuid", expected: undefined },
        { label: "data:image/png allowed", input: "data:image/png;base64,iVBORw0KGgo=", expected: "data:image/png;base64,iVBORw0KGgo=" },
        { label: "data:image/svg+xml allowed", input: "data:image/svg+xml;base64,PHN2Zy8+", expected: "data:image/svg+xml;base64,PHN2Zy8+" },
        { label: "data:text/html dropped", input: "data:text/html,<script>alert(1)</script>", expected: undefined },
        { label: "data:application/javascript dropped", input: "data:application/javascript,alert(1)", expected: undefined },
        { label: "data: empty MIME dropped", input: "data:,hello", expected: undefined },
        { label: "https URL allowed", input: "https://example.test/chart.png", expected: "https://example.test/chart.png" },
        { label: "http URL allowed", input: "http://example.test/chart.png", expected: "http://example.test/chart.png" },
        { label: "pwrsnap URI preserved for unavailable banner", input: "pwrsnap://capture/c1/composite", expected: "pwrsnap://capture/c1/composite" },
        { label: "javascript: URL dropped", input: "javascript:alert(1)", expected: undefined },
        { label: "vbscript: URL dropped", input: "vbscript:msgbox(1)", expected: undefined },
        { label: "chrome: URL dropped", input: "chrome://settings", expected: undefined },
        { label: "arbitrary relative string dropped", input: "../../etc/passwd", expected: undefined },
        { label: "blank string dropped", input: "   ", expected: undefined },
        { label: "non-string dropped", input: 42, expected: undefined },
      ];

      let allowed = 0;
      let denied = 0;
      for (const entry of cases) {
        const actual = sanitizeFederatedTranscriptImageUrlForRenderer(entry.input, OWNER);
        expect(actual, entry.label).toBe(entry.expected);
        if (actual !== undefined) allowed += 1;
        else denied += 1;
      }
      expect(allowed).toBeGreaterThan(0);
      expect(denied).toBeGreaterThan(0);
    });

    it("sanitizes queued turn inputs across text, image, localImage, and non-object entries", () => {
      const input = [
        null,
        { type: "text", text: "Hello" },
        { type: "image", url: LOCAL_OWNER_URL },
        { type: "image", url: SCOPED_OWNER_URL },
        { type: "image", url: OTHER_PEER_URL },
        { type: "image", url: "javascript:alert(1)" },
        { type: "image", url: "data:text/html,hi" },
        { type: "localImage", path: "/Users/owner/img.png" },
        { type: "localImage", path: "   " },
        { type: "localImage", path: 123 },
        { type: "localImage", path: LOCAL_OWNER_URL },
        { type: "localImage", path: OTHER_PEER_URL },
        { type: "localImage", path: "pwragent-image://bogus/x" },
        { type: "localImage", path: "file:///etc/passwd" },
      ] as unknown as AppServerTurnInputItem[];

      expect(sanitizeFederatedTurnInputItems(input, OWNER)).toEqual([
        { type: "text", text: "Hello" },
        { type: "image", url: SCOPED_OWNER_URL },
        { type: "image", url: SCOPED_OWNER_URL },
        { type: "localImage", path: "/Users/owner/img.png" },
      ]);
    });

    it("enforces APP_SERVER_THREAD_IMAGE_PART_SANITIZE_POLICY, rejects prototype-inherited fields, and records tripwire drops", () => {
      expect(Object.keys(APP_SERVER_THREAD_IMAGE_PART_SANITIZE_POLICY).sort()).toEqual([
        "alt",
        "height",
        "sourceUrl",
        "type",
        "unavailableReason",
        "url",
        "width",
      ]);

      const proto = {
        alt: "inherited-alt",
        sourceUrl: "inherited-source",
        unavailableReason: "inherited-reason",
        width: 999,
        height: 888,
      };
      const inheritedPart = Object.assign(Object.create(proto) as Record<string, unknown>, {
        type: "image",
        url: LOCAL_OWNER_URL,
        extraSpoofedField: "strip-me",
      });

      mainBoundaryTripwire.clear();
      try {
        // Clean array must not increment tripwire (kills droppedCount >= 0 mutant)
        expect(sanitizeFederatedRendererImageParts([{ type: "image", url: SCOPED_OWNER_URL }], OWNER)).toEqual([
          { type: "image", url: SCOPED_OWNER_URL },
        ]);
        expect(mainBoundaryTripwire.snapshot().total).toBe(0);

        const result = sanitizeFederatedRendererImageParts(
          [
            null,
            "not-an-object",
            [],
            { type: "text", url: SCOPED_OWNER_URL },
            { type: "image", url: 123 },
            inheritedPart,
            { type: "image", url: "javascript:alert(1)" },
            { type: "image", url: "data:text/html,<h1>x</h1>" },
            {
              type: "image",
              url: SCOPED_OWNER_URL,
              alt: "",
              sourceUrl: 99,
              unavailableReason: "",
              width: 0,
              height: -1,
            },
            {
              type: "image",
              url: SCOPED_OWNER_URL,
              width: "100",
              height: Number.NaN,
            },
            {
              type: "image",
              url: SCOPED_OWNER_URL,
              alt: "Diagram",
              sourceUrl: "file:///Users/owner/diagram.png",
              unavailableReason: "Archived",
              width: 800,
              height: 600,
            },
          ],
          OWNER,
        );

        expect(result).toEqual([
          { type: "image", url: SCOPED_OWNER_URL },
          { type: "image", url: SCOPED_OWNER_URL },
          { type: "image", url: SCOPED_OWNER_URL },
          {
            type: "image",
            url: SCOPED_OWNER_URL,
            alt: "Diagram",
            sourceUrl: "file:///Users/owner/diagram.png",
            unavailableReason: "Archived",
            width: 800,
            height: 600,
          },
        ]);
        const snap = mainBoundaryTripwire.snapshot();
        expect(snap.countsByKind["federated-image-parts-dropped"]).toBe(1);
        expect(snap.events[0]?.count).toBe(7);
      } finally {
        mainBoundaryTripwire.clear();
      }
      expect(sanitizeFederatedRendererImageParts([], OWNER)).toEqual([]);
      expect(sanitizeFederatedRendererImageParts("invalid", OWNER)).toBeUndefined();
    });

    it("sanitizes live notification content arrays and handles null/non-object params safely", () => {
      const nonItem = { method: "thread/updated", params: { threadId: "t1" } } as unknown as AgentEvent["notification"];
      expect(sanitizeFederatedNotificationImageContent(nonItem, OWNER)).toBe(nonItem);

      const nullParams = { method: "item/completed", params: null } as unknown as AgentEvent["notification"];
      expect(sanitizeFederatedNotificationImageContent(nullParams, OWNER)).toBe(nullParams);

      const nonObjectItem = { method: "item/started", params: { item: "not-an-object" } } as unknown as AgentEvent["notification"];
      expect(sanitizeFederatedNotificationImageContent(nonObjectItem, OWNER)).toBe(nonObjectItem);

      const unchanged = {
        method: "item/started",
        params: {
          item: {
            content: [null, { type: "text", text: "ok" }, { type: "image" }, { type: "image", url: SCOPED_OWNER_URL }],
            images: [],
          },
        },
      } as unknown as AgentEvent["notification"];
      expect(sanitizeFederatedNotificationImageContent(unchanged, OWNER)).toBe(unchanged);

      const mixed = {
        method: "item/completed",
        params: {
          item: {
            content: [
              { type: "image", url: LOCAL_OWNER_URL },
              { type: "image", url: "javascript:alert(1)" },
            ],
            contentItems: [
              { type: "inputImage", imageUrl: LOCAL_OWNER_URL },
              { type: "inputImage", imageUrl: "data:text/html,x" },
            ],
            content_items: [
              { type: "image_url", image_url: LOCAL_OWNER_URL },
              { type: "image_url", image_url: OTHER_PEER_URL },
            ],
            images: [
              { type: "image", url: LOCAL_OWNER_URL },
              { type: "image", url: "blob:https://peer.local/1" },
            ] as AppServerThreadImagePart[],
          },
        },
      } as unknown as AgentEvent["notification"];

      const sanitized = sanitizeFederatedNotificationImageContent(mixed, OWNER);
      expect((sanitized.params as { item: Record<string, unknown> }).item).toEqual({
        content: [{ type: "image", url: SCOPED_OWNER_URL }],
        contentItems: [{ type: "inputImage", imageUrl: SCOPED_OWNER_URL }],
        content_items: [{ type: "image_url", image_url: SCOPED_OWNER_URL }],
        images: [{ type: "image", url: SCOPED_OWNER_URL }],
      });
    });
  });

  describe("decodeFederatedTranscriptImageResponse, protocol URL decoding & Response headers", () => {
    it("enforces MIME allowlist, byte budget, AND content magic-byte/SVG validation", () => {
      let accepted = 0;
      let rejected = 0;

      for (const sample of [...RASTER_SAMPLES, { mime: "image/svg+xml" as const, bytes: VALID_SVG }]) {
        const decoded = decodeFederatedTranscriptImageResponse({
          mimeType: sample.mime.toUpperCase(),
          dataBase64: sample.bytes.toString("base64"),
        });
        expect(decoded?.mimeType).toBe(sample.mime);
        expect(decoded?.bytes).toEqual(sample.bytes);
        accepted += 1;
      }

      const rejectedResponses: Array<[string, unknown]> = [
        ["null response", null],
        ["non-object response", "bad"],
        ["empty base64", { mimeType: "image/png", dataBase64: "" }],
        ["disguised [1,2,3] claiming image/png", { mimeType: "image/png", dataBase64: Buffer.from([1, 2, 3]).toString("base64") }],
        ["HTML script claiming image/png", { mimeType: "image/png", dataBase64: Buffer.from("<script>alert(1)</script>").toString("base64") }],
        ["HTML script claiming image/svg+xml", { mimeType: "image/svg+xml", dataBase64: Buffer.from("<script>alert(1)</script>").toString("base64") }],
        ["PNG bytes claiming image/jpeg", { mimeType: "image/jpeg", dataBase64: VALID_PNG.toString("base64") }],
        ["SVG bytes claiming image/png", { mimeType: "image/png", dataBase64: VALID_SVG.toString("base64") }],
        ["parameter-injected SVG MIME", { mimeType: "image/svg+xml; charset=utf-8", dataBase64: VALID_SVG.toString("base64") }],
        ["disallowed text/html MIME", { mimeType: "text/html", dataBase64: Buffer.from("<b>x</b>").toString("base64") }],
        ["non-base64 garbage decoding to 0 bytes", { mimeType: "image/png", dataBase64: "====" }],
        ["over base64 char budget", { mimeType: "image/png", dataBase64: "A".repeat(Math.ceil(MAX_TRANSCRIPT_IMAGE_BYTES / 3) * 4 + 128) }],
      ];

      for (const [label, candidate] of rejectedResponses) {
        expect(
          decodeFederatedTranscriptImageResponse(candidate as FederatedTranscriptImageResponse),
          label,
        ).toBeUndefined();
        rejected += 1;
      }

      expect(accepted).toBe(7);
      expect(rejected).toBe(rejectedResponses.length);
    });

    it("decodes federated protocol requests strictly and sets SVG sandbox CSP header", () => {
      const localUrl = toTranscriptImageProtocolUrl("file:///Users/owner/shot.png");
      const validFedUrl = toFederatedTranscriptImageProtocolUrl("owner_one", localUrl);
      expect(decodeFederatedTranscriptImageProtocolRequest(validFedUrl)).toEqual({
        instanceId: "owner_one",
        url: localUrl,
      });

      for (const badUrl of [
        localUrl,
        "https://example.test/shot.png",
        "pwragent-image://federation/owner_one/only-one",
        toFederatedTranscriptImageProtocolUrl("owner_one", "file:///etc/passwd"),
        toFederatedTranscriptImageProtocolUrl("owner_one", "pwrsnap://capture/c1/img"),
        toFederatedTranscriptImageProtocolUrl("owner_one", validFedUrl),
      ]) {
        expect(decodeFederatedTranscriptImageProtocolRequest(badUrl), badUrl).toBeUndefined();
      }

      const pngResponse = transcriptImageResponse(VALID_PNG, "image/png");
      expect(pngResponse.status).toBe(200);
      expect(pngResponse.headers.get("content-type")).toBe("image/png");
      expect(pngResponse.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
      expect(pngResponse.headers.get("content-security-policy")).toBeNull();

      const svgResponse = transcriptImageResponse(VALID_SVG, "image/svg+xml");
      expect(svgResponse.status).toBe(200);
      expect(svgResponse.headers.get("content-type")).toBe("image/svg+xml");
      expect(svgResponse.headers.get("content-security-policy")).toBe(
        "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      );
    });
  });

  describe("shell/transcript-image-protocol handler status matrix", () => {
    let tempDir: string;

    beforeEach(async () => {
      registerSchemesAsPrivilegedMock.mockReset();
      protocolHandleMock.mockReset();
      tempDir = await realpath(await mkdtemp(path.join(os.tmpdir(), "ti-protocol-matrix-")));
    });

    afterEach(async () => {
      await rm(tempDir, { recursive: true, force: true });
    });

    it("registers privileged scheme and enforces federated & local status codes", async () => {
      const {
        installTranscriptImageProtocol,
        registerTranscriptImageProtocolScheme,
      } = await import("../shell/transcript-image-protocol");

      registerTranscriptImageProtocolScheme();
      expect(registerSchemesAsPrivilegedMock).toHaveBeenCalledWith([
        {
          scheme: "pwragent-image",
          privileges: { standard: true, secure: true, supportFetchAPI: true },
        },
      ]);

      const localOwnerUrl = toTranscriptImageProtocolUrl("file:///Users/owner/shot.png");
      const fedUrl = toFederatedTranscriptImageProtocolUrl("owner_one", localOwnerUrl);

      // 1. Federated without transport -> 503 with text/plain header
      installTranscriptImageProtocol({});
      let handler = protocolHandleMock.mock.calls.at(-1)?.[1] as (req: { url: string }) => Promise<Response>;
      const noTransportResp = await handler({ url: fedUrl });
      expect(noTransportResp.status).toBe(503);
      expect(noTransportResp.headers.get("content-type")).toBe("text/plain; charset=utf-8");

      // 2. Federated with disguised non-PNG bytes -> 502 with explicit invalid-response body
      installTranscriptImageProtocol({
        resolveFederatedImage: async () => ({
          mimeType: "image/png",
          dataBase64: Buffer.from("<script>alert(1)</script>").toString("base64"),
        }),
      });
      handler = protocolHandleMock.mock.calls.at(-1)?.[1] as (req: { url: string }) => Promise<Response>;
      const invalidFedResp = await handler({ url: fedUrl });
      expect(invalidFedResp.status).toBe(502);
      expect(invalidFedResp.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      expect(await invalidFedResp.text()).toBe("invalid federated transcript image response");

      // 3. Federated transport throws Error or string -> 502 with error text
      installTranscriptImageProtocol({
        resolveFederatedImage: async () => {
          throw new Error("peer offline");
        },
      });
      handler = protocolHandleMock.mock.calls.at(-1)?.[1] as (req: { url: string }) => Promise<Response>;
      const thrownResp = await handler({ url: fedUrl });
      expect(thrownResp.status).toBe(502);
      expect(thrownResp.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      expect(await thrownResp.text()).toBe("peer offline");

      installTranscriptImageProtocol({
        resolveFederatedImage: async () => {
          throw "non-error-throw";
        },
      });
      handler = protocolHandleMock.mock.calls.at(-1)?.[1] as (req: { url: string }) => Promise<Response>;
      const stringThrownResp = await handler({ url: fedUrl });
      expect(stringThrownResp.status).toBe(502);
      expect(await stringThrownResp.text()).toBe("non-error-throw");

      // 4. Local files inside approved root: valid PNG (200), disguised PNG (415), empty file (415), missing (404), unapproved root (403)
      const validPngPath = path.join(tempDir, "valid.png");
      const fakePngPath = path.join(tempDir, "fake.png");
      const emptyPngPath = path.join(tempDir, "empty.png");
      const missingPngPath = path.join(tempDir, "missing.png");
      await writeFile(validPngPath, VALID_PNG);
      await writeFile(fakePngPath, "not actually a png");
      await writeFile(emptyPngPath, Buffer.alloc(0));

      installTranscriptImageProtocol({ additionalAllowedRoots: [tempDir] });
      handler = protocolHandleMock.mock.calls.at(-1)?.[1] as (req: { url: string }) => Promise<Response>;

      const okLocal = await handler({ url: toTranscriptImageProtocolUrl(pathToFileURL(validPngPath).toString()) });
      expect(okLocal.status).toBe(200);
      expect(okLocal.headers.get("content-type")).toBe("image/png");

      const fakeLocal = await handler({ url: toTranscriptImageProtocolUrl(pathToFileURL(fakePngPath).toString()) });
      expect(fakeLocal.status).toBe(415);

      const emptyLocal = await handler({ url: toTranscriptImageProtocolUrl(pathToFileURL(emptyPngPath).toString()) });
      expect(emptyLocal.status).toBe(415);

      const missingLocal = await handler({ url: toTranscriptImageProtocolUrl(pathToFileURL(missingPngPath).toString()) });
      expect(missingLocal.status).toBe(404);

      const badUrlLocal = await handler({ url: "pwragent-image://unknown/x" });
      expect(badUrlLocal.status).toBeGreaterThanOrEqual(400);
      expect(badUrlLocal.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    });
  });

  describe("transcript-files scoping and validation matrix", () => {
    let root: string;

    beforeEach(async () => {
      root = await realpath(await mkdtemp(path.join(os.tmpdir(), "tf-matrix-")));
    });

    afterEach(async () => {
      await rm(root, { recursive: true, force: true });
    });

    it("rejects null, non-array, non-string, and >128 reference batches", async () => {
      await expect(resolveTranscriptFiles(null as never, [root])).rejects.toThrow("128");
      await expect(resolveTranscriptFiles({ references: "a.md" } as never, [root])).rejects.toThrow("128");
      await expect(resolveTranscriptFiles({ references: [123] } as never, [root])).rejects.toThrow("128");
      await expect(resolveTranscriptFiles({ references: Array(129).fill("a.md") }, [root])).rejects.toThrow("128");
    });

    it("enforces directory scoping, symlink confinement, and Claude scratchpad boundaries", async () => {
      const workspace = path.join(root, "ws");
      const outside = path.join(root, "outside");
      await mkdir(workspace);
      await mkdir(outside);
      await writeFile(path.join(workspace, "app.ts"), "export const x = 1;");
      await writeFile(path.join(outside, "secret.ts"), "export const secret = 1;");
      if (process.platform !== "win32") {
        await symlink(path.join(outside, "secret.ts"), path.join(workspace, "escape.ts"));
      }

      const restricted = await resolveTranscriptFiles(
        {
          references: [
            "app.ts:1:1",
            "app.ts:1:1",
            path.join(outside, "secret.ts"),
            ...(process.platform !== "win32" ? ["escape.ts"] : []),
          ],
        },
        [workspace, "relative/ignored-dir"],
        true,
      );
      expect(restricted.files).toEqual([
        { reference: "app.ts:1:1", path: path.join(workspace, "app.ts"), line: 1, column: 1, previewable: true },
      ]);

      // transcriptThreadDirectories deduplicates projectKey, worktreePath, and path
      const dirs = transcriptThreadDirectories({
        projectKey: workspace,
        linkedDirectories: [
          { id: "d1", label: "WS", kind: "worktree", path: workspace, worktreePath: path.join(root, "wt-1") },
          { id: "d2", label: "Rel", kind: "directory", path: "relative-ignored" },
        ],
      } as AppServerThreadSummary);
      expect(dirs).toEqual([workspace, path.join(root, "wt-1")]);

      // Empty thread directories -> isThreadWorkspaceFile is always false
      expect(
        await isThreadWorkspaceFile(
          path.join(workspace, "app.ts"),
          { id: "t1", source: "claude", linkedDirectories: [] } as unknown as AppServerThreadSummary,
          { tmpRoot: root, uid: 501 },
        ),
      ).toBe(false);
    });
  });
});
