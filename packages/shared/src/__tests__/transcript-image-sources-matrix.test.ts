import { describe, expect, it } from "vitest";
import {
  buildValidatedBase64ImageDataUrl,
  codexToolResultImageParts,
  extractDynamicToolCallImageParts,
  extractMcpToolResultContentImageParts,
  isLegacyPwrSnapMediaUrl,
  isPwrSnapResourceUri,
  isSafeRasterImageDataUrl,
  MAX_MCP_RESOURCE_IMAGE_BASE64_CHARS,
  MCP_RESOURCE_IMAGE_MIME_TYPES,
  normalizeLiveFallbackDynamicToolImageUrl,
  normalizeRenderableDynamicToolImageUrl,
  normalizeSafeToolImageUrl,
  parseTranscriptImageUrl,
  pwrSnapResourceLinkImageParts,
  pwrSnapToolImageParts,
  readLiveToolImageParts,
  TRANSCRIPT_IMAGE_PROTOCOL_SCHEME,
  transcriptImageUnavailableReason,
  unwrapTranscriptImageProtocolSourceUrl,
  type ParsedTranscriptImageUrl,
  type SafeToolImageUrlOptions,
} from "../transcript-image-sources";

const VALID_BASE64 = "iVBORw0KGgo=";
const VALID_LOCAL_PROTOCOL_URL =
  `${TRANSCRIPT_IMAGE_PROTOCOL_SCHEME}://file/${encodeURIComponent("file:///tmp/shot.png")}`;
const VALID_LOCAL_LABEL_PROTOCOL_URL =
  `${TRANSCRIPT_IMAGE_PROTOCOL_SCHEME}://file/${encodeURIComponent("relative/shot.png")}`;
const VALID_FEDERATED_PROTOCOL_URL =
  `${TRANSCRIPT_IMAGE_PROTOCOL_SCHEME}://federation/owner_a/${encodeURIComponent(VALID_LOCAL_PROTOCOL_URL)}`;
const INVALID_INNER_FEDERATED_PROTOCOL_URL =
  `${TRANSCRIPT_IMAGE_PROTOCOL_SCHEME}://federation/owner_a/${encodeURIComponent("file:///etc/passwd")}`;
const DOUBLE_FEDERATED_PROTOCOL_URL =
  `${TRANSCRIPT_IMAGE_PROTOCOL_SCHEME}://federation/owner_a/${encodeURIComponent(VALID_FEDERATED_PROTOCOL_URL)}`;

