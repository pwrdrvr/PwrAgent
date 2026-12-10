import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_HOST,
  DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_PORT,
  parseLegacyOutpostModelProxyInput,
  redactOutpostModelProxyPath,
  validateOutpostModelProxies,
  validateOutpostModelProxyListenHost,
  validateOutpostModelProxyListenPort,
  validateOutpostModelProxyPlaceholder,
  validateOutpostModelProxyUpstreamUrl,
} from "../outpost-model-proxy";

describe("outpost-model-proxy validation", () => {
  it("defaults listen host and port to loopback 127.0.0.1:8787", () => {
    expect(validateOutpostModelProxyListenHost(undefined)).toBe(DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_HOST);
    expect(validateOutpostModelProxyListenHost("")).toBe("127.0.0.1");
    expect(validateOutpostModelProxyListenHost("localhost")).toBe("127.0.0.1");
    expect(validateOutpostModelProxyListenHost("::1")).toBe("::1");
    expect(validateOutpostModelProxyListenHost("[::1]")).toBe("::1");
    expect(validateOutpostModelProxyListenHost("::0001")).toBe("::1");
    expect(validateOutpostModelProxyListenHost("[0:0:0:0:0:0:0:1]")).toBe("::1");
    expect(validateOutpostModelProxyListenHost("fe80::1")).toBe("fe80::1");
    expect(validateOutpostModelProxyListenHost("FE80:0000:0000:0000:0000:0000:0000:0001")).toBe("fe80::1");
    expect(validateOutpostModelProxyListenHost("2001:0db8:0000:0001:0001:0001:0001:0001")).toBe("2001:db8:0:1:1:1:1:1");
    expect(validateOutpostModelProxyListenHost("2001:db8:0:0:1:0:0:1")).toBe("2001:db8::1:0:0:1");
    expect(validateOutpostModelProxyListenHost("::ffff:127.0.0.1")).toBe("::ffff:127.0.0.1");
    expect(validateOutpostModelProxyListenHost("::ffff:7f00:0001")).toBe("::ffff:127.0.0.1");
    expect(validateOutpostModelProxyListenHost("172.17.0.1")).toBe("172.17.0.1");
    expect(validateOutpostModelProxyListenPort(undefined)).toBe(DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_PORT);
    expect(validateOutpostModelProxyListenPort(8787)).toBe(8787);
  });

  it("canonicalizes equivalent IPv6 spellings to a single RFC 5952 representation", () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: 0xffff }), { minLength: 8, maxLength: 8 }),
        fc.boolean(),
        (hextets, uppercase) => {
          // Exclude unspecified / IPv4-mapped unspecified wildcards.
          const isAllZero = hextets.every((g) => g === 0);
          const isMappedZero =
            hextets[0] === 0 && hextets[1] === 0 && hextets[2] === 0 && hextets[3] === 0
            && hextets[4] === 0 && hextets[5] === 0xffff && hextets[6] === 0 && hextets[7] === 0;
          fc.pre(!isAllZero && !isMappedZero);

          const padded = hextets
            .map((g) => g.toString(16).padStart(4, "0"))
            .join(":");
          const unpadded = hextets
            .map((g) => g.toString(16))
            .join(":");
          const variant = uppercase ? `[${padded.toUpperCase()}]` : padded;
          const a = validateOutpostModelProxyListenHost(variant);
          const b = validateOutpostModelProxyListenHost(unpadded);
          expect(a).toBe(b);
          // Idempotent.
          expect(validateOutpostModelProxyListenHost(a)).toBe(a);
        },
      ),
    );
  });

  it.each([
    "0.0.0.0",
    "00.0.0.0",
    "0.0.0.00",
    "::",
    "[::]",
    "::0",
    "[::0]",
    "0::0",
    "0000::",
    "*",
    "0:0:0:0:0:0:0:0",
    "[0:0:0:0:0:0:0:0]",
    "::0.0.0.0",
    "::ffff:0.0.0.0",
    "::ffff:0:0",
    "0:0:0:0:0:ffff:0.0.0.0",
  ])(
    "rejects wildcard listen host %s so proxies are never exposed to the LAN",
    (host) => {
      expect(() => validateOutpostModelProxyListenHost(host)).toThrow(/wildcard/i);
    },
  );

  it.each([":::", "1::2::3", "1:2:3", "gggg::1", "0127.0.0.1", "256.0.0.1"])(
    "rejects malformed or non-canonical IP listen host %s",
    (host) => {
      expect(() => validateOutpostModelProxyListenHost(host)).toThrow();
    },
  );

  it("rejects every zero-padded IPv6 unspecified address representation", () => {
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom("0", "00", "000", "0000"), { minLength: 8, maxLength: 8 }),
        fc.boolean(),
        (groups, bracketed) => {
          const raw = groups.join(":");
          const candidate = bracketed ? `[${raw}]` : raw;
          expect(() => validateOutpostModelProxyListenHost(candidate)).toThrow(/wildcard/i);
        },
      ),
    );
  });

  it("rejects upstream URLs with credentials, query strings, fragments, or non-http schemes", () => {
    expect(validateOutpostModelProxyUpstreamUrl("https://api.example.com/v1/")).toBe("https://api.example.com/v1");
    expect(() => validateOutpostModelProxyUpstreamUrl("https://user:secret@api.example.com/v1")).toThrow(/Secure Storage/i);
    expect(() => validateOutpostModelProxyUpstreamUrl("https://api.example.com/v1?key=1")).toThrow(/query/i);
    expect(() => validateOutpostModelProxyUpstreamUrl("https://api.example.com/v1#frag")).toThrow(/fragment/i);
    expect(() => validateOutpostModelProxyUpstreamUrl("file:///etc/passwd")).toThrow(/http or https/i);
  });

  it("rejects unsafe or too-short placeholder tokens", () => {
    expect(validateOutpostModelProxyPlaceholder("ph_0123456789abcdef")).toBe("ph_0123456789abcdef");
    for (const bad of ["short", "..", ".", "ph_a/b/c", "ph_a%2fb", "ph_a b c", "ph_a?x=1"]) {
      expect(() => validateOutpostModelProxyPlaceholder(bad)).toThrow();
    }
  });

  it("validates a list of proxy entries and rejects duplicate IDs or invalid peer IDs", () => {
    const valid = validateOutpostModelProxies([
      {
        id: "refuseless",
        name: "Refuseless",
        authorizedPeerId: "4f9b407d-2bb9-4893-9b98-28b88952a3de",
        upstreamUrl: "https://api.refuseless.invalid/v1/",
      },
    ]);
    expect(valid).toEqual([
      {
        id: "refuseless",
        name: "Refuseless",
        enabled: true,
        authorizedPeerId: "4f9b407d-2bb9-4893-9b98-28b88952a3de",
        upstreamUrl: "https://api.refuseless.invalid/v1",
        listenHost: "127.0.0.1",
        listenPort: 8787,
      },
    ]);
    expect(() => validateOutpostModelProxies([
      { id: "refuseless", name: "A", authorizedPeerId: "bad peer id with spaces", upstreamUrl: "https://a.invalid/v1" },
    ])).toThrow(/Federation instance ID/i);
    expect(() => validateOutpostModelProxies([
      { id: "dup", name: "A", authorizedPeerId: "4f9b407d-2bb9-4893-9b98-28b88952a3de", upstreamUrl: "https://a.invalid/v1" },
      { id: "dup", name: "B", authorizedPeerId: "4f9b407d-2bb9-4893-9b98-28b88952a3de", upstreamUrl: "https://b.invalid/v1" },
    ])).toThrow(/used twice/i);
  });

  it("never leaks the leading placeholder segment in redacted paths", () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^ph_[0-9a-f]{12,24}$/u),
        fc.constantFrom("/v1/responses", "/v1/models", "/models?limit=10", ""),
        (token, suffix) => {
          const redacted = redactOutpostModelProxyPath(`/${token}${suffix}`);
          expect(redacted).not.toContain(token);
          expect(redacted).toBe(`/<token>${suffix}`);
        },
      ),
    );
  });
});

