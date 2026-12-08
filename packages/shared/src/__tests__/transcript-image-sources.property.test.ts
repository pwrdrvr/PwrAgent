import fc from "fast-check";
import { expect, it, vi } from "vitest";
import {
  assertNever,
  codexToolResultImageParts,
  isLegacyPwrSnapMediaUrl,
  normalizeLiveFallbackDynamicToolImageUrl,
  normalizeRenderableDynamicToolImageUrl,
  parseTranscriptImageUrl,
  pwrSnapToolImageParts,
  TRANSCRIPT_IMAGE_PROTOCOL_SCHEME,
  transcriptImageUnavailableReason,
  unwrapTranscriptImageProtocolSourceUrl,
  type ParsedTranscriptImageUrl,
} from "../transcript-image-sources";

it.each([
  ["C:\\shots\\chart #%25.png", "file:///C:/shots/chart%20%23%2525.png"],
  ["d:/shots/chart.png", "file:///d:/shots/chart.png"],
])("normalizes the drive-qualified tool image path %s only for materialization", (input, expected) => {
  expect(normalizeRenderableDynamicToolImageUrl(input, true)).toBe(expected);
  expect(normalizeLiveFallbackDynamicToolImageUrl(input)).toBeUndefined();
});

it("does not reinterpret a Windows drive path as a POSIX owner file", () => {
  expect(normalizeRenderableDynamicToolImageUrl("D:\\screenshots\\chart.png")).toBeUndefined();
});

it("deduplicates equivalent drive paths and file URLs in a tool result", () => {
  const images = codexToolResultImageParts({
    type: "dynamicToolCall",
    tool: "capture",
    contentItems: [
      { type: "inputImage", imageUrl: "C:\\shots\\.\\chart #%25.png" },
      { type: "inputImage", imageUrl: "file:///C:/shots/chart%20%23%2525.png" },
    ],
  }, { normalizeDynamicImageUrl: (value) => normalizeRenderableDynamicToolImageUrl(value, true) });
  expect(images).toEqual([
    { type: "image", url: "file:///C:/shots/chart%20%23%2525.png", alt: "capture result" },
  ]);
});

it.each([
  "C:chart.png",
  "\\shots\\chart.png",
  "\\\\server\\share\\chart.png",
  "\\\\?\\C:\\shots\\chart.png",
  "\tC:\\shots\\chart.png",
  "C:\\shots\\bad\nchart.png",
])("rejects the ambiguous or unsafe drive-path input %j", (input) => {
  expect(normalizeRenderableDynamicToolImageUrl(input, true)).toBeUndefined();
});

// Shared has no DOM or Node types. Use the runtime's WHATWG parser as the oracle.
declare const URL: new (value: string) => {
  origin: string;
  pathname: string;
  protocol: string;
  host: string;
  username: string;
  password: string;
};

const legacyUrls = fc.tuple(
  fc.constantFrom("http://", "HTTPS://", "hTt\tP:\\\\", "http:"),
  fc.constantFrom("127.0.0.1", "127.1", "0x7f.1", "2130706433", "%31%32%37.0.0.1", "localhost"),
  fc.constantFrom(":51729", ":051729", ":51728", ""),
  fc.constantFrom("/media", "/tmp/%2e%2e/media", "\\tmp\\..\\media", "/%6dedia", "/media/"),
  fc.string(),
).map(([scheme, host, port, path, query]) =>
  ` \u0000${scheme}${host}${port}${path}?${encodeURIComponent(query)}#fragment\n`);

const imageUrls = fc.oneof(
  legacyUrls,
  fc.tuple(fc.constantFrom("data:", " DATA:", "da\tta:", "pwrsnap://capture/", "mcp-resource:"), fc.string())
    .map(([prefix, suffix]) => `${prefix}${suffix}`),
  fc.constantFrom(
    "data://127.0.0.1:51729/media",
    "data:image/png;base64,",
    "blob:http://127.0.0.1:51729/media",
    "javascript:alert(1)",
    "pwragent-image://file/image",
    "file:///tmp/image.png",
    "https://example.org/image.png",
    " PW\tRSNAP://capture/image ",
    "pwrsnap://user:password@capture/image",
    "http://[invalid]/media",
  ),
  fc.string(),
);

it("agrees with WHATWG URL classification for transcript image fallbacks", () => {
  fc.assert(fc.property(imageUrls, fc.constantFrom(undefined, "", "Owner could not read the image."), (url, reason) => {
    let parsed: InstanceType<typeof URL> | undefined;
    try { parsed = new URL(url); } catch { /* Invalid inputs have no URL classification. */ }
    const legacy = parsed?.origin === "http://127.0.0.1:51729" && parsed.pathname === "/media";
    const resource = url.length <= 2048 && parsed?.protocol === "pwrsnap:"
      && Boolean(parsed.host) && !parsed.username && !parsed.password;

    expect(isLegacyPwrSnapMediaUrl(url)).toBe(legacy);
    expect(transcriptImageUnavailableReason({ url, unavailableReason: reason }))
      .toBe(reason || (legacy || resource ? "PwrSnap image unavailable." : undefined));
  }));
});

