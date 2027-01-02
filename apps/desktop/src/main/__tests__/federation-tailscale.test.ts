import { describe, expect, it, vi } from "vitest";
import {
  FEDERATION_TAILSCALE_LINK_TARGETS,
  isFederationTailscaleLinkTarget,
} from "@pwragent/shared/contracts/federation";
import {
  buildTailscaleChildEnv,
  classifyTailscaleOutput,
  FEDERATION_TAILSCALE_LINK_URLS,
  FederationTailscaleService,
  isListenerReachableByTailscaleServe,
  parseTailscaleServeState,
  PWRAGENT_TAILSCALE_PATH,
} from "../federation/federation-tailscale";

describe("FederationTailscaleService", () => {
  it("reports only sanitized local Tailscale status", async () => {
    const runCommand = vi.fn(async (_command: string, args: string[]) => {
      if (args[0] === "status") {
        return commandResult(JSON.stringify({
          BackendState: "Running",
          CertDomains: ["studio.example.ts.net"],
          Self: {
            Online: true,
            HostName: "studio",
            DNSName: "studio.example.ts.net.",
            TailscaleIPs: ["100.64.0.1", "fd7a:115c:a1e0::1"],
            NodeKey: "nodekey:secret",
            CapMap: { https: [], funnel: [] },
          },
          CurrentTailnet: { Name: "Example Tailnet", MagicDNSEnabled: true },
          Peer: { secret: { HostName: "private-peer" } },
        }));
      }
      if (args[0] === "serve") {
        return commandResult(JSON.stringify({
          Web: { "studio.example.ts.net:443": { Handlers: {
            "/pwragent-federation": { Proxy: "http://127.0.0.1:47830" },
          } } },
        }));
      }
      return commandResult("{}");
    });
    const service = new FederationTailscaleService({
      platform: "darwin",
      detectAppVariant: async () => "standalone",
      collectInterfaceAddresses: () => [],
      readExpectedListenPort: async () => 47_830,
      discoverCommand: async () => ({
        command: "/usr/local/bin/tailscale",
        version: "1.98.10",
      }),
      runCommand,
    });

    await expect(service.readStatus()).resolves.toEqual({
      installed: true,
      connected: true,
      version: "1.98.10",
      backendState: "Running",
      dnsName: "studio.example.ts.net",
      hostName: "studio",
      tailnetName: "Example Tailnet",
      magicDnsSuffix: "example.ts.net",
      serveConfigured: true,
      funnelConfigured: false,
      gatewayUrl: "wss://studio.example.ts.net/pwragent-federation",
      unavailableReason: undefined,
      deviceState: "running",
      platform: "darwin",
      appVariant: "standalone",
      cliPath: "/usr/local/bin/tailscale",
      tailnetIPv4: "100.64.0.1",
      tailnetIPv6: "fd7a:115c:a1e0::1",
      addressSource: "cli",
      magicDnsEnabled: true,
      httpsCertificatesEnabled: true,
      funnelAllowed: true,
      serve: {
        state: "on",
        proxyPort: 47_830,
        funnel: false,
        handlers: [
          {
            host: "studio.example.ts.net",
            port: 443,
            https: false,
            funnel: false,
            proxyPort: 47_830,
            loopbackTarget: true,
          },
        ],
      },
    });
    expect(runCommand).toHaveBeenCalledWith(
      "/usr/local/bin/tailscale",
      ["status", "--json", "--peers=false"],
    );
    expect(runCommand).not.toHaveBeenCalledWith(
      "/usr/local/bin/tailscale",
      ["funnel", "status", "--json"],
    );
  });

  it("classifies the macOS GUI-launch exit-0 regression instead of returning a generic error", async () => {
    const guiFailure =
      "The Tailscale GUI failed to start: The operation couldn\u2019t be completed. (Tailscale.CLIError error 3.)\n";
    const service = new FederationTailscaleService({
      platform: "darwin",
      detectAppVariant: async () => "standalone",
      collectInterfaceAddresses: () => [
        { name: "utun4", address: "100.120.240.52", family: "IPv4", internal: false },
        { name: "utun4", address: "fd7a:115c:a1e0::d801:f0af", family: "IPv6", internal: false },
      ],
      discoverCommand: async () => ({
        command: "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
      }),
      runCommand: async () => commandResult(guiFailure),
      now: () => new Date("2026-12-08T14:00:00.000Z"),
    });

    const status = await service.readStatus();
    expect(status.deviceState).toBe("cli-blocked");
    expect(status.diagnostic).toEqual({
      code: "cli-launched-gui",
      command: "status",
      checkedAt: "2026-12-08T14:00:00.000Z",
    });
    expect(status.tailnetIPv4).toBe("100.120.240.52");
    expect(status.addressSource).toBe("interface");
    expect(status.unavailableReason).not.toBe("Unable to read Tailscale status.");
  });

  it("classifies macOS App Store Group Container blocks and preserves interface fallback", async () => {
    const service = new FederationTailscaleService({
      platform: "darwin",
      detectAppVariant: async () => "app-store",
      collectInterfaceAddresses: () => [
        { name: "utun4", address: "100.120.240.52", family: "IPv4", internal: false },
        { name: "utun4", address: "fd7a:115c:a1e0::d801:f0af", family: "IPv6", internal: false },
      ],
      discoverCommand: async () => ({
        command: "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
        version: "1.104.7",
      }),
      runCommand: async () => {
        const err = new Error("Command failed") as Error & { stderr?: string };
        err.stderr =
          "open /Users/alice/Library/Group Containers/group.W5364U7YZB.io.tailscale.shared/ipnport: Operation not permitted";
        throw err;
      },
    });

    const status = await service.readStatus();
    expect(status.deviceState).toBe("cli-blocked");
    expect(status.appVariant).toBe("app-store");
    expect(status.diagnostic?.code).toBe("macos-app-data-blocked");
    expect(status.tailnetIPv4).toBe("100.120.240.52");
    expect(status.addressSource).toBe("interface");
    expect(JSON.stringify(status)).not.toContain("/Users/alice");
  });

  it("keeps device status connected when serve status fails or returns null", async () => {
    const serviceNull = new FederationTailscaleService({
      platform: "linux",
      collectInterfaceAddresses: () => [],
      readExpectedListenPort: async () => 47_830,
      discoverCommand: async () => ({ command: "/usr/bin/tailscale", version: "1.98.10" }),
      runCommand: async (_command, args) =>
        commandResult(
          args[0] === "status"
            ? JSON.stringify({
                BackendState: "Running",
                Self: { Online: true, DNSName: "box.tail.ts.net.", TailscaleIPs: ["100.64.1.9"] },
                CurrentTailnet: { MagicDNSEnabled: true },
              })
            : "null\n",
        ),
    });

    const nullStatus = await serviceNull.readStatus();
    expect(nullStatus.deviceState).toBe("running");
    expect(nullStatus.connected).toBe(true);
    expect(nullStatus.serve).toEqual({ state: "off", funnel: false });
    expect(nullStatus.diagnostic).toBeUndefined();

    const serviceServeFail = new FederationTailscaleService({
      platform: "linux",
      collectInterfaceAddresses: () => [],
      readExpectedListenPort: async () => 47_830,
      discoverCommand: async () => ({ command: "/usr/bin/tailscale", version: "1.98.10" }),
      runCommand: async (_command, args) => {
        if (args[0] === "status") {
          return commandResult(JSON.stringify({
            BackendState: "Running",
            Self: { Online: true, DNSName: "box.tail.ts.net.", TailscaleIPs: ["100.64.1.9"] },
          }));
        }
        const err = new Error("failed") as Error & { stderr?: string };
        err.stderr = "Access denied: serve config requires root or --operator";
        throw err;
      },
    });

    const partialStatus = await serviceServeFail.readStatus();
    expect(partialStatus.connected).toBe(true);
    expect(partialStatus.deviceState).toBe("running");
    expect(partialStatus.operatorRequired).toBe(true);
    expect(partialStatus.diagnostic?.code).toBe("linux-operator-required");
  });

  it("does not mistake a private Serve handler for Funnel", async () => {
    const service = new FederationTailscaleService({
      collectInterfaceAddresses: () => [],
      readExpectedListenPort: async () => 47_830,
      discoverCommand: async () => ({ command: "tailscale" }),
      runCommand: async (_command, args) => commandResult(
        args[0] === "status"
          ? JSON.stringify({
              BackendState: "Running",
              Self: { Online: true, DNSName: "studio.example.ts.net." },
            })
          : JSON.stringify({
              TCP: { "443": { HTTPS: true } },
              Web: {
                "studio.example.ts.net:443": {
                  Handlers: {
                    "/pwragent-federation": {
                      Proxy: "http://127.0.0.1:47830",
                    },
                  },
                },
              },
            }),
      ),
    });

    await expect(service.readStatus()).resolves.toMatchObject({
      serveConfigured: true,
      funnelConfigured: false,
      serve: {
        state: "on",
        proxyPort: 47_830,
        funnel: false,
        handlers: [
          {
            host: "studio.example.ts.net",
            port: 443,
            https: true,
            funnel: false,
            proxyPort: 47_830,
            loopbackTarget: true,
          },
        ],
      },
    });
  });

  it("detects a stale Serve port and repoints it while preserving Funnel state", async () => {
    let proxyPort = 47_830;
    const runCommand = vi.fn(async (_command: string, args: string[]) => {
      if (args[0] === "status") {
        return commandResult(JSON.stringify({
          BackendState: "Running",
          Self: { Online: true, DNSName: "studio.example.ts.net." },
        }));
      }
      if (args[0] === "funnel" && args[1] === "--bg") {
        proxyPort = 48_000;
        return commandResult("");
      }
      return commandResult(JSON.stringify({
        Web: {
          "studio.example.ts.net:443": {
            Handlers: {
              "/pwragent-federation": { Proxy: `http://127.0.0.1:${proxyPort}` },
            },
          },
        },
        AllowFunnel: { "studio.example.ts.net:443": true },
      }));
    });
    const service = new FederationTailscaleService({
      collectInterfaceAddresses: () => [],
      readExpectedListenPort: async () => 48_000,
      discoverCommand: async () => ({ command: "tailscale" }),
      runCommand,
      verifyListener: async () => undefined,
    });

    const before = await service.readStatus();
    expect(before.serve).toEqual({
      state: "stale-port",
      proxyPort: 47_830,
      funnel: true,
      handlers: [
        {
          host: "studio.example.ts.net",
          port: 443,
          https: false,
          funnel: true,
          proxyPort: 47_830,
          loopbackTarget: true,
        },
      ],
    });

    const updated = await service.configure({ action: "repoint", listenPort: 48_000 });
    expect(updated.status.serve).toEqual({
      state: "on",
      proxyPort: 48_000,
      funnel: true,
      handlers: [
        {
          host: "studio.example.ts.net",
          port: 443,
          https: false,
          funnel: true,
          proxyPort: 48_000,
          loopbackTarget: true,
        },
      ],
    });
    expect(runCommand).toHaveBeenCalledWith("tailscale", [
      "funnel",
      "--bg",
      "--yes",
      "--set-path=/pwragent-federation",
      "http://127.0.0.1:48000",
    ]);
  });

  it("configures only the dedicated PwrAgent Funnel path and supports funnel-off and remove without reset", async () => {
    let serveOn = false;
    let funnelOn = false;
    const events: string[] = [];
    const clearPublicUrlIfMatching = vi.fn(async (url: string) => {
      events.push(`clear:${url}`);
    });
    const runCommand = vi.fn(async (_command: string, args: string[]) => {
      if (args[0] === "status") {
        return commandResult(JSON.stringify({
          BackendState: "Running",
          Self: { Online: true, DNSName: "studio.example.ts.net." },
        }));
      }
      if (args[0] === "funnel" && args[1] === "--bg") {
        events.push("publish-funnel");
        serveOn = true;
        funnelOn = true;
        return commandResult("");
      }
      if (args[0] === "funnel" && args.includes("off")) {
        events.push("funnel-off");
        funnelOn = false;
        return commandResult("");
      }
      if (args[0] === "serve" && args[1] === "--bg") {
        events.push("publish-serve");
        serveOn = true;
        return commandResult("");
      }
      if (args[0] === "serve" && args.includes("off")) {
        events.push("serve-off");
        serveOn = false;
        funnelOn = false;
        return commandResult("");
      }
      if (args[0] === "serve" && args[1] === "status") {
        return commandResult(
          serveOn
            ? JSON.stringify({
                Web: {
                  "studio.example.ts.net:443": {
                    Handlers: {
                      "/pwragent-federation": { Proxy: "http://127.0.0.1:47830" },
                    },
                  },
                },
                ...(funnelOn
                  ? { AllowFunnel: { "studio.example.ts.net:443": true } }
                  : {}),
              })
            : "{}",
        );
      }
      return commandResult("{}");
    });
    const service = new FederationTailscaleService({
      collectInterfaceAddresses: () => [],
      readExpectedListenPort: async () => 47_830,
      discoverCommand: async () => ({ command: "tailscale" }),
      runCommand,
      verifyListener: async () => {
        events.push("verify-listener");
      },
      clearPublicUrlIfMatching,
    });

    await expect(service.configure({
      mode: "funnel",
      listenPort: 47_830,
    })).resolves.toMatchObject({
      gatewayUrl: "wss://studio.example.ts.net/pwragent-federation",
      status: { funnelConfigured: true, serve: { state: "on", funnel: true } },
    });

    await expect(service.configure({
      action: "funnel-off",
      listenPort: 47_830,
    })).resolves.toMatchObject({
      gatewayUrl: "wss://studio.example.ts.net/pwragent-federation",
      status: { serveConfigured: true, funnelConfigured: false, serve: { state: "on", funnel: false } },
    });

    await expect(service.configure({
      action: "remove",
      listenPort: 47_830,
    })).resolves.toMatchObject({
      status: { serveConfigured: false, funnelConfigured: false, serve: { state: "off", funnel: false } },
    });

    expect(runCommand.mock.calls.flatMap((call) => call[1])).not.toContain("reset");
    expect(clearPublicUrlIfMatching).toHaveBeenCalledWith(
      "wss://studio.example.ts.net/pwragent-federation",
    );
    expect(events).toEqual([
      "verify-listener",
      "publish-funnel",
      "verify-listener",
      "funnel-off",
      "publish-serve",
      "serve-off",
      "clear:wss://studio.example.ts.net/pwragent-federation",
    ]);
  });

  it("does not run setup while Tailscale is disconnected", async () => {
    const runCommand = vi.fn(async (_command: string, args: string[]) => {
      if (args[0] === "status") {
        return commandResult(JSON.stringify({ BackendState: "Stopped" }));
      }
      return commandResult("{}");
    });
    const service = new FederationTailscaleService({
      collectInterfaceAddresses: () => [],
      discoverCommand: async () => ({ command: "tailscale" }),
      runCommand,
    });

    await expect(service.configure({ mode: "serve", listenPort: 47_830 }))
      .rejects.toThrow("Tailscale is turned off");
    expect(runCommand).not.toHaveBeenCalledWith(
      "tailscale",
      expect.arrayContaining(["--bg"]),
    );
  });

  it("accepts status documents larger than the previous one MiB limit", async () => {
    const largeStatus = JSON.stringify({
      BackendState: "Running",
      Self: { Online: true, DNSName: "studio.example.ts.net." },
      Padding: "x".repeat(2 * 1024 * 1024),
    });
    const service = new FederationTailscaleService({
      collectInterfaceAddresses: () => [],
      discoverCommand: async () => ({ command: "tailscale" }),
      runCommand: async (_command, args) =>
        commandResult(args[0] === "status" ? largeStatus : "{}"),
    });

    await expect(service.readStatus()).resolves.toMatchObject({
      connected: true,
      dnsName: "studio.example.ts.net",
    });
  });

  it("never exposes raw command output through status errors", async () => {
    const privateTopology = "private-peer.internal 100.64.0.42 nodekey:secret";
    const service = new FederationTailscaleService({
      collectInterfaceAddresses: () => [],
      discoverCommand: async () => ({ command: "tailscale" }),
      runCommand: async () => {
        throw new Error(privateTopology);
      },
    });

    const status = await service.readStatus();
    expect(status.diagnostic?.code).toBe("command-failed");
    expect(JSON.stringify(status)).not.toContain(privateTopology);
    expect(status).not.toHaveProperty("stdout");
    expect(status).not.toHaveProperty("stderr");
  });

  it("does not publish when listener ownership verification fails", async () => {
    const runCommand = vi.fn(async (_command: string, args: string[]) => {
      if (args[0] === "status") {
        return commandResult(JSON.stringify({
          BackendState: "Running",
          Self: { Online: true, DNSName: "studio.example.ts.net." },
        }));
      }
      return commandResult("{}");
    });
    const service = new FederationTailscaleService({
      collectInterfaceAddresses: () => [],
      discoverCommand: async () => ({ command: "tailscale" }),
      runCommand,
      verifyListener: async () => {
        throw new Error("PwrAgent listener is not bound.");
      },
    });

    await expect(service.configure({ mode: "funnel", listenPort: 47_830 }))
      .rejects.toThrow("not bound");
    expect(runCommand).not.toHaveBeenCalledWith(
      "tailscale",
      expect.arrayContaining(["--bg"]),
    );
  });

  it("never exposes raw command output through setup errors and returns classified diagnostic codes", async () => {
    const privateTopology = "private-peer.internal 100.64.0.42 nodekey:secret";
    const service = new FederationTailscaleService({
      platform: "linux",
      collectInterfaceAddresses: () => [],
      readExpectedListenPort: async () => 47_830,
      discoverCommand: async () => ({ command: "tailscale" }),
      runCommand: async (_command, args) => {
        if (args[0] === "status") {
          return commandResult(JSON.stringify({
            BackendState: "Running",
            Self: { Online: true, DNSName: "studio.example.ts.net." },
          }));
        }
        if (args[0] === "serve" && args[1] === "--bg") {
          const err = new Error(privateTopology) as Error & { stderr?: string };
          err.stderr = `Access denied: requires --operator (${privateTopology})`;
          throw err;
        }
        return commandResult("{}");
      },
      verifyListener: async () => undefined,
    });

    const result = await service.configure({ action: "serve-on", listenPort: 47_830 });
    expect(result.diagnosticCode).toBe("linux-operator-required");
    expect(result.status.operatorRequired).toBe(true);
    expect(JSON.stringify(result)).not.toContain(privateTopology);
  });

  it("accepts IPv4 loopback and wildcard listeners for Tailscale Serve and rejects IPv6-only and LAN binds", () => {
    expect(isListenerReachableByTailscaleServe("ws://127.0.0.1:47830", 47_830)).toBe(true);
    expect(isListenerReachableByTailscaleServe("ws://0.0.0.0:47830", 47_830)).toBe(true);
    expect(isListenerReachableByTailscaleServe("ws://[::1]:47830", 47_830)).toBe(false);
    expect(isListenerReachableByTailscaleServe("ws://[::]:47830", 47_830)).toBe(false);
    expect(isListenerReachableByTailscaleServe("ws://localhost:47830", 47_830)).toBe(false);
    expect(isListenerReachableByTailscaleServe("ws://::1:47830", 47_830)).toBe(false);
    expect(isListenerReachableByTailscaleServe("ws://192.168.1.10:47830", 47_830)).toBe(false);
    expect(isListenerReachableByTailscaleServe("ws://127.0.0.1:47831", 47_830)).toBe(false);
    expect(isListenerReachableByTailscaleServe(undefined, 47_830)).toBe(false);
  });

  it("does not fall back to stale OS tunnel interface IPs when status --json reports a disconnected state", async () => {
    for (const backendState of ["Stopped", "NeedsLogin", "NeedsMachineAuth", "Starting"] as const) {
      const service = new FederationTailscaleService({
        platform: "darwin",
        discoverCommand: async () => ({ command: "/usr/local/bin/tailscale", version: "1.104.7" }),
        collectInterfaceAddresses: () => [
          { name: "utun4", address: "100.120.240.52", family: "IPv4", internal: false },
          { name: "utun4", address: "fd7a:115c:a1e0::d801:f0af", family: "IPv6", internal: false },
        ],
        runCommand: async () =>
          commandResult(
            JSON.stringify({
              BackendState: backendState,
              Self: {
                Online: false,
                TailscaleIPs: ["100.120.240.52", "fd7a:115c:a1e0::d801:f0af"],
              },
            }),
          ),
      });

      const status = await service.readStatus();
      expect(status.connected).toBe(false);
      expect(status.tailnetIPv4).toBeUndefined();
      expect(status.tailnetIPv6).toBeUndefined();
      expect(status.addressSource).toBeUndefined();
    }
  });

  it("exposes magicDnsSuffix separately from human display tailnetName", async () => {
    const service = new FederationTailscaleService({
      platform: "darwin",
      discoverCommand: async () => ({ command: "/usr/local/bin/tailscale", version: "1.104.7" }),
      runCommand: async (_command, args) => {
        if (args[0] === "status") {
          return commandResult(
            JSON.stringify({
              BackendState: "Running",
              CurrentTailnet: {
                Name: "alice@gmail.com",
                MagicDNSSuffix: "tail9c1f.ts.net",
                MagicDNSEnabled: true,
              },
              Self: {
                Online: true,
                DNSName: "studio.tail9c1f.ts.net.",
                TailscaleIPs: ["100.120.240.52"],
              },
            }),
          );
        }
        return commandResult("{}");
      },
    });

    const status = await service.readStatus();
    expect(status.tailnetName).toBe("alice@gmail.com");
    expect(status.magicDnsSuffix).toBe("tail9c1f.ts.net");
  });

  it("gates linux-operator-required classification to Linux only", () => {
    expect(
      classifyTailscaleOutput({
        output: "Access denied: prefs write access denied",
        platform: "linux",
        command: "serve",
      }),
    ).toBe("linux-operator-required");
    expect(
      classifyTailscaleOutput({
        output: "Access denied: Windows service ACL rejected request",
        platform: "win32",
        command: "serve",
      }),
    ).toBe("command-failed");
    expect(
      classifyTailscaleOutput({
        output: "Access denied: non-Linux failure",
        platform: "darwin",
        command: "funnel",
      }),
    ).toBe("command-failed");
  });

  it("attributes funnel-off and funnel-remove failures to command funnel", async () => {
    for (const action of ["funnel-off", "remove"] as const) {
      const service = new FederationTailscaleService({
        platform: "linux",
        discoverCommand: async () => ({ command: "/usr/bin/tailscale", version: "1.104.7" }),
        runCommand: async (_command, args) => {
          if (args[0] === "status") {
            return commandResult(
              JSON.stringify({
                BackendState: "Running",
                Self: { Online: true, DNSName: "studio.example.ts.net." },
              }),
            );
          }
          if (args[0] === "serve" && args[1] === "status") {
            return commandResult(
              JSON.stringify({
                Web: {
                  "studio.example.ts.net:443": {
                    Handlers: {
                      "/pwragent-federation": { Proxy: "http://127.0.0.1:47830" },
                    },
                  },
                },
                AllowFunnel: { "studio.example.ts.net:443": true },
              }),
            );
          }
          if (args[0] === "funnel" && args.includes("off")) {
            const err = new Error("funnel off failed") as Error & { stderr?: string };
            err.stderr = "Access denied: requires --operator";
            throw err;
          }
          return commandResult("{}");
        },
        verifyListener: async () => undefined,
      });

      const result = await service.configure({ action, listenPort: 47_830 });
      expect(result.diagnosticCode).toBe("linux-operator-required");
      expect(result.status.diagnostic?.command).toBe("funnel");
    }
  });

  it("forces TAILSCALE_BE_CLI=1 and strips ELECTRON_RENDERER_URL in child env", () => {
    const childEnv = buildTailscaleChildEnv({
      PATH: "/usr/bin:/bin",
      ELECTRON_RENDERER_URL: "http://localhost:5173",
      TAILSCALE_BE_CLI: "0",
    });
    expect(childEnv.TAILSCALE_BE_CLI).toBe("1");
    expect(childEnv.ELECTRON_RENDERER_URL).toBeUndefined();
  });

  it("ignores unrelated Serve handlers and detects proxy port formats", () => {
    expect(
      parseTailscaleServeState(
        {
          Web: {
            "studio.ts.net:443": {
              Handlers: {
                "/": { Proxy: "http://127.0.0.1:3000" },
              },
            },
          },
          AllowFunnel: { "studio.ts.net:443": true },
        },
        47_830,
      ),
    ).toEqual({ state: "off", funnel: false });

    expect(
      classifyTailscaleOutput({
        output: "open /Library/Tailscale/sameuserproof-49349: permission denied",
        platform: "darwin",
        command: "status",
      }),
    ).toBe("macos-admin-required");
  });

  it("kills diagnostic classifier and multi-hostPort Serve parser boundary mutants", () => {
    // Timeout takes priority over output text.
    expect(
      classifyTailscaleOutput({
        output: "Operation not permitted",
        platform: "darwin",
        command: "status",
        timedOut: true,
      }),
    ).toBe("timeout");

    // Non-macOS platforms never return macOS TCC / admin codes.
    expect(
      classifyTailscaleOutput({
        output: "Group Containers tailscale Operation not permitted",
        platform: "linux",
        command: "status",
      }),
    ).toBe("command-failed");

    // macOS generic permission denied without sameuserproof is not macos-admin-required.
    expect(
      classifyTailscaleOutput({
        output: "permission denied",
        platform: "darwin",
        command: "status",
      }),
    ).toBe("command-failed");

    // Linux status command with access denied is not linux-operator-required.
    expect(
      classifyTailscaleOutput({
        output: "access denied",
        platform: "linux",
        command: "status",
      }),
    ).toBe("command-failed");

    // Unparseable exit-0 output without GUI error maps to unparseable-output.
    expect(
      classifyTailscaleOutput({
        output: "unexpected plain text",
        platform: "linux",
        command: "status",
        exitCodeZeroUnparseable: true,
      }),
    ).toBe("unparseable-output");

    // Funnel policy denial classification.
    expect(
      classifyTailscaleOutput({
        output: "Funnel not available; add nodeAttrs funnel",
        platform: "linux",
        command: "funnel",
      }),
    ).toBe("funnel-not-allowed");

    // Multi-hostPort Serve status prefers :443 and detects Funnel if any matching hostPort allows it.
    expect(
      parseTailscaleServeState(
        {
          TCP: {
            "443": { HTTPS: true },
            "8443": { HTTPS: true },
          },
          Web: {
            "studio.ts.net:8443": {
              Handlers: { [PWRAGENT_TAILSCALE_PATH]: { Proxy: "http://127.0.0.1:9999" } },
            },
            "studio.ts.net:443": {
              Handlers: { [PWRAGENT_TAILSCALE_PATH]: { Proxy: "http://127.0.0.1:47830" } },
            },
          },
          AllowFunnel: {
            "studio.ts.net:8443": false,
            "studio.ts.net:443": true,
          },
        },
        47_830,
      ),
    ).toEqual({
      state: "on",
      proxyPort: 47_830,
      funnel: true,
      handlers: [
        { host: "studio.ts.net", port: 8443, https: true, funnel: false, proxyPort: 9999, loopbackTarget: true },
        { host: "studio.ts.net", port: 443, https: true, funnel: true, proxyPort: 47_830, loopbackTarget: true },
      ],
    });

    // Missing TCP[port].HTTPS marks handler as non-HTTPS; non-loopback or extra-path Proxy fails loopbackTarget.
    expect(
      parseTailscaleServeState(
        {
          TCP: { "8080": { HTTP: true }, "8443": { HTTPS: true } },
          Web: {
            "studio.tail.ts.net:8080": {
              Handlers: { [PWRAGENT_TAILSCALE_PATH]: { Proxy: "http://127.0.0.1:47830" } },
            },
            "studio.tail.ts.net:8443": {
              Handlers: { [PWRAGENT_TAILSCALE_PATH]: { Proxy: "http://127.0.0.1:47830/subpath" } },
            },
          },
        },
        47_830,
      ),
    ).toEqual({
      state: "on",
      proxyPort: 47_830,
      funnel: false,
      handlers: [
        { host: "studio.tail.ts.net", port: 8080, https: false, funnel: false, proxyPort: 47_830, loopbackTarget: true },
        { host: "studio.tail.ts.net", port: 8443, https: true, funnel: false, proxyPort: 47_830, loopbackTarget: false },
      ],
    });

    // Boundary ports 1 and 65535 are accepted; 0 and 65536 are rejected.
    expect(isListenerReachableByTailscaleServe("ws://127.0.0.1:1", 1)).toBe(true);
    expect(isListenerReachableByTailscaleServe("ws://127.0.0.1:65535", 65_535)).toBe(true);
    expect(isListenerReachableByTailscaleServe("ws://127.0.0.1:0", 0)).toBe(false);
    expect(isListenerReachableByTailscaleServe("ws://127.0.0.1:65536", 65_536)).toBe(false);
  });

  it("uses the configured non-default Serve HTTPS port for gatewayUrl, repoint, and remove", async () => {
    let removed = false;
    let proxyPort = 47_830;
    const commands: string[][] = [];
    const service = new FederationTailscaleService({
      platform: "darwin",
      discoverCommand: async () => ({ command: "/usr/local/bin/tailscale", version: "1.104.7" }),
      verifyListener: async () => {},
      readExpectedListenPort: async () => 47_831,
      runCommand: async (_cmd, args) => {
        commands.push(args);
        if (args[0] === "status") {
          return commandResult(JSON.stringify({
            BackendState: "Running",
            Self: { Online: true, DNSName: "studio.tail1234.ts.net.", TailscaleIPs: ["100.64.1.2"] },
            CurrentTailnet: { Name: "tail1234.ts.net", MagicDNSSuffix: "tail1234.ts.net", MagicDNSEnabled: true },
          }));
        }
        if (args[0] === "serve" && args[1] === "status") {
          return commandResult(JSON.stringify(removed ? {} : {
            TCP: { "8443": { HTTPS: true } },
            Web: {
              "studio.tail1234.ts.net:8443": {
                Handlers: { [PWRAGENT_TAILSCALE_PATH]: { Proxy: `http://127.0.0.1:${proxyPort}` } },
              },
            },
          }));
        }
        if (args[0] === "serve" && args.includes("off")) {
          removed = true;
          return commandResult("");
        }
        if (args[0] === "serve" && args.includes("--bg")) {
          proxyPort = 47_831;
          return commandResult("");
        }
        return commandResult("");
      },
    });

    const initial = await service.readStatus({ expectedListenPort: 47_830 });
    expect(initial.gatewayUrl).toBe("wss://studio.tail1234.ts.net:8443/pwragent-federation");
    expect(initial.serve.handlers).toEqual([
      { host: "studio.tail1234.ts.net", port: 8443, https: true, funnel: false, proxyPort: 47_830, loopbackTarget: true },
    ]);

    await service.configure({ action: "repoint", listenPort: 47_831 });
    expect(commands).toContainEqual(["serve", "--bg", "--yes", "--https=8443", `--set-path=${PWRAGENT_TAILSCALE_PATH}`, "http://127.0.0.1:47831"]);

    await service.configure({ action: "remove", listenPort: 47_831 });
    expect(commands).toContainEqual(["serve", "--https=8443", `--set-path=${PWRAGENT_TAILSCALE_PATH}`, "off"]);
  });

  it("removes Funnel only from Funnel ports and uses --http for HTTP-only handlers", async () => {
    const commands: string[][] = [];
    let removed = false;
    const service = new FederationTailscaleService({
      platform: "darwin",
      discoverCommand: async () => ({ command: "/usr/local/bin/tailscale", version: "1.104.7" }),
      verifyListener: async () => {},
      runCommand: async (_cmd, args) => {
        commands.push(args);
        if (args[0] === "status") {
          return commandResult(JSON.stringify({
            BackendState: "Running",
            Self: { Online: true, DNSName: "studio.tail1234.ts.net.", TailscaleIPs: ["100.64.1.2"] },
            CurrentTailnet: { Name: "tail1234.ts.net", MagicDNSSuffix: "tail1234.ts.net", MagicDNSEnabled: true },
          }));
        }
        if (args[0] === "serve" && args[1] === "status") {
          return commandResult(JSON.stringify(removed ? {} : {
            TCP: {
              "443": { HTTPS: true },
              "9443": { HTTPS: true },
              "8080": { HTTP: true },
            },
            Web: {
              "studio.tail1234.ts.net:443": {
                Handlers: { [PWRAGENT_TAILSCALE_PATH]: { Proxy: "http://127.0.0.1:47830" } },
              },
              "studio.tail1234.ts.net:9443": {
                Handlers: { [PWRAGENT_TAILSCALE_PATH]: { Proxy: "http://127.0.0.1:47830" } },
              },
              "studio.tail1234.ts.net:8080": {
                Handlers: { [PWRAGENT_TAILSCALE_PATH]: { Proxy: "http://127.0.0.1:47830" } },
              },
            },
            AllowFunnel: {
              "studio.tail1234.ts.net:443": true,
            },
          }));
        }
        if (args[0] === "funnel" && args.includes("--https=9443")) {
          throw new Error("port 9443 is not allowed for Funnel");
        }
        if (args[0] === "serve" && args.includes("--http=8080") && args.includes("off")) {
          removed = true;
          return commandResult("");
        }
        return commandResult("");
      },
    });

    const result = await service.configure({ action: "remove", listenPort: 47_830 });
    expect(result.status.serve.state).toBe("off");
    expect(commands).toContainEqual(["funnel", "--https=443", `--set-path=${PWRAGENT_TAILSCALE_PATH}`, "off"]);
    expect(commands).not.toContainEqual(["funnel", "--https=9443", `--set-path=${PWRAGENT_TAILSCALE_PATH}`, "off"]);
    expect(commands).not.toContainEqual(["funnel", "--https=8080", `--set-path=${PWRAGENT_TAILSCALE_PATH}`, "off"]);
    expect(commands).toContainEqual(["serve", "--https=443", `--set-path=${PWRAGENT_TAILSCALE_PATH}`, "off"]);
    expect(commands).toContainEqual(["serve", "--https=9443", `--set-path=${PWRAGENT_TAILSCALE_PATH}`, "off"]);
    expect(commands).toContainEqual(["serve", "--http=8080", `--set-path=${PWRAGENT_TAILSCALE_PATH}`, "off"]);
  });

  it("does not expose stale OS interface IPs when daemon is unreachable or CLI fails", async () => {
    for (const errText of ["failed to connect to local Tailscale daemon", "generic error"] as const) {
      const service = new FederationTailscaleService({
        platform: "darwin",
        discoverCommand: async () => ({ command: "/usr/local/bin/tailscale", version: "1.104.7" }),
        collectInterfaceAddresses: () => [
          { name: "utun4", address: "100.120.240.52", family: "IPv4", internal: false },
          { name: "utun4", address: "fd7a:115c:a1e0::1", family: "IPv6", internal: false },
        ],
        runCommand: async () => {
          const err = new Error(errText) as Error & { stderr?: string };
          err.stderr = errText;
          throw err;
        },
      });
      const status = await service.readStatus();
      expect(status.deviceState).not.toBe("cli-blocked");
      expect(status.tailnetIPv4).toBeUndefined();
      expect(status.tailnetIPv6).toBeUndefined();
      expect(status.addressSource).toBeUndefined();
    }
  });

  it("enforces an exhaustive fixed allowlist for external Tailscale help and system-settings links", () => {
    for (const target of FEDERATION_TAILSCALE_LINK_TARGETS) {
      expect(isFederationTailscaleLinkTarget(target)).toBe(true);
      const url = FEDERATION_TAILSCALE_LINK_URLS[target];
      expect(url).toMatch(/^(?:https:\/\/|x-apple\.systempreferences:)/);
    }
    expect(Object.keys(FEDERATION_TAILSCALE_LINK_URLS).sort()).toEqual(
      [...FEDERATION_TAILSCALE_LINK_TARGETS].sort(),
    );
    for (const bad of ["__proto__", "constructor", "toString", "javascript:alert(1)", ""]) {
      expect(isFederationTailscaleLinkTarget(bad)).toBe(false);
    }
  });
});

function commandResult(stdout: string) {
  return { stdout, stderr: "" };
}
