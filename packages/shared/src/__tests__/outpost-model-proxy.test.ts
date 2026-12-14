import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_HOST,
  DEFAULT_OUTPOST_MODEL_PROXY_LISTEN_PORT,
  compareOutpostVersions,
  diagnoseOutpostModelProxySetup,
  isValidOutpostUpdateTargetVersion,
  MIN_OUTPOST_MODEL_SYNC_VERSION,
  parseLegacyOutpostModelProxyInput,
  redactOutpostModelProxyPath,
  validateOutpostModelProxies,
  validateOutpostModelProxyListenHost,
  validateOutpostModelProxyListenPort,
  validateOutpostModelProxyPlaceholder,
  validateOutpostModelProxyUpstreamUrl,
  type OutpostDiagnosticPeer,
} from "../outpost-model-proxy";
import { describeCodexModelProviderEntry } from "../provider-picker";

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

describe("outpost version comparison and update target validation", () => {
  it("validates strict semver and 'latest' while rejecting flags and shell syntax", () => {
    expect(isValidOutpostUpdateTargetVersion("latest")).toBe(true);
    expect(isValidOutpostUpdateTargetVersion("1.6.20")).toBe(true);
    expect(isValidOutpostUpdateTargetVersion("1.6.21-beta.1")).toBe(true);
    for (const bad of ["", "--global", "1.6", "v1.6.20", "https://evil.invalid/pkg.tgz", "1.6.20; rm -rf /", "file:../pkg"]) {
      expect(isValidOutpostUpdateTargetVersion(bad)).toBe(false);
    }
  });

  it("satisfies reflexivity, antisymmetry, and transitivity on generated semver tuples", () => {
    const ver = fc.tuple(fc.nat({ max: 20 }), fc.nat({ max: 20 }), fc.nat({ max: 20 }))
      .map(([a, b, c]) => `${a}.${b}.${c}`);
    fc.assert(fc.property(ver, ver, ver, (a, b, c) => {
      expect(compareOutpostVersions(a, a)).toBe(0);
      const ab = compareOutpostVersions(a, b)!;
      const ba = compareOutpostVersions(b, a)!;
      expect(ab).toBe(-ba === 0 ? 0 : -ba);
      const bc = compareOutpostVersions(b, c)!;
      const ac = compareOutpostVersions(a, c)!;
      if (ab <= 0 && bc <= 0) expect(ac).toBeLessThanOrEqual(0);
    }));
    expect(compareOutpostVersions("1.6.20-beta.1", "1.6.20")).toBe(-1);
    expect(compareOutpostVersions("1.6.15", "1.6.20")).toBe(-1);
  });
});

