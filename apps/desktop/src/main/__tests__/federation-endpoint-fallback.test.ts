import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectError } from "@pwragent/federation/pwr-connect/errors";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import { PWRDRVR_CONNECT_ENDPOINT } from "../federation/pwrdrvr-connect";

const metaStore = vi.hoisted(() => new Map<string, string>());

vi.mock("../state/app-state", () => ({
  getAppStateDb: () => ({
    getMeta: (key: string) => metaStore.get(key) ?? "",
    setMeta: (key: string, value: string) => void metaStore.set(key, value),
  }),
  isAppStateInitialized: () => true,
}));

const LAN = "ws://192.168.1.20:47830";
const TAILSCALE = "wss://studio.example.ts.net/pwragent-federation";
const CLOUDFLARE = "wss://federation.example.com";
const LAST_ENDPOINT_KEY = "federation_gateway_last_endpoint";

type FallbackHarness = {
  stopping: boolean;
  configuredEndpoints: string[];
  endpointStatuses: Map<
    string,
    { state: string; lastError?: string; lastConnectedAt?: number }
  >;
  connectClient: (gatewayUrl: string) => Promise<void>;
  connectToGateway: () => Promise<void>;
  markEndpointConnected: (gatewayUrl: string) => void;
};

function createHarness(endpoints: string[]): FallbackHarness {
  const runtime = new DesktopFederationRuntime() as unknown as FallbackHarness;
  runtime.stopping = false;
  runtime.configuredEndpoints = endpoints;
  return runtime;
}

