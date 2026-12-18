import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type {
  FederationTailscaleAction,
  FederationTailscalePlatform,
  FederationTailscaleStatus,
} from "@pwragent/shared/contracts/federation";
import {
  FederationTailscaleService,
  PWRAGENT_TAILSCALE_PATH,
} from "../federation/federation-tailscale";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

vi.mock(import("node:fs/promises"), async (importOriginal) => {
  const fs = await importOriginal();
  return {
    ...fs,
    access: (...args: Parameters<typeof fs.access>) => {
      // Model a host lookup that cannot finish while the scheduler is draining.
      if (String(args[0]).startsWith("/Applications/Tailscale.app")) {
        return new Promise<void>(() => { /* Deliberately never settles. */ });
      }
      return fs.access(...args);
    },
  };
});

type SimulatedTailscaleWorld = {
  backendState: "Running" | "Stopped" | "NeedsLogin" | "NeedsMachineAuth" | "Starting";
  servePort?: number;
  funnel: boolean;
  cliFault: "none" | "tcc" | "daemon-unreachable" | "operator-required" | "timeout";
  staleInterfaceIp: boolean;
};

type DstOp =
  | { kind: "read" }
  | { kind: "configure"; action: FederationTailscaleAction; port: number }
  | {
      kind: "setWorld";
      backendState: SimulatedTailscaleWorld["backendState"];
      cliFault: SimulatedTailscaleWorld["cliFault"];
      staleInterfaceIp: boolean;
    };

const SECRET_SENTINEL = "nodekey:secret-peer-alpha-99112233";

function makeScheduledService(
  scheduler: fc.Scheduler,
  platform: "darwin" | "linux" | "win32",
  world: SimulatedTailscaleWorld,
) {
  let discoverCalls = 0;
  let commandCalls = 0;
  const commandsRun: string[][] = [];

  const service = new FederationTailscaleService({
    platform,
    collectInterfaceAddresses: () =>
      world.staleInterfaceIp
        ? [
            { name: "utun4", address: "100.120.240.52", family: "IPv4", internal: false },
            { name: "utun4", address: "fd7a:115c:a1e0::d801:f0af", family: "IPv6", internal: false },
          ]
        : [],
    discoverCommand: async () => {
      await scheduler.schedule(Promise.resolve("discover"));
      discoverCalls += 1;
      return { command: "/usr/local/bin/tailscale", version: "1.104.7" };
    },
    detectAppVariant: async () => platform === "darwin"
      ? await scheduler.schedule(Promise.resolve("standalone" as const), "detectAppVariant")
      : undefined,
    verifyListener: async () => {
      await scheduler.schedule(Promise.resolve("verifyListener"));
    },
    clearPublicUrlIfMatching: async () => {
      await scheduler.schedule(Promise.resolve("clearPublicUrl"));
    },
    runCommand: async (_command: string, args: string[]) => {
      await scheduler.schedule(Promise.resolve(`cmd:${args[0] ?? ""}`));
      commandCalls += 1;
      commandsRun.push([...args]);
      expect(args.includes("reset")).toBe(false);

      if (world.cliFault === "timeout") {
        const err = new Error(`timed out (${SECRET_SENTINEL})`) as Error & {
          killed?: boolean;
          signal?: string;
        };
        err.killed = true;
        err.signal = "SIGTERM";
        throw err;
      }
      if (world.cliFault === "tcc" && platform === "darwin") {
        const err = new Error(`Group Containers tailscale blocked (${SECRET_SENTINEL})`) as Error & {
          stderr?: string;
        };
        err.stderr = `open ~/Library/Group Containers/group.io.tailscale: Operation not permitted (${SECRET_SENTINEL})`;
        throw err;
      }
      if (world.cliFault === "daemon-unreachable") {
        const err = new Error(`failed to connect to local Tailscale (${SECRET_SENTINEL})`) as Error & {
          stderr?: string;
        };
        err.stderr = `failed to connect to local Tailscale daemon (${SECRET_SENTINEL})`;
        throw err;
      }

      if (args[0] === "status") {
        return {
          stdout: JSON.stringify({
            BackendState: world.backendState,
            CurrentTailnet: {
              Name: "alice@example.com",
              MagicDNSSuffix: "tail9c1f.ts.net",
              MagicDNSEnabled: true,
            },
            CertDomains: ["studio.tail9c1f.ts.net"],
            Self: {
              Online: world.backendState === "Running",
              DNSName: "studio.tail9c1f.ts.net.",
              HostName: "studio",
              TailscaleIPs: ["100.120.240.52", "fd7a:115c:a1e0::d801:f0af"],
              CapMap: { https: [], funnel: [] },
            },
            Peer: {
              [SECRET_SENTINEL]: { DNSName: "secret-peer.ts.net." },
            },
          }),
          stderr: "",
        };
      }

      if (args[0] === "serve" && args[1] === "status") {
        if (world.cliFault === "operator-required") {
          const err = new Error(`Access denied (${SECRET_SENTINEL})`) as Error & { stderr?: string };
          err.stderr = `Access denied: requires --operator (${SECRET_SENTINEL})`;
          throw err;
        }
        const handlers =
          world.servePort !== undefined
            ? {
                [PWRAGENT_TAILSCALE_PATH]: {
                  Proxy: `http://127.0.0.1:${world.servePort}`,
                },
              }
            : {};
        return {
          stdout: JSON.stringify({
            Web: {
              "studio.tail9c1f.ts.net:443": { Handlers: handlers },
            },
            ...(world.funnel ? { AllowFunnel: { "studio.tail9c1f.ts.net:443": true } } : {}),
          }),
          stderr: "",
        };
      }

      if (world.cliFault === "operator-required") {
        const err = new Error(`Access denied (${SECRET_SENTINEL})`) as Error & { stderr?: string };
        err.stderr = `Access denied: requires --operator (${SECRET_SENTINEL})`;
        throw err;
      }

      if ((args[0] === "serve" || args[0] === "funnel") && args.includes("off")) {
        expect(args).toContain(`--set-path=${PWRAGENT_TAILSCALE_PATH}`);
        if (args[0] === "funnel") {
          world.funnel = false;
        } else {
          world.servePort = undefined;
          world.funnel = false;
        }
        return { stdout: "", stderr: "" };
      }

      if ((args[0] === "serve" || args[0] === "funnel") && args.includes("--bg")) {
        expect(args).toContain(`--set-path=${PWRAGENT_TAILSCALE_PATH}`);
        const targetArg = args[args.length - 1] ?? "";
        const match = /:(\d+)$/.exec(targetArg);
        if (match) {
          world.servePort = Number(match[1]);
        }
        world.funnel = args[0] === "funnel";
        return { stdout: "", stderr: "" };
      }

      return { stdout: "{}", stderr: "" };
    },
  });

  return {
    service,
    stats: () => ({ discoverCalls, commandCalls, commandsRun }),
  };
}