describe("diagnoseOutpostModelProxySetup", () => {
  const gatewayId = "pwr_3d822fab-1b7c-4f8e-9d5a-c765d818ad97";
  const outpostId = "4f9b407d-2bb9-4893-9b98-28b88952a3de";

  it("flags client-mode topology, outdated gateway, legacy Docker Outpost, and HTTP 403 placeholder rejections", () => {
    const peers: OutpostDiagnosticPeer[] = [
      {
        id: gatewayId,
        label: "Harold-Mac-Mini-M4",
        role: "gateway",
        status: "connected",
        capabilities: ["thread_navigation"],
        canRevoke: false,
      },
      {
        id: outpostId,
        label: "Docker smoke outpost",
        role: "client",
        permissionRole: "contained",
        status: "connected",
        capabilities: ["thread_navigation", "outpost_host_policy_v1"],
        canRevoke: false,
      },
    ];
    const diagnostics = diagnoseOutpostModelProxySetup({
      federationMode: "client",
      localAppVersion: "1.6.20",
      localMemberRole: "full",
      gatewayId,
      peers,
      proxies: [{
        id: "refuseless",
        name: "Refuseless",
        enabled: true,
        allOutposts: true,
        authorizedPeerId: "",
        listenHost: "127.0.0.1",
        listenPort: 8787,
      }],
      runtime: {
        proxies: [],
        listenerRejections: [{
          listenHost: "127.0.0.1",
          listenPort: 8787,
          rejectedCount: 12,
          lastReason: "bad_placeholder_or_path",
          lastRejectedAt: 1_700_000_000_000,
        }],
      },
    });

    const codes = diagnostics.map((d) => d.code);
    expect(codes).toContain("unmatched_placeholder_rejection");
    expect(codes).toContain("client_mode_topology");
    expect(codes).toContain("gateway_outdated");
    expect(codes).toContain("outpost_outdated");

    const clientDiag = diagnostics.find((d) => d.code === "client_mode_topology")!;
    expect(clientDiag.action).toBe("switch_to_dual");
    expect(clientDiag.remediation).toMatch(/Dual mode/i);
    // The summary stays short; the re-enroll walkthrough is behind "How to fix".
    expect(clientDiag.steps?.length).toBeGreaterThan(1);
    expect(clientDiag.steps?.join(" ")).toMatch(/host\.docker\.internal/);

    // Operator copy names the behavior, never the protocol identifiers.
    for (const diagnostic of diagnostics) {
      const copy = [diagnostic.title, diagnostic.detail, diagnostic.remediation ?? ""].join(" ");
      expect(copy).not.toMatch(/outpost_model_sync_v1|bad_placeholder_or_path/);
    }

    const outpostDiag = diagnostics.find((d) => d.code === "outpost_outdated")!;
    expect(outpostDiag.action).toBeUndefined();
    expect(outpostDiag.upgradeCommand).toContain("pwragent@1.6.20");
  });

  it("offers remote self-update only for directly enrolled writable npm Outposts with outpost_self_update_v1", () => {
    const npmOutpost: OutpostDiagnosticPeer = {
      id: outpostId,
      label: "Linux VM Outpost",
      role: "client",
      permissionRole: "contained",
      status: "connected",
      capabilities: ["outpost_model_sync_v1", "outpost_self_update_v1"],
      canRevoke: true,
      host: {
        appVersion: "1.6.20",
        outpost: { kind: "outpost", installKind: "npm", selfUpdateSupported: true },
      },
    };
    const dockerOutpost: OutpostDiagnosticPeer = {
      ...npmOutpost,
      id: "88888888-2bb9-4893-9b98-28b88952a3de",
      label: "Docker Outpost",
      capabilities: ["outpost_model_sync_v1"],
      host: {
        appVersion: "1.6.20",
        outpost: { kind: "outpost", installKind: "docker", selfUpdateSupported: false },
      },
    };
    const diagnostics = diagnoseOutpostModelProxySetup({
      federationMode: "dual",
      localAppVersion: "1.6.21",
      localMemberRole: "full",
      peers: [npmOutpost, dockerOutpost],
      proxies: [],
    });

    const npmDiag = diagnostics.find((d) => d.peerId === npmOutpost.id)!;
    expect(npmDiag.code).toBe("outpost_outdated");
    expect(npmDiag.action).toBe("update_outpost");
    expect(npmDiag.targetVersion).toBe("1.6.21");

    const dockerDiag = diagnostics.find((d) => d.peerId === dockerOutpost.id)!;
    expect(dockerDiag.code).toBe("outpost_outdated");
    expect(dockerDiag.action).toBeUndefined();
    expect(dockerDiag.remediation).toMatch(/Docker Outposts can't update in place/i);
  });

  it("names the sync release as the requirement, never the host's own version", () => {
    // Before: an Outpost without sync read "requires PwrAgent v1.6.22" when
    // the host ran 1.6.22, while its proxy row said "needs 1.6.20+". The
    // requirement is the sync release; the host's version is only the target.
    const ver = fc.tuple(fc.integer({ min: 1, max: 2 }), fc.nat({ max: 8 }), fc.nat({ max: 30 }))
      .map(([a, b, c]) => `${a}.${b}.${c}`);
    fc.assert(fc.property(ver, fc.option(ver, { nil: undefined }), fc.boolean(), (local, peerVersion, hasSync) => {
      const diagnostics = diagnoseOutpostModelProxySetup({
        federationMode: "gateway",
        localAppVersion: local,
        localMemberRole: "full",
        peers: [{
          id: outpostId,
          label: "Build runner",
          role: "client",
          permissionRole: "contained",
          status: "connected",
          capabilities: hasSync ? ["outpost_model_sync_v1"] : [],
          canRevoke: true,
          host: {
            ...(peerVersion ? { appVersion: peerVersion } : {}),
            outpost: { kind: "outpost", installKind: "npm", selfUpdateSupported: false },
          },
        }],
        proxies: [],
      });
      for (const diagnostic of diagnostics) {
        // Whatever the wording, a version stated as a requirement is the sync release.
        for (const match of diagnostic.detail.matchAll(/(?:needs|requires) PwrAgent v?(\d+\.\d+\.\d+)/gu)) {
          expect(match[1]).toBe(MIN_OUTPOST_MODEL_SYNC_VERSION);
        }
        // A build already at the sync release is never told it is too old.
        if (peerVersion && (compareOutpostVersions(peerVersion, MIN_OUTPOST_MODEL_SYNC_VERSION) ?? -1) >= 0) {
          expect(diagnostic.detail).not.toMatch(/(?:needs|requires) PwrAgent/);
        }
      }
    }));

    // The shrunk counterexample, and the case the operator hit.
    for (const [local, peerVersion] of [["1.0.0", undefined], ["1.6.22", "1.6.18"]] as const) {
      const [diagnostic] = diagnoseOutpostModelProxySetup({
        federationMode: "gateway",
        localAppVersion: local,
        localMemberRole: "full",
        peers: [{
          id: outpostId,
          label: "Build runner",
          role: "client",
          permissionRole: "contained",
          status: "connected",
          capabilities: [],
          canRevoke: true,
          host: {
            ...(peerVersion ? { appVersion: peerVersion } : {}),
            outpost: { kind: "outpost", installKind: "docker", selfUpdateSupported: false },
          },
        }],
        proxies: [],
      });
      expect(diagnostic!.detail).toContain(`needs PwrAgent ${MIN_OUTPOST_MODEL_SYNC_VERSION} or later`);
      expect(diagnostic!.detail).not.toContain(`PwrAgent v${local}`);
    }
  });

  it("returns zero diagnostics for a healthy up-to-date gateway/dual setup", () => {
    const healthyOutpost: OutpostDiagnosticPeer = {
      id: outpostId,
      label: "Docker Outpost",
      role: "client",
      permissionRole: "contained",
      status: "connected",
      capabilities: ["outpost_model_sync_v1"],
      canRevoke: true,
      host: {
        appVersion: "1.6.21",
        outpost: { kind: "outpost", installKind: "docker", selfUpdateSupported: false },
      },
    };
    const diagnostics = diagnoseOutpostModelProxySetup({
      federationMode: "dual",
      localAppVersion: "1.6.21",
      localMemberRole: "full",
      peers: [healthyOutpost],
      proxies: [{
        id: "refuseless",
        name: "Refuseless",
        enabled: true,
        allOutposts: true,
        authorizedPeerId: "",
        listenHost: "127.0.0.1",
        listenPort: 8787,
      }],
      runtime: {
        proxies: [{
          id: "refuseless",
          name: "Refuseless",
          authorizedPeerId: outpostId,
          upstreamOrigin: "https://api.refuseless.com",
          listenHost: "127.0.0.1",
          listenPort: 8787,
          boundPort: 8787,
          state: "listening",
          code: "listening",
          provisioning: "synced",
          actionableMessage: "Listening",
          requestCount: 4,
          rejectedCount: 0,
        }],
      },
    });
    expect(diagnostics).toEqual([]);
  });

  it("explains HTTP 403 model key proxy rejections directly in the provider picker", () => {
    const described = describeCodexModelProviderEntry({
      value: "codex-provider:refuseless",
      backend: "codex",
      codexModelProviderId: "refuseless",
      label: "Refuseless (gateway proxy)",
      models: [],
      catalog: {
        id: "refuseless",
        name: "Refuseless (gateway proxy)",
        status: "unavailable",
        listedCount: 0,
        error: "HTTP 403: Rejected by the model key proxy.",
      },
    });
    expect(described.disabled).toBe(true);
    expect(described.description).toMatch(/HTTP 403/i);
    expect(described.tooltip).toMatch(/Outpost model access/i);
    expect(described.tooltip).toMatch(/placeholder token/i);
  });

  it("explains why remote self-update is unavailable for non-writable npm, offline, and contained hosts, and sanitizes localAppVersion", () => {
    const nonWritable = diagnoseOutpostModelProxySetup({
      federationMode: "gateway",
      localAppVersion: " 1.6.21 ",
      peers: [{
        id: outpostId,
        label: "Root NPM Outpost",
        role: "client",
        permissionRole: "contained",
        status: "connected",
        capabilities: ["outpost_model_sync_v1"],
        canRevoke: true,
        host: {
          appVersion: "1.6.20",
          platform: "linux",
          outpost: { kind: "outpost", installKind: "npm", selfUpdateSupported: false },
        },
      }],
      proxies: [],
    });
    expect(nonWritable).toHaveLength(1);
    expect(nonWritable[0]!.targetVersion).toBe("1.6.21");
    expect(nonWritable[0]!.upgradeCommand).toBe("npm install -g pwragent@1.6.21");
    expect(nonWritable[0]!.remediation).toMatch(/Remote update is off here, or the Outpost lacks a service manager that restarts it or a writable npm prefix/i);

    const offline = diagnoseOutpostModelProxySetup({
      federationMode: "gateway",
      localAppVersion: "1.6.21",
      peers: [{
        id: outpostId,
        label: "Offline Outpost",
        role: "client",
        permissionRole: "contained",
        status: "disconnected",
        capabilities: ["outpost_model_sync_v1", "outpost_self_update_v1"],
        canRevoke: true,
        host: {
          appVersion: "1.6.20",
          platform: "linux",
          outpost: { kind: "outpost", installKind: "npm", selfUpdateSupported: true },
        },
      }],
      proxies: [],
    });
    expect(offline).toHaveLength(1);
    expect(offline[0]!.action).toBeUndefined();
    expect(offline[0]!.remediation).toMatch(/Wait for Offline Outpost to reconnect/i);

    const containedLocal = diagnoseOutpostModelProxySetup({
      federationMode: "gateway",
      localAppVersion: "latest",
      localMemberRole: "contained",
      peers: [{
        id: outpostId,
        label: "Peer Outpost",
        role: "client",
        permissionRole: "contained",
        status: "connected",
        capabilities: [],
        canRevoke: true,
        host: {
          appVersion: "1.6.15",
          platform: "linux",
          outpost: { kind: "outpost", installKind: "npm", selfUpdateSupported: true },
        },
      }],
      proxies: [],
    });
    expect(containedLocal).toHaveLength(1);
    expect(containedLocal[0]!.targetVersion).toBeUndefined();
    expect(containedLocal[0]!.detail).not.toContain("vlatest");
    expect(containedLocal[0]!.upgradeCommand).toBe("npm install -g pwragent@latest");
    expect(containedLocal[0]!.remediation).toMatch(/full Federation gateway host/i);
  });
});
