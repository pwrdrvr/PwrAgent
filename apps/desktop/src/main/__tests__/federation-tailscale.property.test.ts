import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type {
  FederationTailscaleDiagnosticCode,
  FederationTailscaleDiagnosticCommand,
  FederationTailscalePlatform,
} from "@pwragent/shared/contracts/federation";
import {
  collectTailscaleInterfaceAddresses,
  type FederationInterfaceAddress,
} from "../federation/federation-advertised-endpoints";
import {
  buildTailscaleChildEnv,
  classifyTailscaleOutput,
  FederationTailscaleService,
  isListenerReachableByTailscaleServe,
  parseTailscaleServeState,
  PWRAGENT_TAILSCALE_PATH,
} from "../federation/federation-tailscale";

describe("federation-tailscale properties", () => {
  it("always sets TAILSCALE_BE_CLI=1 and strips ELECTRON_RENDERER_URL for any base env", () => {
    fc.assert(
      fc.property(
        fc.dictionary(
          fc.constantFrom(
            "PATH",
            "HOME",
            "TERM",
            "SHLVL",
            "TAILSCALE_BE_CLI",
            "ELECTRON_RENDERER_URL",
            "electron_renderer_url",
            "CUSTOM_VAR",
          ),
          fc.string({ maxLength: 32 }),
        ),
        (env) => {
          const built = buildTailscaleChildEnv(env);
          expect(built.TAILSCALE_BE_CLI).toBe("1");
          for (const key of Object.keys(built)) {
            expect(key.toUpperCase()).not.toBe("ELECTRON_RENDERER_URL");
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it("classifies known CLI failure signatures consistently regardless of surrounding noise", () => {
    const oracleCases: Array<{
      snippet: string;
      platform: FederationTailscalePlatform;
      command: FederationTailscaleDiagnosticCommand;
      expected: FederationTailscaleDiagnosticCode;
    }> = [
      {
        snippet:
          "The Tailscale GUI failed to start: The operation couldn\u2019t be completed. (Tailscale.CLIError error 3.)",
        platform: "darwin",
        command: "status",
        expected: "cli-launched-gui",
      },
      {
        snippet:
          "open ~/Library/Group Containers/group.W5364U7YZB.io.tailscale.shared/ipnport: Operation not permitted",
        platform: "darwin",
        command: "status",
        expected: "macos-app-data-blocked",
      },
      {
        snippet: "open /Library/Tailscale/sameuserproof-49349: permission denied",
        platform: "darwin",
        command: "status",
        expected: "macos-admin-required",
      },
      {
        snippet: "failed to connect to local Tailscale daemon; is Tailscale running?",
        platform: "linux",
        command: "status",
        expected: "daemon-unreachable",
      },
      {
        snippet: "Access denied: serve config requires root or --operator",
        platform: "linux",
        command: "serve",
        expected: "linux-operator-required",
      },
      {
        snippet: "Funnel not available; nodeAttrs does not allow funnel",
        platform: "linux",
        command: "funnel",
        expected: "funnel-not-allowed",
      },
      {
        snippet: "HTTPS is not enabled on your tailnet",
        platform: "darwin",
        command: "serve",
        expected: "https-disabled",
      },
    ];

    const benignNoise = fc
      .string({ maxLength: 40 })
      .filter(
        (value) =>
          !/GUI failed|CLIError|Group Containers|Operation not permitted|sameuserproof|failed to connect|tailscaled|connection refused|access denied|operator|funnel|HTTPS/i.test(
            value,
          ),
      );

    fc.assert(
      fc.property(
        fc.constantFrom(...oracleCases),
        benignNoise,
        benignNoise,
        (entry, prefix, suffix) => {
          const actual = classifyTailscaleOutput({
            output: `${prefix}\n${entry.snippet}\n${suffix}`,
            platform: entry.platform,
            command: entry.command,
          });
          expect(actual).toBe(entry.expected);
        },
      ),
      { numRuns: 80 },
    );
  });

  it("never leaks raw stdout or stderr tokens through status or configure errors", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.stringMatching(/^[a-z0-9]{6,14}$/),
        fc.constantFrom("status", "serve") as fc.Arbitrary<"status" | "serve">,
        async (secretToken, failAt) => {
          const sentinel = `nodekey:secret_${secretToken}_peer_${secretToken}.internal`;
          const service = new FederationTailscaleService({
            platform: "darwin",
            collectInterfaceAddresses: () => [],
            readExpectedListenPort: async () => 47_830,
            discoverCommand: async () => ({ command: "/usr/local/bin/tailscale" }),
            verifyListener: async () => undefined,
            runCommand: async (_cmd, args) => {
              if (failAt === "status" && args[0] === "status") {
                const err = new Error(sentinel) as Error & { stderr?: string; stdout?: string };
                err.stderr = sentinel;
                err.stdout = sentinel;
                throw err;
              }
              if (args[0] === "status") {
                return {
                  stdout: JSON.stringify({
                    BackendState: "Running",
                    Self: { Online: true, DNSName: "box.tail.ts.net." },
                  }),
                  stderr: sentinel,
                };
              }
              if (failAt === "serve" && args[0] === "serve" && args[1] === "--bg") {
                const err = new Error(sentinel) as Error & { stderr?: string; stdout?: string };
                err.stderr = `Access denied: ${sentinel}`;
                throw err;
              }
              return { stdout: "{}", stderr: sentinel };
            },
          });

          if (failAt === "status") {
            const status = await service.readStatus();
            expect(JSON.stringify(status)).not.toContain(secretToken);
          } else {
            const response = await service.configure({
              action: "serve-on",
              listenPort: 47_830,
            });
            expect(JSON.stringify(response)).not.toContain(secretToken);
          }
        },
      ),
      { numRuns: 30 },
    );
  });

  it("claims CGNAT IPv4 interface addresses only when a Tailscale identity rule holds", () => {
    const cgnatIpArb = fc
      .tuple(fc.integer({ min: 64, max: 127 }), fc.integer({ min: 1, max: 254 }), fc.integer({ min: 1, max: 254 }))
      .map(([b, c, d]) => `100.${b}.${c}.${d}`);
    const ulaIpArb = fc
      .integer({ min: 1, max: 0xffff })
      .map((n) => `fd7a:115c:a1e0::${n.toString(16)}`);

    fc.assert(
      fc.property(
        cgnatIpArb,
        ulaIpArb,
        fc.constantFrom("utun4", "wg0", "tun0", "tailscale0", "en0"),
        fc.boolean(),
        fc.boolean(),
        (ip, ula, ifaceName, includeUla, listedByCli) => {
          const interfaces: FederationInterfaceAddress[] = [
            { name: ifaceName, address: ip, family: "IPv4", internal: false },
            ...(includeUla
              ? [{ name: ifaceName, address: ula, family: "IPv6", internal: false }]
              : []),
          ];
          const found = collectTailscaleInterfaceAddresses(
            interfaces,
            listedByCli ? [ip] : undefined,
          );
          const expectedClaimed =
            includeUla || /^tailscale\d*$/i.test(ifaceName) || listedByCli;
          expect(found.ipv4).toBe(expectedClaimed ? ip : undefined);
          expect(found.ipv6).toBe(includeUla ? ula : undefined);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("matches the Serve state model across handler presence, ports, and unrelated paths", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1024, max: 65_000 }),
        fc.integer({ min: 1024, max: 65_000 }),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (expectedPort, proxyPort, hasHandler, allowFunnel, hasUnrelatedHandler) => {
          const handlers: Record<string, { Proxy: string }> = {};
          if (hasUnrelatedHandler) {
            handlers["/other-app"] = { Proxy: "http://127.0.0.1:9999" };
          }
          if (hasHandler) {
            handlers[PWRAGENT_TAILSCALE_PATH] = {
              Proxy: `http://127.0.0.1:${proxyPort}`,
            };
          }
          const serveJson = {
            TCP: { "443": { HTTPS: true } },
            Web: {
              "host.tail.ts.net:443": { Handlers: handlers },
            },
            ...(allowFunnel ? { AllowFunnel: { "host.tail.ts.net:443": true } } : {}),
          };

          const actual = parseTailscaleServeState(serveJson, expectedPort);
          if (!hasHandler) {
            expect(actual).toEqual({ state: "off", funnel: false });
          } else {
            expect(actual).toEqual({
              state: proxyPort === expectedPort ? "on" : "stale-port",
              proxyPort,
              funnel: allowFunnel,
              handlers: [
                {
                  host: "host.tail.ts.net",
                  port: 443,
                  https: true,
                  funnel: allowFunnel,
                  proxyPort,
                  loopbackTarget: true,
                },
              ],
            });
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it("never classifies non-Linux output as linux-operator-required", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("darwin", "win32", "other") as fc.Arbitrary<"darwin" | "win32" | "other">,
        fc.constantFrom("serve", "funnel", "serve-status", "status") as fc.Arbitrary<
          "serve" | "funnel" | "serve-status" | "status"
        >,
        fc.constantFrom(
          "Access denied",
          "requires root",
          "prefs write access denied",
          "run with --operator",
        ),
        (platform, command, output) => {
          expect(
            classifyTailscaleOutput({ output, platform, command }),
          ).not.toBe("linux-operator-required");
        },
      ),
      { numRuns: 100 },
    );
  });

  it("accepts only IPv4 loopback or 0.0.0.0 wildcard hosts on the exact port for Serve listener checks", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("127.0.0.1", "0.0.0.0", "localhost", "[::1]", "[::]", "::1", "192.168.1.5", "10.0.0.9"),
        fc.integer({ min: 1, max: 65_535 }),
        fc.integer({ min: 1, max: 65_535 }),
        (host, boundPort, expectedPort) => {
          const reachable = isListenerReachableByTailscaleServe(
            `ws://${host}:${boundPort}`,
            expectedPort,
          );
          const isAllowedHost = host === "127.0.0.1" || host === "0.0.0.0";
          expect(reachable).toBe(isAllowedHost && boundPort === expectedPort);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("remove turns Funnel off only on Funnel ports and uses --http/--https matching each handler", async () => {
    const handlerArb = fc.record({
      port: fc.constantFrom(80, 443, 8080, 8443, 9443, 10_000),
      https: fc.boolean(),
      funnel: fc.boolean(),
    }).map((entry) => ({
      ...entry,
      // Tailscale Funnel only applies to HTTPS handlers on 443/8443/10000.
      funnel: entry.https && [443, 8443, 10_000].includes(entry.port) ? entry.funnel : false,
    }));

    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(handlerArb, { selector: (entry) => entry.port, minLength: 1, maxLength: 4 }),
        async (entries) => {
          const commands: string[][] = [];
          let remaining = new Map(entries.map((entry) => [`${entry.https ? "https" : "http"}:${entry.port}`, entry]));
          const service = new FederationTailscaleService({
            platform: "darwin",
            discoverCommand: async () => ({ command: "/usr/local/bin/tailscale", version: "1.104.7" }),
            verifyListener: async () => {},
            runCommand: async (_cmd, args) => {
              commands.push(args);
              if (args[0] === "status") {
                return {
                  stdout: JSON.stringify({
                    BackendState: "Running",
                    Self: { Online: true, DNSName: "studio.tail1234.ts.net.", TailscaleIPs: ["100.64.1.2"] },
                    CurrentTailnet: { Name: "tail1234.ts.net", MagicDNSSuffix: "tail1234.ts.net", MagicDNSEnabled: true },
                  }),
                  stderr: "",
                };
              }
              if (args[0] === "serve" && args[1] === "status") {
                const tcp: Record<string, { HTTPS?: boolean; HTTP?: boolean }> = {};
                const web: Record<string, { Handlers: Record<string, { Proxy: string }> }> = {};
                const allowFunnel: Record<string, boolean> = {};
                for (const entry of remaining.values()) {
                  tcp[String(entry.port)] = entry.https ? { HTTPS: true } : { HTTP: true };
                  const hostPort = `studio.tail1234.ts.net:${entry.port}`;
                  web[hostPort] = { Handlers: { [PWRAGENT_TAILSCALE_PATH]: { Proxy: "http://127.0.0.1:47830" } } };
                  if (entry.funnel) allowFunnel[hostPort] = true;
                }
                return { stdout: JSON.stringify({ TCP: tcp, Web: web, AllowFunnel: allowFunnel }), stderr: "" };
              }
              if (args[0] === "serve" && args.includes("off")) {
                const flag = args[1] ?? "";
                const httpsMatch = /^--https=(\d+)$/.exec(flag);
                const httpMatch = /^--http=(\d+)$/.exec(flag);
                if (httpsMatch) remaining.delete(`https:${httpsMatch[1]}`);
                if (httpMatch) remaining.delete(`http:${httpMatch[1]}`);
              }
              return { stdout: "", stderr: "" };
            },
          });

          const res = await service.configure({ action: "remove", listenPort: 47_830 });
          expect(res.status.serve.state).toBe("off");
          const expectedFunnelCmds = entries
            .filter((entry) => entry.funnel)
            .map((entry) => ["funnel", `--https=${entry.port}`, `--set-path=${PWRAGENT_TAILSCALE_PATH}`, "off"]);
          const actualFunnelCmds = commands.filter((args) => args[0] === "funnel");
          expect(actualFunnelCmds).toEqual(expectedFunnelCmds);

          const expectedServeOffCmds = entries.map((entry) => [
            "serve",
            `${entry.https ? "--https" : "--http"}=${entry.port}`,
            `--set-path=${PWRAGENT_TAILSCALE_PATH}`,
            "off",
          ]);
          const actualServeOffCmds = commands.filter((args) => args[0] === "serve" && args.includes("off"));
          expect(actualServeOffCmds).toEqual(expectedServeOffCmds);
        },
      ),
      { numRuns: 40 },
    );
  });
});