function assertStatusInvariants(
  status: FederationTailscaleStatus,
  platform: FederationTailscalePlatform,
) {
  // Never leak raw peer names, node keys, or stdout/stderr into status.
  expect(JSON.stringify(status)).not.toContain(SECRET_SENTINEL);
  expect(JSON.stringify(status)).not.toContain("secret-peer.ts.net");

  // Disconnected and unknown states never expose stale interface IPs.
  if (status.deviceState !== "running" && status.deviceState !== "cli-blocked") {
    expect(status.tailnetIPv4).toBeUndefined();
    expect(status.tailnetIPv6).toBeUndefined();
    expect(status.addressSource).toBeUndefined();
  }

  // Non-Linux platforms never emit linux-operator-required.
  if (platform !== "linux") {
    expect(status.diagnostic?.code).not.toBe("linux-operator-required");
    expect(status.operatorRequired).not.toBe(true);
  }
}

describe("FederationTailscaleService DST & scaling budgets", () => {
  it("settles coalesced simulated macOS reads without host app detection", async () => {
    const scheduler = fc.schedulerFor([1, 2, 3, 4]);
    const { service, stats } = makeScheduledService(scheduler, "darwin", {
      backendState: "Running",
      funnel: false,
      cliFault: "none",
      staleInterfaceIp: true,
    });
    let settled = false;
    const reads = Promise.all([
      service.readStatus({ expectedListenPort: 47_830 }),
      service.readStatus({ expectedListenPort: 47_830 }),
    ]).finally(() => { settled = true; });

    await drainSchedulerUntil(scheduler, () => settled);

    expect((await reads).map((result) => result.appVariant)).toEqual(["standalone", "standalone"]);
    expect(stats()).toMatchObject({ discoverCalls: 1, commandCalls: 2 });
  });

  it("coalesces N concurrent readStatus calls into O(1) subprocesses (n = 1, 5, 20)", async () => {
    for (const n of [1, 5, 20]) {
      let discoverCalls = 0;
      let commandCalls = 0;
      let releaseStatus!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseStatus = resolve;
      });

      const service = new FederationTailscaleService({
        platform: "darwin",
        detectAppVariant: async () => "standalone",
        discoverCommand: async () => {
          discoverCalls += 1;
          await gate;
          return { command: "/usr/local/bin/tailscale", version: "1.104.7" };
        },
        runCommand: async (_command, args) => {
          commandCalls += 1;
          if (args[0] === "status") {
            return {
              stdout: JSON.stringify({
                BackendState: "Running",
                Self: { Online: true, DNSName: "studio.tail9c1f.ts.net." },
              }),
              stderr: "",
            };
          }
          return { stdout: "{}", stderr: "" };
        },
      });

      const pending = Array.from({ length: n }, () => service.readStatus());
      releaseStatus();
      const results = await Promise.all(pending);

      expect(results).toHaveLength(n);
      expect(discoverCalls).toBe(1);
      expect(commandCalls).toBe(2);
    }
  });

  it("reuses the discovered CLI inside configure() without repeating discovery", async () => {
    let discoverCalls = 0;
    const service = new FederationTailscaleService({
      platform: "darwin",
      detectAppVariant: async () => "standalone",
      discoverCommand: async () => {
        discoverCalls += 1;
        return { command: "/usr/local/bin/tailscale", version: "1.104.7" };
      },
      verifyListener: async () => undefined,
      runCommand: async (_command, args) => {
        if (args[0] === "status") {
          return {
            stdout: JSON.stringify({
              BackendState: "Running",
              CurrentTailnet: { MagicDNSSuffix: "tail9c1f.ts.net", MagicDNSEnabled: true },
              Self: { Online: true, DNSName: "studio.tail9c1f.ts.net." },
            }),
            stderr: "",
          };
        }
        if (args[0] === "serve" && args[1] === "status") {
          return {
            stdout: JSON.stringify({
              Web: {
                "studio.tail9c1f.ts.net:443": {
                  Handlers: {
                    [PWRAGENT_TAILSCALE_PATH]: { Proxy: "http://127.0.0.1:47830" },
                  },
                },
              },
            }),
            stderr: "",
          };
        }
        return { stdout: "", stderr: "" };
      },
    });

    const result = await service.configure({ action: "serve-on", listenPort: 47_830 });
    expect(result.status.serve.state).toBe("on");
    expect(discoverCalls).toBe(1);
  });

  it("preserves sanitization, path scoping, and state invariants under arbitrary scheduled async interleavings", async () => {
    const opArb: fc.Arbitrary<DstOp> = fc.oneof(
      fc.constant({ kind: "read" as const }),
      fc.record({
        kind: fc.constant("configure" as const),
        action: fc.constantFrom<FederationTailscaleAction>(
          "serve-on",
          "funnel-on",
          "funnel-off",
          "repoint",
          "remove",
        ),
        port: fc.constantFrom(47_830, 47_831),
      }),
      fc.record({
        kind: fc.constant("setWorld" as const),
        backendState: fc.constantFrom<SimulatedTailscaleWorld["backendState"]>(
          "Running",
          "Stopped",
          "NeedsLogin",
          "NeedsMachineAuth",
          "Starting",
        ),
        cliFault: fc.constantFrom<SimulatedTailscaleWorld["cliFault"]>(
          "none",
          "tcc",
          "daemon-unreachable",
          "operator-required",
          "timeout",
        ),
        staleInterfaceIp: fc.boolean(),
      }),
    );

    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.constantFrom<"darwin" | "linux" | "win32">("darwin", "linux", "win32"),
        fc.array(opArb, { minLength: 2, maxLength: 8, size: "max" }),
        async (scheduler, platform, ops) => {
          const world: SimulatedTailscaleWorld = {
            backendState: "Running",
            servePort: undefined,
            funnel: false,
            cliFault: "none",
            staleInterfaceIp: true,
          };
          const { service } = makeScheduledService(scheduler, platform, world);
          const outcomes: Array<Promise<void>> = [];
          let pending = 0;

          for (const op of ops) {
            if (op.kind === "setWorld") {
              world.backendState = op.backendState;
              world.cliFault = op.cliFault;
              world.staleInterfaceIp = op.staleInterfaceIp;
              continue;
            }
            pending += 1;
            const p = (async () => {
              try {
                if (op.kind === "read") {
                  const status = await service.readStatus({ expectedListenPort: 47_830 });
                  assertStatusInvariants(status, platform);
                } else {
                  const response = await service.configure({
                    action: op.action,
                    listenPort: op.port,
                  });
                  assertStatusInvariants(response.status, platform);
                  expect(JSON.stringify(response)).not.toContain(SECRET_SENTINEL);
                }
              } catch (error) {
                expect(String(error)).not.toContain(SECRET_SENTINEL);
              } finally {
                pending -= 1;
              }
            })();
            outcomes.push(p);
          }

          await drainSchedulerUntil(scheduler, () => pending === 0);
          await Promise.all(outcomes);
        },
      ),
      { numRuns: dstRunCount(25) },
    );
  });
});
