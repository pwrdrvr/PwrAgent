import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  canonicalForgeHost,
  forgeHostBucketKey,
  githubGraphqlApiUrl,
  githubGraphqlBaseUrl,
  githubRestApiRoot,
  isForgeHostEnabled,
  isGithubCloudTenancyHost,
  resolveForgeHostRows,
  toggleForgeHostSelection,
  type DiscoveredForgeHost,
  type ForgeHostSelectionConfig,
} from "../forge-hosts";
import type { ForgeKind } from "../forge-product";

const HOST_POOL = [
  "github.com",
  "github.shuttercorp.net",
  "acme.ghe.com",
  "ghe.internal.example:8443",
  "gitlab.com",
  "gitlab.corp.net",
  "code.example.org",
] as const;

type Op =
  | { kind: "discover"; hosts: string[] }
  | { kind: "toggle"; host: string; enabled: boolean };

describe("forge-hosts policy and endpoints (MBT)", () => {
  it("routes github.com, *.ghe.com, and self-hosted GHE to distinct correct API endpoints", () => {
    expect(githubRestApiRoot("github.com")).toBe("https://api.github.com");
    expect(githubGraphqlApiUrl("github.com")).toBe("https://api.github.com/graphql");
    expect(githubGraphqlBaseUrl("github.com")).toBeUndefined();
    expect(isGithubCloudTenancyHost("github.com")).toBe(false);

    expect(githubRestApiRoot("acme.ghe.com")).toBe("https://api.acme.ghe.com");
    expect(githubGraphqlApiUrl("acme.ghe.com")).toBe("https://api.acme.ghe.com/graphql");
    expect(githubGraphqlBaseUrl("acme.ghe.com")).toBe("https://api.acme.ghe.com");
    expect(isGithubCloudTenancyHost("acme.ghe.com")).toBe(true);

    expect(githubRestApiRoot("github.shuttercorp.net")).toBe("https://github.shuttercorp.net/api/v3");
    expect(githubGraphqlApiUrl("github.shuttercorp.net")).toBe("https://github.shuttercorp.net/api/graphql");
    expect(githubGraphqlBaseUrl("github.shuttercorp.net")).toBe("https://github.shuttercorp.net/api");
    expect(isGithubCloudTenancyHost("github.shuttercorp.net")).toBe(false);

    expect(githubRestApiRoot("ghe.internal.example:8443")).toBe("https://ghe.internal.example:8443/api/v3");
    expect(githubGraphqlApiUrl("ghe.internal.example:8443")).toBe("https://ghe.internal.example:8443/api/graphql");
    expect(githubGraphqlBaseUrl("ghe.internal.example:8443")).toBe("https://ghe.internal.example:8443/api");
  });

  it("assigns distinct rate-limit bucket keys to every (kind, host) pair", () => {
    fc.assert(
      fc.property(
        fc.constantFrom<ForgeKind>("github", "gitlab"),
        fc.constantFrom(...HOST_POOL),
        fc.constantFrom<ForgeKind>("github", "gitlab"),
        fc.constantFrom(...HOST_POOL),
        (k1, h1, k2, h2) => {
          const b1 = forgeHostBucketKey(k1, h1);
          const b2 = forgeHostBucketKey(k2, h2);
          if (k1 === k2 && canonicalForgeHost(h1) === canonicalForgeHost(h2)) {
            expect(b1).toBe(b2);
          } else {
            expect(b1).not.toBe(b2);
          }
        },
      ),
      { numRuns: 50 },
    );
  });

  it("defaults to allowing all discovered hosts until one is unselected, after which new hosts require explicit opt-in", () => {
    const opArb: fc.Arbitrary<Op> = fc.oneof(
      fc.record({
        kind: fc.constant("discover" as const),
        hosts: fc.uniqueArray(fc.constantFrom("github.com", "github.shuttercorp.net", "acme.ghe.com", "ghe2.corp.net"), { minLength: 0, maxLength: 4 }),
      }),
      fc.record({
        kind: fc.constant("toggle" as const),
        host: fc.constantFrom("github.com", "github.shuttercorp.net", "acme.ghe.com", "ghe2.corp.net"),
        enabled: fc.boolean(),
      }),
    );

    fc.assert(
      fc.property(fc.array(opArb, { minLength: 1, maxLength: 20, size: "max" }), (ops) => {
        let config: ForgeHostSelectionConfig = { mode: "all", allowedHosts: [] };
        let discovered: DiscoveredForgeHost[] = [];
        let everUnselected = false;
        let oracleAllowed = new Set<string>();

        for (const op of ops) {
          if (op.kind === "discover") {
            discovered = op.hosts.map((host) => ({ kind: "github", host, accounts: ["alice"], activeLogin: "alice" }));
            if (!everUnselected) {
              // In default "all" mode, every discovered host is enabled.
              for (const entry of discovered) {
                expect(isForgeHostEnabled({ kind: "github", host: entry.host, config, discovered })).toBe(true);
              }
            } else {
              // Once any host has been unselected, newly discovered hosts not in oracleAllowed stay off.
              for (const entry of discovered) {
                expect(isForgeHostEnabled({ kind: "github", host: entry.host, config, discovered })).toBe(
                  oracleAllowed.has(entry.host),
                );
              }
            }
          } else {
            const knownBefore = resolveForgeHostRows({ kind: "github", config, discovered }).map((r) => r.host);
            if (!op.enabled && !everUnselected) {
              everUnselected = true;
              oracleAllowed = new Set(knownBefore.filter((h) => h !== op.host));
            } else if (everUnselected) {
              if (op.enabled) oracleAllowed.add(op.host);
              else oracleAllowed.delete(op.host);
            }
            config = toggleForgeHostSelection({
              kind: "github",
              config,
              discovered,
              host: op.host,
              enabled: op.enabled,
            });
            expect(config.mode).toBe(everUnselected ? "selected" : "all");
            if (everUnselected) {
              expect(new Set(config.allowedHosts)).toEqual(oracleAllowed);
            }
          }
        }
      }),
      { numRuns: 50 },
    );
  });
});