it.each([
  [2047, "PwrSnap image unavailable."],
  [2048, "PwrSnap image unavailable."],
  [2049, undefined],
])("applies the fallback length limit to a %i-character PwrSnap resource URL", (length, reason) => {
  const prefix = "pwrsnap://capture/";
  const url = prefix + "a".repeat(length - prefix.length);
  expect(transcriptImageUnavailableReason({ url })).toBe(reason);
});

it("keeps the older-peer fallback for normalized loopback URLs with long signatures", () => {
  const url = ` \u0000Ht\tTP:\\\\0x7f.1:051729\\tmp\\%2E%2e\\media?signature=${"a".repeat(2048)}#fragment `;
  expect(transcriptImageUnavailableReason({ url })).toBe("PwrSnap image unavailable.");
});

it("does not parse a large inline data URL to decide PwrSnap availability", () => {
  const url = `data:image/png;base64,${"A".repeat(2048)}`;
  let parses = 0;
  vi.stubGlobal("URL", new Proxy(URL, {
    construct(target, args, newTarget) {
      parses += 1;
      return Reflect.construct(target, args, newTarget);
    },
  }));
  try {
    expect(transcriptImageUnavailableReason({ url })).toBeUndefined();
    expect(parseTranscriptImageUrl(url)).toEqual({
      kind: "inline-data",
      mimeType: "image/png",
      rawUrl: url,
    });
    expect(parses).toBe(0);
  } finally {
    vi.unstubAllGlobals();
  }
});

// Compile-time exhaustiveness proof for ParsedTranscriptImageUrl consumers.
function _classifyImageUrlKind(parsed: ParsedTranscriptImageUrl): string {
  switch (parsed.kind) {
    case "local-file":
    case "federated":
    case "malformed-protocol":
    case "file":
    case "inline-data":
    case "remote-http":
    case "blob":
    case "other":
      return parsed.kind;
    default:
      return assertNever(parsed, "_classifyImageUrlKind");
  }
}

type ParsedWithHypotheticalVariant =
  | ParsedTranscriptImageUrl
  | { kind: "hypothetical-cdn"; rawUrl: string };

function _missingVariantFails(parsed: ParsedWithHypotheticalVariant): string {
  switch (parsed.kind) {
    case "local-file":
    case "federated":
    case "malformed-protocol":
    case "file":
    case "inline-data":
    case "remote-http":
    case "blob":
    case "other":
      return parsed.kind;
    default:
      // @ts-expect-error Adding a ParsedTranscriptImageUrl variant fails exhaustive switches.
      return assertNever(parsed, "_missingVariantFails");
  }
}

void _classifyImageUrlKind;
void _missingVariantFails;

const arbSafePeerId = fc.stringMatching(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,23}$/);
const arbFileImageUrl = fc.tuple(
  fc.constantFrom("file:///tmp/", "file:///Users/pat/shots/", "file:///C:/Users/pat/"),
  fc.stringMatching(/^[a-zA-Z0-9][a-zA-Z0-9._ -]{0,16}$/),
  fc.constantFrom(".png", ".svg", ".jpg", ".webp"),
  fc.constantFrom("", "?v=1", "#top"),
).map(([prefix, name, ext, suffix]) => `${prefix}${encodeURIComponent(name)}${ext}${suffix}`);

it("round-trips local and federated pwragent-image:// URLs and unwraps their source URL", () => {
  fc.assert(
    fc.property(arbSafePeerId, arbFileImageUrl, (instanceId, fileUrl) => {
      const localUrl = `${TRANSCRIPT_IMAGE_PROTOCOL_SCHEME}://file/${encodeURIComponent(fileUrl)}`;
      const parsedLocal = parseTranscriptImageUrl(localUrl);
      expect(parsedLocal).toEqual({
        kind: "local-file",
        source: fileUrl,
        fileUrl,
        rawUrl: localUrl,
      });
      expect(unwrapTranscriptImageProtocolSourceUrl(localUrl)).toBe(fileUrl);

      const federatedUrl =
        `${TRANSCRIPT_IMAGE_PROTOCOL_SCHEME}://federation/${encodeURIComponent(instanceId)}/${encodeURIComponent(localUrl)}`;
      const parsedFederated = parseTranscriptImageUrl(federatedUrl);
      expect(parsedFederated).toEqual({
        kind: "federated",
        instanceId,
        ownerImageUrl: localUrl,
        ownerImage: parsedLocal,
        rawUrl: federatedUrl,
      });
      expect(unwrapTranscriptImageProtocolSourceUrl(federatedUrl)).toBe(fileUrl);
    }),
  );
});