describe("parseLegacyOutpostModelProxyInput", () => {
  it("migrates legacy .env files while refusing plaintext API keys and wildcard hosts", () => {
    const parsed = parseLegacyOutpostModelProxyInput([
      "# legacy outpost stack",
      "MODEL_PROXY_UPSTREAM=https://api.refuseless.invalid/v1/",
      "MODEL_PROXY_PLACEHOLDER=ph_legacy0123456789abcdef",
      "MODEL_PROXY_LISTEN=0.0.0.0:8788",
      "MODEL_PROXY_API_KEY=sk-must-never-be-copied",
    ].join("\n"));

    expect(parsed.upstreamUrl).toBe("https://api.refuseless.invalid/v1");
    expect(parsed.placeholder).toBe("ph_legacy0123456789abcdef");
    expect(parsed.listenHost).toBe("127.0.0.1");
    expect(parsed.listenPort).toBe(8788);
    expect(parsed.warnings.some((w) => w.includes("MODEL_PROXY_API_KEY"))).toBe(true);
    expect(parsed.warnings.some((w) => /wildcard/i.test(w))).toBe(true);
    expect(JSON.stringify(parsed)).not.toContain("sk-must-never-be-copied");
  });

  it("extracts id, name, port, and placeholder from an Outpost config.toml provider block", () => {
    const parsed = parseLegacyOutpostModelProxyInput([
      "[[models.codex.providers]]",
      'id = "refuseless"',
      'name = "Refuseless (key proxy)"',
      'base_url = "http://pwragent-outpost-egress:8787/ph_existing0123456789/v1"',
    ].join("\n"));

    expect(parsed).toEqual({
      id: "refuseless",
      name: "Refuseless (key proxy)",
      listenPort: 8787,
      placeholder: "ph_existing0123456789",
      warnings: [],
    });
  });

  it("accepts a standalone Outpost base_url or raw placeholder token", () => {
    expect(
      parseLegacyOutpostModelProxyInput("http://127.0.0.1:9191/ph_standalone1234/v1"),
    ).toEqual({
      listenPort: 9191,
      placeholder: "ph_standalone1234",
      warnings: [],
    });
    expect(
      parseLegacyOutpostModelProxyInput("ph_onlyplaceholder99"),
    ).toEqual({
      placeholder: "ph_onlyplaceholder99",
      warnings: [],
    });
  });
});