describe("federation endpoint fallback", () => {
  beforeEach(() => {
    metaStore.clear();
  });

  it("walks endpoints in configured order and stops at the first success", async () => {
    const runtime = createHarness([LAN, TAILSCALE, CLOUDFLARE]);
    const attempts: string[] = [];
    runtime.connectClient = async (gatewayUrl) => {
      attempts.push(gatewayUrl);
      if (gatewayUrl !== CLOUDFLARE) {
        throw new Error(`connect ECONNREFUSED ${gatewayUrl}`);
      }
    };

    await runtime.connectToGateway();

    expect(attempts).toEqual([LAN, TAILSCALE, CLOUDFLARE]);
    expect(runtime.endpointStatuses.get(LAN)).toMatchObject({
      state: "failed",
    });
    expect(runtime.endpointStatuses.get(LAN)?.lastError).toBeTruthy();
    expect(runtime.endpointStatuses.get(TAILSCALE)).toMatchObject({
      state: "failed",
    });
  });

  it("starts in configured order despite a saved successful fallback from a previous app run", async () => {
    metaStore.set(LAST_ENDPOINT_KEY, CLOUDFLARE);
    const runtime = createHarness([LAN, TAILSCALE, CLOUDFLARE]);
    const attempts: string[] = [];
    runtime.connectClient = async (gatewayUrl) => {
      attempts.push(gatewayUrl);
    };

    await runtime.connectToGateway();

    expect(attempts).toEqual([LAN]);
  });

  it("starts again at the first configured endpoint after a fallback succeeds", async () => {
    const runtime = createHarness([LAN, TAILSCALE, CLOUDFLARE]);
    const attempts: string[] = [];
    let lanAvailable = false;
    runtime.connectClient = async (gatewayUrl) => {
      attempts.push(gatewayUrl);
      if (gatewayUrl === LAN && !lanAvailable) {
        throw new Error("connect ECONNREFUSED");
      }
      runtime.markEndpointConnected(gatewayUrl);
    };

    await runtime.connectToGateway();
    expect(attempts).toEqual([LAN, TAILSCALE]);

    attempts.length = 0;
    lanAvailable = true;
    await runtime.connectToGateway();
    expect(attempts).toEqual([LAN]);
  });

  it("ignores a remembered endpoint that is no longer configured", async () => {
    metaStore.set(LAST_ENDPOINT_KEY, "wss://removed.example.com");
    const runtime = createHarness([LAN, TAILSCALE]);
    const attempts: string[] = [];
    runtime.connectClient = async (gatewayUrl) => {
      attempts.push(gatewayUrl);
    };

    await runtime.connectToGateway();

    expect(attempts).toEqual([LAN]);
  });

  // Every endpoint authenticates against the same pinned gateway identity, so
  // an auth-class failure is a property of the pairing, not of one path.
  // Continuing would let a later endpoint's network error mask a broken pin.
  it("stops the walk on an auth-class failure instead of trying more endpoints", async () => {
    const runtime = createHarness([LAN, TAILSCALE, CLOUDFLARE]);
    const attempts: string[] = [];
    runtime.connectClient = async (gatewayUrl) => {
      attempts.push(gatewayUrl);
      throw new Error("Invalid federation auth challenge signature");
    };

    await expect(runtime.connectToGateway()).rejects.toThrow(
      "Invalid federation auth challenge signature",
    );
    expect(attempts).toEqual([LAN]);
  });

  it("keeps walking past a transport-class failure", async () => {
    const runtime = createHarness([LAN, TAILSCALE]);
    const attempts: string[] = [];
    runtime.connectClient = async (gatewayUrl) => {
      attempts.push(gatewayUrl);
      if (gatewayUrl === LAN) throw new Error("connect ECONNREFUSED");
    };

    await runtime.connectToGateway();

    expect(attempts).toEqual([LAN, TAILSCALE]);
  });

  it("reports every endpoint failure instead of hiding LAN behind Tailscale DNS", async () => {
    const runtime = createHarness([LAN, TAILSCALE]);
    runtime.connectClient = async (gatewayUrl) => {
      throw new Error(gatewayUrl === LAN
        ? "connect ECONNREFUSED 192.168.1.20:47830"
        : "getaddrinfo ENOTFOUND studio.example.ts.net");
    };

    await expect(runtime.connectToGateway()).rejects.toThrow(
      "Federation gateway is unreachable on every configured endpoint. "
      + "ws://192.168.1.20:47830: connect ECONNREFUSED 192.168.1.20:47830; "
      + "wss://studio.example.ts.net: getaddrinfo ENOTFOUND studio.example.ts.net",
    );
  });

  it("names PwrDrvr Connect in a failure without its internal address", async () => {
    const runtime = createHarness([LAN, PWRDRVR_CONNECT_ENDPOINT]);
    runtime.connectClient = async (gatewayUrl) => {
      throw gatewayUrl === LAN ? new Error("connect ECONNREFUSED 192.168.1.20:47830") : new ConnectError("offline");
    };

    await expect(runtime.connectToGateway()).rejects.toThrow(
      /ws:\/\/192\.168\.1\.20:47830: connect ECONNREFUSED 192\.168\.1\.20:47830; PwrDrvr Connect: offline$/,
    );
  });

  it("tries LAN before a remembered Tailscale endpoint that cannot resolve", async () => {
    metaStore.set(LAST_ENDPOINT_KEY, TAILSCALE);
    const runtime = createHarness([LAN, TAILSCALE]);
    const attempts: string[] = [];
    runtime.connectClient = async (gatewayUrl) => {
      attempts.push(gatewayUrl);
      if (gatewayUrl === TAILSCALE) {
        throw new Error("getaddrinfo ENOTFOUND studio.example.ts.net");
      }
    };

    await runtime.connectToGateway();

    expect(attempts).toEqual([LAN]);
  });

  it("continues to a healthy fallback after a malformed endpoint", async () => {
    const malformed = "ws://gateway.example.com:bad";
    const runtime = createHarness([malformed, LAN]);
    const attempts: string[] = [];
    runtime.connectClient = async (gatewayUrl) => {
      attempts.push(gatewayUrl);
      if (gatewayUrl === malformed) throw new Error("Invalid URL");
    };

    await runtime.connectToGateway();

    expect(attempts).toEqual([malformed, LAN]);
    expect(runtime.endpointStatuses.get(malformed)).toMatchObject({
      state: "failed",
      lastError: "Invalid URL",
    });
  });

  it("safely labels malformed endpoints when every attempt fails", async () => {
    const runtime = createHarness([
      "ws://user:password@gateway.example.com:bad/private?token=secret",
      LAN,
    ]);
    runtime.connectClient = async (gatewayUrl) => {
      throw new Error(gatewayUrl === LAN ? "connect ECONNREFUSED" : "Invalid URL");
    };

    await expect(runtime.connectToGateway()).rejects.toThrow(
      "Federation gateway is unreachable on every configured endpoint. "
      + "Invalid endpoint (attempt 1): Invalid URL; "
      + "ws://192.168.1.20:47830: connect ECONNREFUSED",
    );
  });

  it("omits credentials, paths, and query tokens from endpoint labels", async () => {
    const runtime = createHarness([
      "wss://user:password@gateway.example.com/private?token=secret",
    ]);
    runtime.connectClient = async () => {
      throw new Error("connect ECONNREFUSED");
    };

    await expect(runtime.connectToGateway()).rejects.toThrow(
      /^Federation gateway is unreachable on every configured endpoint\. wss:\/\/gateway\.example\.com: connect ECONNREFUSED$/,
    );
  });

  it("records active endpoint status without persisting a preferred endpoint", () => {
    const runtime = createHarness([LAN, TAILSCALE]);
    expect(metaStore.get(LAST_ENDPOINT_KEY)).toBeUndefined();

    runtime.markEndpointConnected(TAILSCALE);

    expect(metaStore.get(LAST_ENDPOINT_KEY)).toBeUndefined();
    expect(runtime.endpointStatuses.get(TAILSCALE)).toMatchObject({
      state: "active",
    });
    expect(
      runtime.endpointStatuses.get(TAILSCALE)?.lastConnectedAt,
    ).toBeTypeOf("number");
  });
});
