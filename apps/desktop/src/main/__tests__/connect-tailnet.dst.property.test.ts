import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import { ConnectBridge } from "@pwragent/federation/pwf3-transport/connect-bridge";
import { generateFederationIdentityKeyPair } from "@pwragent/federation/federation-identity";
import type { PhoneIngressPolicy } from "@pwragent/federation/federation-transport";
import type { ConnectRegistration } from "../federation/cloudflare-setup-storage";
import { disposeManagedConnect, getManagedConnect } from "../federation/connect-service";
import { dstRunCount } from "./helpers/dst-kit";

type RouteKind = "tailscale-serve" | "tailscale-direct";
type TailnetCondition =
  | "ok"
  | "tailscale-off"
  | "funnel-on"
  | "loopback-only"
  | "cli-blocked"
  | "wrong-host"
  | "port-changed"
  | "listener-off";

type Command =
  | { kind: "condition"; condition: TailnetCondition }
  | { kind: "revoke"; key: "kept" | "extra" }
  | { kind: "remove-attachments" }
  | { kind: "pair" }
  | { kind: "retry" }
  | { kind: "recheck" }
  | { kind: "unlink"; failSave: boolean }
  | { kind: "restart" }
  | { kind: "wait"; seconds: number }
  | { kind: "step"; count: number };

const [keptKey, extraKey] = ["A".repeat(43), "B".repeat(43)] as const;

const world = vi.hoisted(() => ({
  route: "tailscale-direct" as RouteKind,
  condition: "ok" as TailnetCondition,
  failSave: false,
  saved: undefined as ConnectRegistration | undefined,
  schedule: (async () => {}) as (label: string) => Promise<unknown>,
  gateway: undefined as unknown,
  bridge: undefined as unknown,
  ingressCalls: 0,
  statusReads: 0,
}));

function buildTailscaleStatus() {
  const { condition, route } = world;
  if (condition === "tailscale-off") {
    return {
      platform: "darwin" as const,
      appVariant: "standalone" as const,
      deviceState: "stopped" as const,
      installed: true,
      connected: false,
      serveConfigured: false,
      funnelConfigured: false,
      serve: { state: "off" as const, funnel: false, handlers: [] },
    };
  }
  if (condition === "cli-blocked") {
    return {
      platform: "darwin" as const,
      appVariant: "app-store" as const,
      deviceState: "cli-blocked" as const,
      installed: true,
      connected: false,
      tailnetIPv4: "100.64.10.1",
      tailnetIPv6: "fd7a:115c:a1e0::1",
      serveConfigured: false,
      funnelConfigured: false,
      serve: { state: "off" as const, funnel: false, handlers: [] },
    };
  }
  const dnsName = condition === "wrong-host" ? "renamed.example.ts.net" : "studio.example.ts.net";
  const funnel = condition === "funnel-on";
  const servePort = condition === "port-changed" && route === "tailscale-serve" ? 9443 : 8443;
  return {
    platform: "darwin" as const,
    appVariant: "standalone" as const,
    deviceState: "running" as const,
    installed: true,
    connected: true,
    dnsName,
    magicDnsEnabled: true,
    tailnetIPv4: "100.64.10.1",
    tailnetIPv6: "fd7a:115c:a1e0::1",
    serveConfigured: route === "tailscale-serve",
    funnelConfigured: funnel,
    serve: route === "tailscale-serve"
      ? {
          state: "on" as const,
          proxyPort: 12345,
          funnel,
          handlers: [{
            host: dnsName,
            port: servePort,
            https: true,
            funnel,
            proxyPort: 12345,
            loopbackTarget: true,
          }],
        }
      : { state: "off" as const, funnel: false, handlers: [] },
  };
}

function isConditionHealthy(route: RouteKind, condition: TailnetCondition): boolean {
  if (route === "tailscale-direct") {
    return condition === "ok" || condition === "funnel-on" || condition === "cli-blocked";
  }
  return condition === "ok" || condition === "loopback-only";
}

vi.mock("../federation/federation-tailscale", () => ({
  getFederationTailscaleService: () => ({
    readStatus: async () => {
      world.statusReads++;
      await world.schedule("tailscale-status");
      return buildTailscaleStatus();
    },
  }),
}));