it("classifies malformed, credentialed, or double-wrapped pwragent-image:// URLs safely", () => {
  const localUrl = `${TRANSCRIPT_IMAGE_PROTOCOL_SCHEME}://file/${encodeURIComponent("file:///tmp/shot.png")}`;
  const validFederated =
    `${TRANSCRIPT_IMAGE_PROTOCOL_SCHEME}://federation/owner_one/${encodeURIComponent(localUrl)}`;

  for (const malformed of [
    `${TRANSCRIPT_IMAGE_PROTOCOL_SCHEME}://file/`,
    `${TRANSCRIPT_IMAGE_PROTOCOL_SCHEME}://file/a/b`,
    `${TRANSCRIPT_IMAGE_PROTOCOL_SCHEME}://file/%E0%A4%A`,
    `${TRANSCRIPT_IMAGE_PROTOCOL_SCHEME}://user:pass@file/${encodeURIComponent("file:///tmp/shot.png")}`,
    `${TRANSCRIPT_IMAGE_PROTOCOL_SCHEME}://unknown/secret`,
    `${TRANSCRIPT_IMAGE_PROTOCOL_SCHEME}://federation/owner_only`,
    `${TRANSCRIPT_IMAGE_PROTOCOL_SCHEME}://federation/owner_one/a/extra`,
    `${TRANSCRIPT_IMAGE_PROTOCOL_SCHEME}://user@federation/owner_one/${encodeURIComponent(localUrl)}`,
    ` ${localUrl}`,
    `\u0000${validFederated}`,
    `pwr\tagent-image://file/${encodeURIComponent("file:///tmp/shot.png")}`,
    `PWR\r\nAGENT-IMAGE://federation/other-peer/${encodeURIComponent(localUrl)}`,
    `${localUrl} `,
    `${localUrl}\n`,
  ]) {
    expect(parseTranscriptImageUrl(malformed), malformed).toEqual({
      kind: "malformed-protocol",
      rawUrl: malformed,
    });
    expect(unwrapTranscriptImageProtocolSourceUrl(malformed), malformed).toBeUndefined();
  }

  // Double-wrapped federation URLs and whitespace-obfuscated inner URLs never populate ownerImage.
  for (const wrapped of [
    `${TRANSCRIPT_IMAGE_PROTOCOL_SCHEME}://federation/owner_two/${encodeURIComponent(validFederated)}`,
    `${TRANSCRIPT_IMAGE_PROTOCOL_SCHEME}://federation/owner_one/${encodeURIComponent(` ${localUrl}`)}`,
    `${TRANSCRIPT_IMAGE_PROTOCOL_SCHEME}://federation/owner_one/${encodeURIComponent(`pwr\tagent-image://file/shot.png`)}`,
  ]) {
    const parsedWrapped = parseTranscriptImageUrl(wrapped);
    expect(parsedWrapped.kind, wrapped).toBe("federated");
    if (parsedWrapped.kind === "federated") {
      expect(parsedWrapped.ownerImage, wrapped).toBeUndefined();
    }
  }
});

it("matches WHATWG URL scheme classification under leading C0/space, trailing space, and embedded tab/CR/LF obfuscation", () => {
  const arbObfuscatedPrefix = fc.constantFrom("", " ", "\u0000", " \t\u0001");
  const arbObfuscatedSuffix = fc.constantFrom("", " ", "\n", "\r\t");
  const arbCandidate = fc.oneof(
    fc.tuple(
      arbObfuscatedPrefix,
      fc.constantFrom(
        "pwragent-image://file/shot.png",
        "PWRAGENT-IMAGE://file/shot.png",
        "pwr\tagent-image://file/shot.png",
        "pwr\r\nagent-image://federation/other/pwragent-image%3A%2F%2Ffile%2Fshot.png",
        "file:///etc/passwd",
        "FILE:///etc/passwd",
        "fi\tle:///etc/passwd",
        "data:image/svg+xml,<svg/>",
        "DA\tTA:image/svg+xml,<svg/>",
        "blob:https://example.test/123",
        "https://example.test/img.png",
      ),
      arbObfuscatedSuffix,
    ).map(([prefix, body, suffix]) => `${prefix}${body}${suffix}`),
    imageUrls,
  );

  fc.assert(
    fc.property(arbCandidate, (candidate) => {
      let whatwgProtocol: string | undefined;
      try {
        whatwgProtocol = new URL(candidate).protocol;
      } catch {
        whatwgProtocol = undefined;
      }
      const parsed = parseTranscriptImageUrl(candidate);
      if (whatwgProtocol === `${TRANSCRIPT_IMAGE_PROTOCOL_SCHEME}:`) {
        expect(["local-file", "federated", "malformed-protocol"]).toContain(parsed.kind);
        const hasControlObfuscation =
          candidate.length > 0
          && (
            candidate.charCodeAt(0) <= 0x20
            || candidate.charCodeAt(candidate.length - 1) <= 0x20
            || /[\t\r\n]/.test(candidate)
          );
        if (hasControlObfuscation) {
          expect(parsed.kind).toBe("malformed-protocol");
        }
      } else if (whatwgProtocol === "file:") {
        expect(parsed.kind).toBe("file");
      } else if (whatwgProtocol === "data:") {
        expect(parsed.kind).toBe("inline-data");
      } else if (whatwgProtocol === "blob:") {
        expect(parsed.kind).toBe("blob");
      } else if (whatwgProtocol === "http:" || whatwgProtocol === "https:") {
        expect(parsed.kind).toBe("remote-http");
      }
    }),
  );
});

