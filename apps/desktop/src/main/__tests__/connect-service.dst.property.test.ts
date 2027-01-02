import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import { ConnectBridge } from "@pwragent/federation/pwf3-transport/connect-bridge";
import { generateFederationIdentityKeyPair } from "@pwragent/federation/federation-identity";
import type { ConnectRegistration } from "../federation/cloudflare-setup-storage";
import { disposeManagedConnect, getManagedConnect } from "../federation/connect-service";
import { dstRunCount } from "./helpers/dst-kit";

/** What the edge and this computer answer when a check starts. */
const conditions = ["ok", "listener", "edge", "network", "discovery", "refused", "expired", "open"] as const;
type Condition = (typeof conditions)[number];
type Command =
  | { kind: "becomes"; condition: Condition }
  /** Any saved setup change: a renewed token, an audited value, a repaired policy. */
  | { kind: "saved"; condition: Condition }
  | { kind: "lease"; held: boolean }
  | { kind: "wait"; seconds: number }
  | { kind: "retry" }
  /** The operator removes the second phone. */
  | { kind: "remove" }
  /** The operator stops and unlinks. */
  | { kind: "unlink" }
  /** Settings finished an audit or a full check. */
  | { kind: "recheck" }
  /** Lets some of the checks in flight finish before the next command. */
  | { kind: "run"; steps: number };

const hour = 3_600_000;
const [kept, extra] = ["A".repeat(43), "B".repeat(43)] as [string, string];
const world = vi.hoisted(() => ({
  condition: "ok" as string, evidence: "ok" as string, version: 1, leaseHeld: true, checks: 0,
  schedule: (async () => {}) as (label: string) => Promise<unknown>,
  ingress: undefined as { keys(): readonly string[]; removed?(): readonly string[] } | undefined, ingressSet: (_next?: object) => {},
  saved: undefined as unknown, gateway: undefined as unknown, bridge: undefined as unknown,
}));
vi.mock("../federation/owner-access", () => ({ getConnectOwner: () => ({
  connectBridge: world.bridge,
  connectGateway: () => (world.condition === "listener" ? undefined : world.gateway),
  localFederationDisplayName: () => "Studio",
  phoneOmissions: () => [],
  onPeerLabelsChanged: () => () => {},
  onRemoteBackendEvent: () => () => {},
  setPhoneIngress: (next?: { keys(): readonly string[]; removed?(): readonly string[] }) => { world.ingressSet(next); world.ingress = next; },
}) }));
vi.mock("../app-server/backend-registry", () => ({ getDesktopBackendRegistry: () => ({ onEvent: () => () => {} }) }));
vi.mock("../app-server/navigation-query-source", () => ({ loadLocalNavigationQueryIndex: async () => ({ threads: [] }) }));
vi.mock("../runtime-lease-manager", () => ({ getRuntimeLeaseManager: () => ({
  acquire: () => ({ acquired: world.leaseHeld }), release: () => {}, snapshot: () => ({ leaseHeld: world.leaseHeld }),
}) }));
vi.mock("../federation/cloudflare-setup-storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../federation/cloudflare-setup-storage")>();
  return {
    ...actual,
    requireSecureStorage: () => {},
    getCloudflareSetupStorageVersion: () => world.version,
    hasConnectRegistration: async () => Boolean(world.saved),
    loadConnectRegistration: async () => { await world.schedule("registration"); return world.saved; },
    saveConnectRegistration: async (value: unknown) => { world.saved = value; },
    loadCloudflareSetup: async () => {
      const expired = world.condition === "expired";
      await world.schedule("setup");
      return { hostname: "gateway.example.com", gate: "oauth", listenPort: 1, dnsId: "dns", applicationId: "app", applicationAud: "aud",
        teamDomain: "team.cloudflareaccess.com", verifier: { clientId: "fixture", clientSecret: "private",
          expiresAt: new Date(Date.now() + (expired ? -hour : 2000 * hour)).toISOString() } };
    },
  };
});
vi.mock("../federation/cloudflare-security-validation", () => ({ validateCloudflareBoundary: async () => {
  world.checks++;
  const { condition } = world;
  await world.schedule("boundary");
  world.evidence = condition;
  if (condition === "network") throw new Error("Endpoint probe failed (ENOTFOUND)");
  return ["https-auth", "https-anon", "wss-auth", "wss-anon"].map(id => ({ id, label: id,
    passed: condition === "open" ? id.endsWith("auth") : !["edge", "refused", "expired"].includes(condition),
    ...(condition === "edge" && { transient: true }) }));
} }));
vi.mock("../federation/cloudflare-access-sign-in", () => ({ getCloudflareAccessSignIn: () => ({ probe: async () => {
  const { condition } = world;
  await world.schedule("probe");
  if (condition === "discovery") throw new Error("unavailable");
} }) }));

afterEach(async () => {
  world.schedule = async () => {};
  await disposeManagedConnect();
  vi.useRealTimers();
});