describe("transcript-image-sources exhaustive matrix", () => {
  describe("parseTranscriptImageUrl and unwrapTranscriptImageProtocolSourceUrl", () => {
    it("classifies every ParsedTranscriptImageUrl kind with exhaustive positive and negative controls", () => {
      const cases: Array<{
        label: string;
        input: string;
        expectedKind: ParsedTranscriptImageUrl["kind"];
        expectedUnwrap: string | undefined;
        assertExtra?: (parsed: ParsedTranscriptImageUrl) => void;
      }> = [
        {
          label: "local file:// wrapped in protocol URL",
          input: VALID_LOCAL_PROTOCOL_URL,
          expectedKind: "local-file",
          expectedUnwrap: "file:///tmp/shot.png",
          assertExtra: (parsed) => {
            expect(parsed.kind === "local-file" && parsed.fileUrl).toBe("file:///tmp/shot.png");
          },
        },
        {
          label: "local non-file source wrapped in protocol URL",
          input: VALID_LOCAL_LABEL_PROTOCOL_URL,
          expectedKind: "local-file",
          expectedUnwrap: "relative/shot.png",
          assertExtra: (parsed) => {
            expect(parsed.kind === "local-file" && parsed.fileUrl).toBeUndefined();
          },
        },
        {
          label: "federated URL wrapping valid local protocol URL",
          input: VALID_FEDERATED_PROTOCOL_URL,
          expectedKind: "federated",
          expectedUnwrap: "file:///tmp/shot.png",
          assertExtra: (parsed) => {
            expect(parsed.kind === "federated" && parsed.instanceId).toBe("owner_a");
            expect(parsed.kind === "federated" && parsed.ownerImage?.source).toBe("file:///tmp/shot.png");
          },
        },
        {
          label: "federated URL wrapping non-protocol inner payload has no ownerImage",
          input: INVALID_INNER_FEDERATED_PROTOCOL_URL,
          expectedKind: "federated",
          expectedUnwrap: "file:///etc/passwd",
          assertExtra: (parsed) => {
            expect(parsed.kind === "federated" && parsed.ownerImage).toBeUndefined();
            expect(parsed.kind === "federated" && parsed.ownerImageUrl).toBe("file:///etc/passwd");
          },
        },
        {
          label: "double-wrapped federated URL has no ownerImage",
          input: DOUBLE_FEDERATED_PROTOCOL_URL,
          expectedKind: "federated",
          expectedUnwrap: VALID_FEDERATED_PROTOCOL_URL,
          assertExtra: (parsed) => {
            expect(parsed.kind === "federated" && parsed.ownerImage).toBeUndefined();
          },
        },
        {
          label: "malformed protocol: unknown host",
          input: "pwragent-image://other/abc",
          expectedKind: "malformed-protocol",
          expectedUnwrap: undefined,
        },
        {
          label: "malformed protocol: local file with extra path segment",
          input: "pwragent-image://file/a/b",
          expectedKind: "malformed-protocol",
          expectedUnwrap: undefined,
        },
        {
          label: "malformed protocol: local file with empty segment",
          input: "pwragent-image://file/",
          expectedKind: "malformed-protocol",
          expectedUnwrap: undefined,
        },
        {
          label: "malformed protocol: local file with bad percent encoding",
          input: "pwragent-image://file/%E0%A4%A",
          expectedKind: "malformed-protocol",
          expectedUnwrap: undefined,
        },
        {
          label: "malformed protocol: local file with credentials",
          input: "pwragent-image://user:pass@file/abc",
          expectedKind: "malformed-protocol",
          expectedUnwrap: undefined,
        },
        {
          label: "malformed protocol: federation with missing second segment",
          input: "pwragent-image://federation/owner_only",
          expectedKind: "malformed-protocol",
          expectedUnwrap: undefined,
        },
        {
          label: "malformed protocol: federation with extra segment",
          input: "pwragent-image://federation/owner/a/extra",
          expectedKind: "malformed-protocol",
          expectedUnwrap: undefined,
        },
        {
          label: "malformed protocol: federation with credentials",
          input: "pwragent-image://user@federation/owner/a",
          expectedKind: "malformed-protocol",
          expectedUnwrap: undefined,
        },
        {
          label: "malformed protocol: federation with bad percent encoding",
          input: "pwragent-image://federation/owner/%E0%A4%A",
          expectedKind: "malformed-protocol",
          expectedUnwrap: undefined,
        },
        {
          label: "malformed protocol: leading space obfuscation",
          input: ` ${VALID_LOCAL_PROTOCOL_URL}`,
          expectedKind: "malformed-protocol",
          expectedUnwrap: undefined,
        },
        {
          label: "malformed protocol: trailing space obfuscation",
          input: `${VALID_LOCAL_PROTOCOL_URL} `,
          expectedKind: "malformed-protocol",
          expectedUnwrap: undefined,
        },
        {
          label: "malformed protocol: leading NUL obfuscation",
          input: `\u0000${VALID_LOCAL_PROTOCOL_URL}`,
          expectedKind: "malformed-protocol",
          expectedUnwrap: undefined,
        },
        {
          label: "malformed protocol: embedded tab in scheme",
          input: `pwr\tagent-image://file/${encodeURIComponent("file:///tmp/shot.png")}`,
          expectedKind: "malformed-protocol",
          expectedUnwrap: undefined,
        },
        {
          label: "malformed protocol: embedded CRLF in payload",
          input: `pwragent-image://file/abc\r\ndef`,
          expectedKind: "malformed-protocol",
          expectedUnwrap: undefined,
        },
        {
          label: "file URL",
          input: "file:///tmp/shot.png",
          expectedKind: "file",
          expectedUnwrap: undefined,
        },
        {
          label: "uppercase tab-obfuscated file URL",
          input: " FI\tLE:///etc/passwd",
          expectedKind: "file",
          expectedUnwrap: undefined,
        },
        {
          label: "inline raster data URL",
          input: `DATA:Image/PNG;base64,${VALID_BASE64}`,
          expectedKind: "inline-data",
          expectedUnwrap: undefined,
          assertExtra: (parsed) => {
            expect(parsed.kind === "inline-data" && parsed.mimeType).toBe("image/png");
          },
        },
        {
          label: "inline HTML data URL extracts text/html MIME",
          input: "data:text/html,<script>alert(1)</script>",
          expectedKind: "inline-data",
          expectedUnwrap: undefined,
          assertExtra: (parsed) => {
            expect(parsed.kind === "inline-data" && parsed.mimeType).toBe("text/html");
          },
        },
        {
          label: "inline data URL strips tabs and newlines inside MIME",
          input: `data:im\tage/we\nbp;base64,${VALID_BASE64}`,
          expectedKind: "inline-data",
          expectedUnwrap: undefined,
          assertExtra: (parsed) => {
            expect(parsed.kind === "inline-data" && parsed.mimeType).toBe("image/webp");
          },
        },
        {
          label: "remote https URL",
          input: "https://example.test/chart.png",
          expectedKind: "remote-http",
          expectedUnwrap: undefined,
          assertExtra: (parsed) => {
            expect(parsed.kind === "remote-http" && parsed.protocol).toBe("https:");
          },
        },
        {
          label: "remote http URL",
          input: "http://example.test/chart.png",
          expectedKind: "remote-http",
          expectedUnwrap: undefined,
          assertExtra: (parsed) => {
            expect(parsed.kind === "remote-http" && parsed.protocol).toBe("http:");
          },
        },
        {
          label: "malformed http URL falls back to other",
          input: "http://[invalid-ipv6",
          expectedKind: "other",
          expectedUnwrap: undefined,
        },
        {
          label: "blob URL",
          input: "blob:https://example.test/1234",
          expectedKind: "blob",
          expectedUnwrap: undefined,
        },
        {
          label: "javascript URL is other",
          input: "javascript:alert(1)",
          expectedKind: "other",
          expectedUnwrap: undefined,
        },
        {
          label: "pwrsnap URI is other",
          input: "pwrsnap://capture/cap_1/composite",
          expectedKind: "other",
          expectedUnwrap: undefined,
        },
        {
          label: "leading colon without scheme is other",
          input: ":not-a-scheme",
          expectedKind: "other",
          expectedUnwrap: undefined,
        },
        {
          label: "overlong scheme (>32 chars) is other",
          input: `${"a".repeat(33)}://example.test/x.png`,
          expectedKind: "other",
          expectedUnwrap: undefined,
        },
        {
          label: "empty string is other",
          input: "",
          expectedKind: "other",
          expectedUnwrap: undefined,
        },
      ];

      const observedKinds = new Set<ParsedTranscriptImageUrl["kind"]>();
      let unwrappedCount = 0;
      let nonUnwrappedCount = 0;

      for (const entry of cases) {
        const parsed = parseTranscriptImageUrl(entry.input);
        expect(parsed.kind, entry.label).toBe(entry.expectedKind);
        expect(parsed.rawUrl, entry.label).toBe(entry.input);
        entry.assertExtra?.(parsed);
        observedKinds.add(parsed.kind);

        const unwrapped = unwrapTranscriptImageProtocolSourceUrl(entry.input);
        expect(unwrapped, entry.label).toBe(entry.expectedUnwrap);
        if (unwrapped !== undefined) unwrappedCount += 1;
        else nonUnwrappedCount += 1;
      }

      expect([...observedKinds].sort()).toEqual([
        "blob",
        "federated",
        "file",
        "inline-data",
        "local-file",
        "malformed-protocol",
        "other",
        "remote-http",
      ]);
      expect(unwrappedCount).toBeGreaterThan(0);
      expect(nonUnwrappedCount).toBeGreaterThan(0);
    });
  });

  describe("buildValidatedBase64ImageDataUrl and isSafeRasterImageDataUrl", () => {
    it("enforces raster MIME allowlist, base64 grammar, and 16 MiB MCP base64 budget", () => {
      const maxChars = MAX_MCP_RESOURCE_IMAGE_BASE64_CHARS;
      const exactBudgetBase64 = "A".repeat(maxChars);
      const overBudgetBase64 = "A".repeat(maxChars + 4);
      let builtAllowed = 0;
      let builtDenied = 0;

      for (const mime of MCP_RESOURCE_IMAGE_MIME_TYPES) {
        const built = buildValidatedBase64ImageDataUrl(`  ${mime.toUpperCase()}  `, ` ${VALID_BASE64}\n`);
        expect(built).toBe(`data:${mime};base64,${VALID_BASE64}`);
        expect(isSafeRasterImageDataUrl(built!)).toBe(true);
        builtAllowed += 1;
      }

      // Exact ceiling is accepted by both buildValidatedBase64ImageDataUrl and isSafeRasterImageDataUrl.
      const builtAtLimit = buildValidatedBase64ImageDataUrl("image/png", exactBudgetBase64);
      expect(builtAtLimit).toBe(`data:image/png;base64,${exactBudgetBase64}`);
      expect(isSafeRasterImageDataUrl(builtAtLimit!)).toBe(true);

      const rejectedBuildCases: Array<[string | undefined, string | undefined]> = [
        [undefined, VALID_BASE64],
        ["", VALID_BASE64],
        ["image/svg+xml", VALID_BASE64],
        ["text/html", VALID_BASE64],
        ["application/octet-stream", VALID_BASE64],
        ["image/png", undefined],
        ["image/png", ""],
        ["image/png", "   \n\t  "],
        ["image/png", "A"], // length % 4 === 1
        ["image/png", "AB=C"], // misplaced padding
        ["image/png", "not!valid@base64"],
        ["image/png", overBudgetBase64],
      ];

      for (const [mime, data] of rejectedBuildCases) {
        expect(buildValidatedBase64ImageDataUrl(mime, data)).toBeUndefined();
        builtDenied += 1;
      }

      expect(isSafeRasterImageDataUrl(`data:image/png;base64,${overBudgetBase64}`)).toBe(false);
      expect(isSafeRasterImageDataUrl("data:image/png;base64,A")).toBe(false);
      expect(isSafeRasterImageDataUrl(`data:image/png;base64, ${VALID_BASE64}`)).toBe(false);
      expect(isSafeRasterImageDataUrl(`data:image/svg+xml;base64,${VALID_BASE64}`)).toBe(false);
      expect(isSafeRasterImageDataUrl("data:image/png,raw-not-base64")).toBe(false);
      expect(isSafeRasterImageDataUrl("https://example.test/image.png")).toBe(false);

      expect(builtAllowed).toBe(MCP_RESOURCE_IMAGE_MIME_TYPES.size);
      expect(builtDenied).toBe(rejectedBuildCases.length);
    });
  });

  describe("normalizeSafeToolImageUrl Cartesian option matrix", () => {
    it("evaluates every SafeToolImageUrlOptions combination against every URL class", () => {
      const optionGrid: SafeToolImageUrlOptions[] = [];
      for (const allowFile of [false, true]) {
        for (const allowWindowsDrivePaths of [false, true]) {
          for (const allowInsecureHttp of [false, true]) {
            for (const allowProtocol of [undefined, "local-only", "all"] as const) {
              for (const allowPwrSnap of [false, true]) {
                optionGrid.push({
                  allowFile,
                  allowWindowsDrivePaths,
                  allowInsecureHttp,
                  allowProtocol,
                  allowPwrSnap,
                });
              }
            }
          }
        }
      }

      const rasterDataUrl = `data:image/png;base64,${VALID_BASE64}`;
      const svgDataUrl = `data:image/svg+xml;base64,${VALID_BASE64}`;
      const htmlDataUrl = "data:text/html;base64,PGh0bWw+";
      const httpsUrl = "https://example.test/shot.png";
      const httpUrl = "http://example.test/shot.png";
      const fileUrl = "file:///tmp/shot.png";
      const posixPath = "/tmp/shot.png";
      const windowsDrivePath = "C:\\work\\shot #1?.png";
      const pwrSnapUri = "pwrsnap://capture/cap_1/composite";
      const legacyPwrSnapUrl = "http://127.0.0.1:51729/media?grant=abc";

      const urlCases: Array<{
        label: string;
        input: string | undefined;
        expected: (opts: SafeToolImageUrlOptions) => string | undefined;
      }> = [
        { label: "undefined", input: undefined, expected: () => undefined },
        { label: "blank", input: "   ", expected: () => undefined },
        { label: "raster data URL", input: rasterDataUrl, expected: () => rasterDataUrl },
        { label: "SVG data URL", input: svgDataUrl, expected: () => undefined },
        { label: "HTML data URL", input: htmlDataUrl, expected: () => undefined },
        { label: "https URL", input: httpsUrl, expected: () => httpsUrl },
        {
          label: "http URL",
          input: httpUrl,
          expected: (o) => (o.allowInsecureHttp === false ? undefined : httpUrl),
        },
        {
          label: "file URL",
          input: fileUrl,
          expected: (o) => (o.allowFile ? fileUrl : undefined),
        },
        {
          label: "relative file: without double slash",
          input: "file:relative.png",
          expected: () => undefined,
        },
        {
          label: "POSIX absolute path",
          input: posixPath,
          expected: (o) => (o.allowFile ? `file://${posixPath}` : undefined),
        },
        {
          label: "Windows drive path with special characters",
          input: windowsDrivePath,
          expected: (o) =>
            o.allowFile && o.allowWindowsDrivePaths
              ? "file:///C:/work/shot%20%231%3F.png"
              : undefined,
        },
        {
          label: "valid local protocol URL",
          input: VALID_LOCAL_PROTOCOL_URL,
          expected: (o) => (o.allowProtocol ? VALID_LOCAL_PROTOCOL_URL : undefined),
        },
        {
          label: "valid federated protocol URL",
          input: VALID_FEDERATED_PROTOCOL_URL,
          expected: (o) => (o.allowProtocol === "all" ? VALID_FEDERATED_PROTOCOL_URL : undefined),
        },
        {
          label: "federated protocol URL with non-protocol inner payload MUST be rejected even with allowProtocol=all",
          input: INVALID_INNER_FEDERATED_PROTOCOL_URL,
          expected: () => undefined,
        },
        {
          label: "double-wrapped federated protocol URL MUST be rejected even with allowProtocol=all",
          input: DOUBLE_FEDERATED_PROTOCOL_URL,
          expected: () => undefined,
        },
        {
          label: "malformed protocol URL",
          input: "pwragent-image://bogus/x",
          expected: () => undefined,
        },
        {
          label: "pwrsnap URI",
          input: pwrSnapUri,
          expected: (o) => (o.allowPwrSnap ? pwrSnapUri : undefined),
        },
        {
          label: "legacy pwrsnap loopback URL",
          input: legacyPwrSnapUrl,
          expected: (o) => (o.allowPwrSnap || o.allowInsecureHttp !== false ? legacyPwrSnapUrl : undefined),
        },
        { label: "blob URL", input: "blob:https://example.test/1", expected: () => undefined },
        { label: "javascript URL", input: "javascript:alert(1)", expected: () => undefined },
        { label: "leading NUL obfuscated https", input: `\u0000${httpsUrl}`, expected: () => undefined },
        { label: "embedded DEL control char", input: `https://example.test/\u007fshot.png`, expected: () => undefined },
        { label: "embedded tab control char", input: `https://example.test/\tshot.png`, expected: () => undefined },
        { label: "leading space obfuscation", input: ` ${httpsUrl}`, expected: () => undefined },
      ];

      let allowed = 0;
      let denied = 0;

      for (const opts of optionGrid) {
        for (const testCase of urlCases) {
          const expected = testCase.expected(opts);
          const actual = normalizeSafeToolImageUrl(testCase.input, opts);
          expect(actual, `${testCase.label} with ${JSON.stringify(opts)}`).toBe(expected);
          if (actual !== undefined) allowed += 1;
          else denied += 1;
        }
      }

      expect(optionGrid.length).toBe(48);
      expect(allowed).toBeGreaterThan(0);
      expect(denied).toBeGreaterThan(0);
    });

    it("enforces distinct policies between normalizeRenderableDynamicToolImageUrl and normalizeLiveFallbackDynamicToolImageUrl", () => {
      expect(normalizeRenderableDynamicToolImageUrl(VALID_LOCAL_PROTOCOL_URL)).toBe(VALID_LOCAL_PROTOCOL_URL);
      expect(normalizeRenderableDynamicToolImageUrl(VALID_FEDERATED_PROTOCOL_URL)).toBeUndefined();
      expect(normalizeRenderableDynamicToolImageUrl("file:///tmp/shot.png")).toBe("file:///tmp/shot.png");
      expect(normalizeRenderableDynamicToolImageUrl("/tmp/shot.png")).toBe("file:///tmp/shot.png");
      expect(normalizeRenderableDynamicToolImageUrl("http://example.test/a.png")).toBe("http://example.test/a.png");

      expect(normalizeLiveFallbackDynamicToolImageUrl(VALID_LOCAL_PROTOCOL_URL)).toBe(VALID_LOCAL_PROTOCOL_URL);
      expect(normalizeLiveFallbackDynamicToolImageUrl(VALID_FEDERATED_PROTOCOL_URL)).toBe(VALID_FEDERATED_PROTOCOL_URL);
      expect(normalizeLiveFallbackDynamicToolImageUrl(INVALID_INNER_FEDERATED_PROTOCOL_URL)).toBeUndefined();
      expect(normalizeLiveFallbackDynamicToolImageUrl("file:///tmp/shot.png")).toBeUndefined();
      expect(normalizeLiveFallbackDynamicToolImageUrl("http://example.test/a.png")).toBe("http://example.test/a.png");
      expect(normalizeLiveFallbackDynamicToolImageUrl("https://example.test/a.png")).toBe("https://example.test/a.png");
      expect(normalizeLiveFallbackDynamicToolImageUrl("pwrsnap://capture/c1/img")).toBeUndefined();
    });
  });

  describe("tool-image extractors and PwrSnap URI classifiers", () => {
    it("reads live tool image parts with strict URL validation, deduplication, and positive finite dimensions", () => {
      const dataUrl = `data:image/png;base64,${VALID_BASE64}`;
      const result = readLiveToolImageParts([
        null,
        "bad",
        { type: "text", url: dataUrl },
        { type: "image", url: "javascript:alert(1)" },
        { type: "image", url: INVALID_INNER_FEDERATED_PROTOCOL_URL },
        {
          type: "image",
          url: dataUrl,
          alt: "Chart",
          sourceUrl: "file:///tmp/chart.png",
          unavailableReason: "expired",
          width: 640,
          height: 480,
        },
        {
          type: "image",
          url: dataUrl,
          alt: "duplicate should be dropped",
        },
        {
          type: "image",
          url: VALID_FEDERATED_PROTOCOL_URL,
          width: 0,
          height: -5,
        },
        {
          type: "image",
          url: "https://example.test/photo.png",
          width: Number.NaN,
          height: Number.POSITIVE_INFINITY,
        },
      ]);

      expect(result).toEqual([
        {
          type: "image",
          url: dataUrl,
          alt: "Chart",
          sourceUrl: "file:///tmp/chart.png",
          unavailableReason: "expired",
          width: 640,
          height: 480,
        },
        { type: "image", url: VALID_FEDERATED_PROTOCOL_URL },
        { type: "image", url: "https://example.test/photo.png" },
      ]);
      expect(readLiveToolImageParts("not-an-array")).toEqual([]);
    });

    it("extracts MCP, dynamic tool, and Codex tool result image parts across all block encodings", () => {
      const expectedDataUrl = `data:image/png;base64,${VALID_BASE64}`;
      const webpDataUrl = `data:image/webp;base64,${VALID_BASE64}`;
      const mcpParts = extractMcpToolResultContentImageParts({
        server: "vision",
        tool: "capture",
        result: {
          content: [
            null,
            { type: "text", text: "ignored" },
            { type: "image", data: VALID_BASE64, mimeType: "image/png" },
            { type: "image", data: VALID_BASE64, mimeType: "image/svg+xml" },
            {
              type: "text",
              text: JSON.stringify({
                content: [
                  { type: "image", data: VALID_BASE64, mime_type: "image/webp" },
                  { type: "image", data: VALID_BASE64, mimeType: "image/png" }, // duplicate
                ],
              }),
            },
            { type: "text", text: "{\"content\": malformed json" },
          ],
        },
      });

      expect(mcpParts).toEqual([
        { type: "image", url: expectedDataUrl, alt: "vision/capture result" },
        { type: "image", url: webpDataUrl, alt: "vision/capture result" },
      ]);

      // Default dynamic tool extractor accepts only safe raster data URLs
      const dynamicDefaultParts = extractDynamicToolCallImageParts({
        tool: "snap",
        contentItems: [
          null,
          { type: "inputText", text: "ignored" },
          { type: "inputImage", imageUrl: expectedDataUrl, alt: "A" },
          { type: "input_image", image_url: "https://example.test/blocked-by-default.png" },
          { type: "inputImage", imageUrl: "javascript:alert(1)" },
          { type: "inputImage", imageUrl: expectedDataUrl, alt: "duplicate" },
        ],
      });
      expect(dynamicDefaultParts).toEqual([
        { type: "image", url: expectedDataUrl, alt: "A" },
      ]);

      // Custom normalizer (e.g. normalizeRenderableDynamicToolImageUrl) enables protocol/http URLs
      const dynamicCustomParts = extractDynamicToolCallImageParts(
        {
          tool_name: "render",
          content_items: [
            { type: "input_image", image_url: VALID_LOCAL_PROTOCOL_URL },
            { type: "inputImage", imageUrl: "https://example.test/c.png", alt: "C" },
            { type: "inputImage", imageUrl: VALID_FEDERATED_PROTOCOL_URL },
          ],
        },
        undefined,
        { normalizeImageUrl: normalizeRenderableDynamicToolImageUrl },
      );
      expect(dynamicCustomParts).toEqual([
        { type: "image", url: VALID_LOCAL_PROTOCOL_URL, alt: "render result" },
        { type: "image", url: "https://example.test/c.png", alt: "C" },
      ]);

      expect(codexToolResultImageParts({
        type: "mcpToolCall",
        tool: "shot",
        result: { content: [{ type: "image", data: VALID_BASE64, mimeType: "image/png" }] },
      })).toEqual([{ type: "image", url: expectedDataUrl, alt: "shot result" }]);

      expect(
        codexToolResultImageParts(
          {
            type: "dynamic_tool_call",
            tool: "dyn",
            content_items: [{ type: "input_image", image_url: "https://example.test/dyn.png" }],
          },
          { normalizeDynamicImageUrl: normalizeRenderableDynamicToolImageUrl },
        ),
      ).toEqual([{ type: "image", url: "https://example.test/dyn.png", alt: "dyn result" }]);

      expect(codexToolResultImageParts({ type: "commandExecution" })).toEqual([]);
    });

    it("extracts PwrSnap resource links and validates PwrSnap URI boundaries", () => {
      const pwrSnapUri = "pwrsnap://capture/cap_1/composite";
      const legacyUrl = "http://127.0.0.1:51729/media?grant=123";

      expect(pwrSnapResourceLinkImageParts({
        content: [
          { type: "resource_link", uri: pwrSnapUri, mimeType: "image/png", name: "Composite" },
          { type: "resource_link", uri: "pwrsnap://capture/cap_2/audio", mimeType: "audio/mpeg" },
          {
            type: "text",
            text: JSON.stringify({
              source: { connectionId: "pwrsnap" },
              result: {
                content: [
                  { type: "resource_link", uri: legacyUrl, mimeType: "image/jpeg", title: "Legacy" },
                ],
              },
            }),
          },
          { type: "text", text: "pwrsnap: not valid json {" },
        ],
      })).toEqual([
        { type: "image", url: pwrSnapUri, alt: "Composite" },
        { type: "image", url: legacyUrl, alt: "Legacy" },
      ]);

      expect(pwrSnapToolImageParts({
        type: "dynamicToolCall",
        contentItems: [
          {
            type: "inputText",
            text: JSON.stringify({
              content: [{ type: "resource_link", uri: pwrSnapUri, mimeType: "image/webp" }],
            }),
          },
        ],
      })).toEqual([{ type: "image", url: pwrSnapUri }]);

      expect(pwrSnapToolImageParts({ type: "unknownTool" })).toEqual([]);

      // Boundary checks on isPwrSnapResourceUri and isLegacyPwrSnapMediaUrl
      expect(isPwrSnapResourceUri(pwrSnapUri)).toBe(true);
      expect(isPwrSnapResourceUri("pwrsnap://user@capture/cap_1")).toBe(false);
      expect(isPwrSnapResourceUri("pwrsnap://user:pass@capture/cap_1")).toBe(false);
      expect(isPwrSnapResourceUri("pwrsnap:///no-host")).toBe(false);
      expect(isPwrSnapResourceUri(`pwrsnap://capture/${"a".repeat(2040)}`)).toBe(false);
      expect(isPwrSnapResourceUri("not a url")).toBe(false);

      expect(isLegacyPwrSnapMediaUrl(legacyUrl)).toBe(true);
      expect(isLegacyPwrSnapMediaUrl("http://127.0.0.1:51729/other")).toBe(false);
      expect(isLegacyPwrSnapMediaUrl("https://127.0.0.1:51729/media")).toBe(false);
      expect(isLegacyPwrSnapMediaUrl("data:image/png;base64,AAAA")).toBe(false);
      expect(isLegacyPwrSnapMediaUrl("not a url")).toBe(false);

      expect(transcriptImageUnavailableReason({ url: pwrSnapUri })).toBe("PwrSnap image unavailable.");
      expect(transcriptImageUnavailableReason({ url: legacyUrl })).toBe("PwrSnap image unavailable.");
      expect(transcriptImageUnavailableReason({ url: "https://example.test/ok.png" })).toBeUndefined();
      expect(
        transcriptImageUnavailableReason({ url: "https://example.test/ok.png", unavailableReason: "Custom reason" }),
      ).toBe("Custom reason");
    });
  });
});