it("extracts and deduplicates Codex MCP and dynamic tool inline images identically across direct and JSON-wrapped results", () => {
  const validPngBase64 = "iVBORw0KGgo=";
  const mcpDirect = codexToolResultImageParts({
    type: "mcpToolCall",
    server: "browser",
    tool: "screenshot",
    result: {
      content: [
        { type: "image", mimeType: "image/png", data: validPngBase64 },
        { type: "image", mimeType: "image/png", data: validPngBase64 },
        { type: "image", mimeType: "image/svg+xml", data: validPngBase64 },
        { type: "image", mimeType: "image/png", data: "not base64!!!" },
      ],
    },
  });
  expect(mcpDirect).toEqual([
    {
      type: "image",
      url: `data:image/png;base64,${validPngBase64}`,
      alt: "browser/screenshot result",
    },
  ]);

  const mcpWrapped = codexToolResultImageParts({
    type: "mcpToolCall",
    tool: "capture",
    result: {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            content: [{ type: "image", mimeType: "IMAGE/PNG", data: validPngBase64 }],
          }),
        },
      ],
    },
  });
  expect(mcpWrapped).toEqual([
    {
      type: "image",
      url: `data:image/png;base64,${validPngBase64}`,
      alt: "capture result",
    },
  ]);

  const dynamicInline = codexToolResultImageParts({
    type: "dynamicToolCall",
    tool: "render_chart",
    contentItems: [
      { type: "inputImage", imageUrl: `data:image/png;base64,${validPngBase64}` },
      { type: "inputImage", imageUrl: "file:///etc/passwd" },
    ],
  });
  expect(dynamicInline).toEqual([
    {
      type: "image",
      url: `data:image/png;base64,${validPngBase64}`,
      alt: "render_chart result",
    },
  ]);

  // Snake_case and hyphenated item/content types normalize identically to camelCase.
  const snakeCaseMcp = codexToolResultImageParts({
    type: "mcp_tool_call",
    server_name: "browser",
    tool_name: "screenshot",
    result: {
      content: [{ type: "image", mime_type: "image/png", data: validPngBase64 }],
    },
  });
  expect(snakeCaseMcp).toEqual([
    {
      type: "image",
      url: `data:image/png;base64,${validPngBase64}`,
      alt: "browser/screenshot result",
    },
  ]);

  const snakeCaseDynamic = codexToolResultImageParts(
    {
      type: "dynamic_tool_call",
      tool_name: "render_chart",
      content_items: [
        { type: "input_image", image_url: "/tmp/chart.png" },
        { type: "input-image", image_url: "https://example.test/chart.png" },
      ],
    },
    { normalizeDynamicImageUrl: normalizeRenderableDynamicToolImageUrl },
  );
  expect(snakeCaseDynamic).toEqual([
    { type: "image", url: "file:///tmp/chart.png", alt: "render_chart result" },
    { type: "image", url: "https://example.test/chart.png", alt: "render_chart result" },
  ]);

  const liveFallbackDynamic = codexToolResultImageParts(
    {
      type: "dynamic-tool-call",
      tool_name: "render_chart",
      content_items: [
        { type: "input_image", image_url: "/tmp/chart.png" },
        { type: "input_image", image_url: "https://example.test/chart.png" },
      ],
    },
    { normalizeDynamicImageUrl: normalizeLiveFallbackDynamicToolImageUrl },
  );
  expect(liveFallbackDynamic).toEqual([
    { type: "image", url: "https://example.test/chart.png", alt: "render_chart result" },
  ]);

  const snakePwrSnap = pwrSnapToolImageParts({
    type: "dynamic_tool_call",
    content_items: [
      {
        type: "input_text",
        text: JSON.stringify({
          content: [{ type: "resource_link", uri: "pwrsnap://capture/1/img", mimeType: "image/png" }],
        }),
      },
    ],
  });
  expect(snakePwrSnap).toEqual([{ type: "image", url: "pwrsnap://capture/1/img" }]);
});