/** Answers one seam at a time, in the order asked. */
function inOrder(): Pick<fc.Scheduler, "count" | "waitOne" | "schedule"> {
  const waiting: (() => void)[] = [];
  return {
    count: () => waiting.length,
    waitOne: async () => waiting.shift()?.(),
    schedule: <T>(value: Promise<T>) => new Promise<T>(resolve => waiting.push(() => resolve(value))),
  };
}

async function replay(scheduler: Pick<fc.Scheduler, "count" | "waitOne" | "schedule">, commands: Command[], within = 302) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  Object.assign(world, { condition: "ok", evidence: "ok", version: 1, leaseHeld: true, checks: 0, schedule: async () => {}, bridge: new ConnectBridge() });
  const violations: string[] = [];
  /** Operator actions still running, including this test's own start and close. */
  let operator = 1;
  const routes = new Set<object>();
  const gateway = { securityProbes: {}, attachPhone: (_host: string, options: { signal: AbortSignal }) => {
    const route = { version: world.version };
    if (!["ok", "listener", "discovery"].includes(world.evidence)) violations.push("opened a route the edge does not protect");
    routes.add(route);
    options.signal.addEventListener("abort", () => {
      routes.delete(route);
      // Only the operator or a real loss may close a phone's proven route.
      if (!operator && world.leaseHeld && world.condition !== "listener" && route.version === world.version) {
        violations.push("a background check closed a healthy route");
      }
    }, { once: true });
    return () => !options.signal.aborted;
  } };
  world.gateway = gateway;
  world.saved = { host: "00000000-0000-4000-8000-000000000001", hostname: "gateway.example.com",
    gateway: { applicationId: "app", audience: "aud", team: "team.cloudflareaccess.com" },
    privateKeyPem: generateFederationIdentityKeyPair().privateKeyPem,
    devices: [{ key: kept, send: true }, { key: extra, send: true }],
  } satisfies ConnectRegistration;
  const turn = () => new Promise<void>(resolve => setImmediate(resolve));
  const service = getManagedConnect();
  let explained = false;
  let removed = false;
  // PwrDrvr Connect does not pass through Cloudflare, so no condition of it may
  // end that route. Only a saved setup, whose approvals must be checked again, may.
  let servedAt = world.version;
  world.ingressSet = next => {
    if (next) servedAt = world.version;
    else if (!operator && servedAt === world.version) violations.push("a check of Cloudflare ended the PwrDrvr Connect route");
  };
  let unlinked = false, refused = false;
  const look = () => {
    const keys = world.ingress?.keys() ?? [], told = world.ingress?.removed?.() ?? [];
    if (removed && keys.includes(extra)) violations.push("a removed phone was admitted");
    if (told.some(key => keys.includes(key)) || (!removed && told.length)) violations.push("an approved phone was told that it is removed");
    if (unlinked && (keys.length || told.length || routes.size)) violations.push("a phone was admitted after the operator unlinked");
    if (keys.length && (!world.leaseHeld || servedAt !== world.version)) violations.push("phones admitted for a setup nobody checked");
    if (!unlinked && !operator && world.leaseHeld && world.ingress && servedAt === world.version && !keys.includes(kept)) {
      violations.push("an approved phone was refused");
    }
    const { state } = service.status;
    if (state === "failed" || state === "reconnecting") explained = true;
    else if (state === "online") explained = false;
    else if (state === "starting" && explained && !operator) violations.push("a background check hid why the route is closed");
  };
  const step = async (limit = 200) => {
    for (let index = 0; index < limit; index++) {
      await turn();
      look();
      if (!scheduler.count()) return;
      await scheduler.waitOne();
    }
  };
  const wait = async (seconds: number) => {
    for (let elapsed = 0; elapsed < seconds; elapsed += 2) {
      await vi.advanceTimersByTimeAsync(2000);
      await step();
    }
  };
  try {
    await service.run({ action: "restore" });
    expect(service.status.state).toBe("online");
    world.schedule = label => scheduler.schedule(Promise.resolve(), label);
    operator--;
    let clicked = Promise.resolve();
    for (const command of commands) {
      if (command.kind === "becomes") world.condition = command.condition;
      else if (command.kind === "saved") { world.condition = command.condition; world.version++; }
      else if (command.kind === "lease") world.leaseHeld = command.held;
      else if (command.kind === "wait") await wait(command.seconds);
      else if (command.kind === "run") await step(command.steps);
      else if (command.kind === "recheck") service.recheck();
      else if (command.kind === "remove") {
        removed = true;
        operator++;
        // Refused without its lease. The phone stays out all the same.
        clicked = Promise.all([clicked, service.run({ action: "connect-revoke", key: extra }).catch(() => {})]).then(() => { operator--; });
      } else if (command.kind === "unlink") {
        if (unlinked || !world.leaseHeld) continue;
        unlinked = true;
        operator++;
        clicked = Promise.all([clicked, service.run({ action: "connect-unlink" })]).then(() => {
          operator--;
          // Another instance took the lease first, and Settings says that nothing was unlinked.
          if (world.saved) {
            unlinked = false;
            refused = true;
          }
        });
      } else {
        operator++;
        explained = false;
        clicked = Promise.all([clicked, service.run({ action: "connect-retry" })]).then(() => { operator--; });
      }
      look();
    }
    await step();
    await clicked;
    // Whatever happened, once this computer and Cloudflare are healthy the
    // phone gets its route back. Nobody at this computer has to click.
    world.condition = "ok";
    world.leaseHeld = true;
    await wait(within);
    if (refused) {
      expect(violations).toEqual([]);
      return;
    }
    if (unlinked) {
      expect({ violations, routes: routes.size, ingress: world.ingress }).toEqual({ violations: [], routes: 0, ingress: undefined });
      return;
    }
    expect({ state: service.status.state, routes: routes.size, violations }).toEqual({ state: "online", routes: 1, violations: [] });
    expect(world.ingress?.keys()).toEqual(removed ? [kept] : [kept, extra]);
  } finally {
    operator++;
    world.schedule = async () => {};
    const closing = disposeManagedConnect();
    await step();
    await closing;
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  }
}