vi.mock("../federation/owner-access", () => ({
  getConnectOwner: () => ({
    connectBridge: world.bridge,
    connectGateway: () => (world.condition === "listener-off" ? undefined : world.gateway),
    directConnectGateway: () => (world.condition === "listener-off" ? undefined : world.gateway),
    directListenerInfo: () => ({
      mode: "gateway" as const,
      listenHost: world.condition === "loopback-only" ? "127.0.0.1" : "0.0.0.0",
      listenPort: world.condition === "port-changed" && world.route === "tailscale-direct" ? 12346 : 12345,
      listenerRunning: world.condition !== "listener-off",
    }),
    loopbackListenPort: () => (world.condition === "listener-off" ? undefined : 12345),
    localFederationDisplayName: () => "Studio",
    phoneOmissions: () => [],
    onPeerLabelsChanged: () => () => {},
    onRemoteBackendEvent: () => () => {},
    setPhoneIngress: (next?: unknown) => {
      if (next !== undefined) world.ingressCalls++;
    },
  }),
}));
vi.mock("../app-server/backend-registry", () => ({ getDesktopBackendRegistry: () => ({ onEvent: () => () => {} }) }));
vi.mock("../app-server/navigation-query-source", () => ({ loadLocalNavigationQueryIndex: async () => ({ threads: [] }) }));
vi.mock("../runtime-lease-manager", () => ({
  getRuntimeLeaseManager: () => ({
    acquire: () => ({ acquired: true }),
    release: () => {},
    snapshot: () => ({ leaseHeld: true }),
  }),
}));
vi.mock("../federation/cloudflare-setup-storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../federation/cloudflare-setup-storage")>();
  return {
    ...actual,
    requireSecureStorage: () => {},
    getCloudflareSetupStorageVersion: () => 1,
    hasConnectRegistration: async () => Boolean(world.saved),
    loadConnectRegistration: async () => {
      await world.schedule("load-reg");
      return world.saved;
    },
    saveConnectRegistration: async (value: ConnectRegistration | undefined) => {
      await world.schedule("save-reg");
      if (world.failSave) throw new Error("storage locked");
      world.saved = value;
    },
    loadCloudflareSetup: async () => undefined,
  };
});

afterEach(async () => {
  world.schedule = async () => {};
  await disposeManagedConnect();
  vi.useRealTimers();
});

function inOrder(): Pick<fc.Scheduler, "count" | "waitOne" | "schedule"> {
  const waiting: (() => void)[] = [];
  return {
    count: () => waiting.length,
    waitOne: async () => waiting.shift()?.(),
    schedule: <T>(value: Promise<T>) => new Promise<T>((resolve) => waiting.push(() => resolve(value))),
  };
}

async function replay(
  scheduler: Pick<fc.Scheduler, "count" | "waitOne" | "schedule">,
  route: RouteKind,
  initialCondition: TailnetCondition,
  commands: Command[],
) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  world.route = route;
  world.condition = initialCondition;
  world.failSave = false;
  world.ingressCalls = 0;
  world.statusReads = 0;
  world.bridge = new ConnectBridge();
  world.schedule = async () => {};
  world.saved = {
    host: "00000000-0000-4000-8000-000000000001",
    hostname: "studio.example.ts.net",
    ...(route === "tailscale-direct"
      ? { direct: true as const, port: 12345 }
      : { tailscale: true as const, port: 8443 }),
    privateKeyPem: generateFederationIdentityKeyPair().privateKeyPem,
    devices: [
      { key: keptKey, send: true, permissions: ["attachments"] },
      { key: extraKey, send: false },
    ],
  };

  const violations: string[] = [];
  const attachedRoutes = new Set<{ pins: () => readonly { id: string; scopes: bigint }[] }>();
  world.gateway = {
    securityProbes: {},
    attachPhone: (
      _host: string,
      options: { signal: AbortSignal; local?: { pins: () => readonly { id: string; scopes: bigint }[] } },
      policy: PhoneIngressPolicy,
    ) => {
      if (policy.kind !== route) violations.push(`attached wrong policy ${policy.kind} for ${route}`);
      const entry = { pins: () => options.local?.pins() ?? [] };
      attachedRoutes.add(entry);
      options.signal.addEventListener("abort", () => attachedRoutes.delete(entry), { once: true });
      return () => !options.signal.aborted;
    },
  };

  const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
  const revokedKeys = new Set<string>();
  let attachmentsRemoved = false;
  let unlinked = false;
  let service = getManagedConnect();

  const checkInvariants = () => {
    // Tailnet routes must never register PwrDrvr Connect relay ingress.
    if (world.ingressCalls > 0) violations.push("tailnet route registered PwrDrvr Connect relay ingress");
    const status = service.status;
    // A revoked key must never reappear in status or active pins.
    for (const key of revokedKeys) {
      if (status.devices?.some((device) => device.key === key)) {
        violations.push(`revoked key ${key.slice(0, 8)} reappeared in status`);
      }
      for (const attached of attachedRoutes) {
        try {
          if (attached.pins().some((pin) => pin.id === `device-${key}`)) {
            violations.push(`revoked key ${key.slice(0, 8)} reappeared in active pins`);
          }
        } catch {
          // Detached pin getter throws when inactive.
        }
      }
    }
    if (attachmentsRemoved) {
      const kept = status.devices?.find((device) => device.key === keptKey);
      if (kept?.permissions?.includes("attachments")) {
        violations.push("withdrawn attachments permission reappeared in status");
      }
    }
    if (unlinked && (attachedRoutes.size > 0 || status.linked)) {
      violations.push("route or linked state remained after successful unlink");
    }
    // Failed unlink must never hide saved devices while saved record remains on disk.
    if (!unlinked && world.saved && status.state === "failed" && status.linked && status.devices === undefined) {
      violations.push("saved devices disappeared while record still existed on disk");
    }
    // Never leave an active route attached when status is failed/off.
    if (status.state === "off" && attachedRoutes.size > 0) {
      violations.push("route remained attached in off state");
    }
  };

  const drain = async (limit = 100) => {
    for (let i = 0; i < limit; i++) {
      await turn();
      checkInvariants();
      if (!scheduler.count()) return;
      await scheduler.waitOne();
    }
  };

  try {
    await service.run({ action: "restore" });
    checkInvariants();
    // Cold start offline must NEVER attach a route while preserving saved phones.
    if (!isConditionHealthy(route, initialCondition)) {
      expect(attachedRoutes.size).toBe(0);
      expect(service.status.linked).toBe(true);
      expect(service.status.devices).toHaveLength(2);
    }

    world.schedule = (label) => scheduler.schedule(Promise.resolve(), label);
    let pending = Promise.resolve();
    for (const cmd of commands) {
      if (cmd.kind === "condition") {
        world.condition = cmd.condition;
      } else if (cmd.kind === "revoke") {
        const targetKey = cmd.key === "kept" ? keptKey : extraKey;
        if (unlinked || !service.status.devices?.some((device) => device.key === targetKey)) continue;
        revokedKeys.add(targetKey);
        pending = Promise.all([pending, service.run({ action: "connect-revoke", key: targetKey }).catch(() => {})]).then(() => {});
      } else if (cmd.kind === "remove-attachments") {
        if (unlinked || revokedKeys.has(keptKey) || !service.status.devices?.some((device) => device.key === keptKey && device.send)) continue;
        attachmentsRemoved = true;
        pending = Promise.all([
          pending,
          service.run({ action: "connect-permission", key: keptKey, permission: "attachments", allow: false }).catch(() => {}),
        ]).then(() => {});
      } else if (cmd.kind === "pair") {
        if (unlinked) continue;
        pending = Promise.all([pending, service.run({ action: "connect-pair" }).catch(() => {})]).then(() => {});
      } else if (cmd.kind === "retry") {
        if (unlinked) continue;
        pending = Promise.all([pending, service.run({ action: "connect-retry" }).catch(() => {})]).then(() => {});
      } else if (cmd.kind === "recheck") {
        if (unlinked) continue;
        service.recheck();
      } else if (cmd.kind === "unlink") {
        if (unlinked) continue;
        world.failSave = cmd.failSave;
        pending = Promise.all([pending, service.run({ action: "connect-unlink" }).catch(() => {})]).then(() => {
          world.failSave = false;
          if (!world.saved) unlinked = true;
        });
      } else if (cmd.kind === "restart") {
        world.schedule = async () => {};
        await drain();
        await pending;
        await disposeManagedConnect();
        service = getManagedConnect();
        world.schedule = (label) => scheduler.schedule(Promise.resolve(), label);
        pending = service.run({ action: "restore" }).catch(() => {});
      } else if (cmd.kind === "wait") {
        for (let elapsed = 0; elapsed < cmd.seconds; elapsed += 2) {
          await vi.advanceTimersByTimeAsync(2000);
          await drain();
        }
      } else if (cmd.kind === "step") {
        await drain(cmd.count);
      }
      checkInvariants();
    }

    world.schedule = async () => {};
    world.failSave = false;
    await drain();
    await pending;

    // Final health check: when condition is unhealthy, requesting a QR must NEVER issue an invite.
    if (!unlinked && !isConditionHealthy(route, world.condition)) {
      await service.run({ action: "connect-pair" }).catch(() => {});
      expect(service.status.invite).toBeUndefined();
    }

    // Recovery check: when condition returns to ok, retry brings the route back online with revocations preserved.
    if (!unlinked) {
      world.condition = "ok";
      await service.run({ action: "connect-retry" });
      expect(service.status.state).toBe("online");
      expect(service.status.route).toBe(route);
      expect(attachedRoutes.size).toBe(1);
      for (const key of revokedKeys) {
        expect(service.status.devices?.some((d) => d.key === key)).toBe(false);
      }
    }
    expect(violations).toEqual([]);
  } finally {
    world.schedule = async () => {};
    const closing = disposeManagedConnect();
    await drain();
    await closing;
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  }
}