const condition = fc.constantFrom(...conditions);
const scenario: fc.Arbitrary<Command[]> = fc.array(fc.oneof(
  fc.record({ kind: fc.constant("becomes" as const), condition }),
  fc.record({ kind: fc.constant("saved" as const), condition }),
  fc.record({ kind: fc.constant("lease" as const), held: fc.boolean() }),
  fc.record({ kind: fc.constant("wait" as const), seconds: fc.constantFrom(2, 4, 30, 90) }),
  fc.constant({ kind: "retry" as const }),
  fc.constant({ kind: "recheck" as const }),
  fc.constant({ kind: "remove" as const }),
  fc.constant({ kind: "unlink" as const }),
  fc.record({ kind: fc.constant("run" as const), steps: fc.integer({ min: 1, max: 4 }) }),
), { minLength: 1, maxLength: 10, size: "max" });

/** Shrunk from failures of the code before each fix, with how soon the route must be back. */
const found: [string, Command[], within?: number][] = [
  // The edge refused the lapsed token. Refreshing it in Cloudflare changed
  // nothing here, so the phone stayed locked out until someone clicked Retry.
  ["an expired token refreshed in Cloudflare", [{ kind: "becomes", condition: "expired" }, { kind: "retry" }, { kind: "wait", seconds: 4 }]],
  ["an Access policy repaired in Cloudflare", [{ kind: "becomes", condition: "refused" }, { kind: "retry" }, { kind: "wait", seconds: 4 }]],
  ["a Federation lease another instance took and gave back", [{ kind: "lease", held: false }, { kind: "wait", seconds: 4 }]],
  // The cancelled check cleared the timer that the lost lease had left.
  ["a lease lost while a check runs", [
    { kind: "becomes", condition: "edge" }, { kind: "retry" }, { kind: "run", steps: 2 }, { kind: "lease", held: false }, { kind: "wait", seconds: 4 }]],
  // Each background check replaced the reason, and Retry, with "starting".
  ["an outage whose reason must stay on screen", [{ kind: "becomes", condition: "edge" }, { kind: "retry" }, { kind: "wait", seconds: 90 }]],
  // The check read the old token, then blamed the setup saved while it ran.
  ["a renewal saved while a check runs", [
    { kind: "becomes", condition: "expired" }, { kind: "retry" }, { kind: "run", steps: 3 }, { kind: "saved", condition: "ok" }], 4],
  // The click kept the one-minute pace of the outage before it.
  ["a click late in an outage", [
    { kind: "becomes", condition: "edge" }, { kind: "retry" }, ...Array<Command>(4).fill({ kind: "wait", seconds: 90 }), { kind: "retry" }], 4],
  // The second check ran before the queued unlink, and let the phones back in from the saved copy.
  ["an unlink during an outage with a second check queued", [
    { kind: "becomes", condition: "edge" }, { kind: "retry" }, { kind: "recheck" }, { kind: "run", steps: 2 }, { kind: "recheck" }, { kind: "unlink" }, { kind: "run", steps: 4 }]],
  // Queued behind the click that opened the route, this check closed it again.
  ["a check queued behind the one that opened it", [{ kind: "retry" }, { kind: "recheck" }, { kind: "wait", seconds: 4 }], 4],
];
it.each(found)("returns the route after %s", (_, commands, within) => replay(inOrder(), commands, within));

it("returns a paired phone's route under any order of outages, repairs and checks", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), scenario, (scheduler, commands) => replay(scheduler, commands)), { numRuns: dstRunCount(5) });
}, process.env.MBT_RUNS ? 600_000 : undefined);