const conditionArb = fc.constantFrom<TailnetCondition>(
  "ok",
  "tailscale-off",
  "funnel-on",
  "loopback-only",
  "cli-blocked",
  "wrong-host",
  "port-changed",
  "listener-off",
);

const commandArb: fc.Arbitrary<Command> = fc.oneof(
  fc.record({ kind: fc.constant("condition" as const), condition: conditionArb }),
  fc.record({ kind: fc.constant("revoke" as const), key: fc.constantFrom("kept" as const, "extra" as const) }),
  fc.constant({ kind: "remove-attachments" as const }),
  fc.constant({ kind: "pair" as const }),
  fc.constant({ kind: "retry" as const }),
  fc.constant({ kind: "recheck" as const }),
  fc.record({ kind: fc.constant("unlink" as const), failSave: fc.boolean() }),
  fc.constant({ kind: "restart" as const }),
  fc.record({ kind: fc.constant("wait" as const), seconds: fc.constantFrom(2, 6, 30) }),
  fc.record({ kind: fc.constant("step" as const), count: fc.integer({ min: 1, max: 4 }) }),
);

// Named shrunk counterexamples for each blocking finding caught during design/review/DST.
it("hides a revoked key and withdrawn permission from status immediately while storage write is in flight", () =>
  replay(inOrder(), "tailscale-serve", "ok", [
    { kind: "revoke", key: "extra" },
    { kind: "remove-attachments" },
    { kind: "step", count: 1 },
  ]));

it("cold start offline Serve keeps phones revocable without attaching route and stays revoked after restart", () =>
  replay(inOrder(), "tailscale-serve", "tailscale-off", [
    { kind: "revoke", key: "extra" },
    { kind: "remove-attachments" },
    { kind: "restart" },
    { kind: "condition", condition: "ok" },
    { kind: "retry" },
  ]));

it("refuses QR when Funnel turns on while Serve is online", () =>
  replay(inOrder(), "tailscale-serve", "ok", [
    { kind: "condition", condition: "funnel-on" },
    { kind: "pair" },
  ]));

it("preserves Direct MagicDNS pairing under cli-blocked and keeps saved phones visible after failed unlink", () =>
  replay(inOrder(), "tailscale-direct", "ok", [
    { kind: "condition", condition: "cli-blocked" },
    { kind: "recheck" },
    { kind: "unlink", failSave: true },
    { kind: "revoke", key: "extra" },
  ]));

it("enforces offline revocation, QR gating, relay isolation, and recovery across Tailscale Serve and Direct interleavings", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.scheduler(),
      fc.constantFrom<RouteKind>("tailscale-serve", "tailscale-direct"),
      conditionArb,
      fc.array(commandArb, { minLength: 1, maxLength: 10, size: "max" }),
      (scheduler, route, initialCondition, commands) => replay(scheduler, route, initialCondition, commands),
    ),
    { numRuns: dstRunCount(5) },
  );
}, process.env.MBT_RUNS ? 600_000 : undefined);
