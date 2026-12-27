import fc from "fast-check";
import { describe, expect, it, onTestFinished } from "vitest";
import type { CommandReceiptStore } from "@pwragent/owner-core/pwf3-command-receipts";
import type { FederationCapability } from "@pwragent/shared/contracts/federation";
import { Pwf3GrantScope, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { PeerRole, type DomainRead } from "@pwragent/shared/contracts/pwf3-registry";
import { createDesktopDomainAdapter } from "../federation/pwf3-desktop-domain-adapter";
import { authorizeAdminRequest } from "../federation/pwf3-desktop-engine";
import {
  isPwf3ObservationDeniedError,
  Pwf3ViewerObservationGate,
  VIEWER_OBSERVATION_DENIAL_TTL_MS,
  type RemoteObservationRoute,
} from "../federation/pwf3-viewer-observation-gate";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const ALL_CAPS: readonly FederationCapability[] = [
  "remote_window",
  "peer_roles_v1",
  "pwrsnap_connection",
  "thread_navigation",
  "thread_detail",
];

const unusedReceiptStore: CommandReceiptStore = {
  transaction: (run) => run(),
  read: () => undefined,
  readLegacy: () => undefined,
  writeLegacy: () => {},
  snapshot: () => ({ epoch: 0n, seq: 0n }),
  advance: () => ({ epoch: 0n, seq: 0n }),
  write: () => {},
  pruneExpired: () => undefined,
};

describe("PWF3 viewer observation gate (MBT, DST, and scaling)", () => {
  it("never falls back to legacy on a native PWF3 route and matches the exact scope/capability oracle", () => {
    fc.assert(fc.property(
      fc.boolean(),
      fc.boolean(),
      fc.integer({ min: 0, max: 12 }),
      fc.bigInt({ min: 0n, max: 8191n }),
      fc.subarray([...ALL_CAPS]),
      (isNativeRoute, nativePresent, threadsVersion, scopes, caps) => {
        const gate = new Pwf3ViewerObservationGate(() => 1_000);
        const session = new AbortController();
        const route: RemoteObservationRoute = {
          capabilities: caps,
          isNativeRoute,
          ...(nativePresent && {
            native: {
              threadsVersion,
              sessionSignal: session.signal,
              hasScope: (mask) => (scopes & mask) === mask,
            },
          }),
        };

        const hasScope = (mask: bigint) => (scopes & mask) === mask;
        const canUseV5AdminObservation = threadsVersion >= 5
          && caps.includes("peer_roles_v1")
          && hasScope(Pwf3GrantScope.SCOPE_PEER_ADMIN);
        const expectedApps = nativePresent
          ? (threadsVersion >= 11
              ? caps.includes("remote_window") && hasScope(Pwf3GrantScope.SCOPE_NAV_READ | Pwf3GrantScope.SCOPE_TRANSCRIPT_READ)
              : canUseV5AdminObservation)
          : !isNativeRoute && caps.includes("remote_window");
        const expectedPwrSnap = caps.includes("pwrsnap_connection") && (
          nativePresent
            ? (threadsVersion >= 6
                ? hasScope(Pwf3GrantScope.SCOPE_NAV_READ | Pwf3GrantScope.SCOPE_TRANSCRIPT_READ)
                : canUseV5AdminObservation)
            : !isNativeRoute
        );
        const expectedLoad = caps.includes("thread_navigation") && (
          nativePresent
            ? (threadsVersion >= 6
                ? hasScope(Pwf3GrantScope.SCOPE_NAV_READ)
                : canUseV5AdminObservation)
            : !isNativeRoute
        );

        expect(gate.canAccessRemoteApplications("peer-1", route)).toBe(expectedApps);
        expect(gate.canObserveRemotePwrSnapStatus("peer-1", route)).toBe(expectedPwrSnap);
        expect(gate.canObserveRemoteLoadStatus("peer-1", route)).toBe(expectedLoad);
      },
    ));
  });

  it("named counterexample: fails closed when native client is momentarily absent on a wireVersion=3 route", () => {
    const gate = new Pwf3ViewerObservationGate(() => 1_000);
    const route: RemoteObservationRoute = {
      capabilities: ["remote_window", "peer_roles_v1", "pwrsnap_connection", "thread_navigation"],
      isNativeRoute: true,
      native: undefined,
    };
    expect(gate.canAccessRemoteApplications("peer-1", route)).toBe(false);
    expect(gate.canObserveRemotePwrSnapStatus("peer-1", route)).toBe(false);
    expect(gate.canObserveRemoteLoadStatus("peer-1", route)).toBe(false);
  });

  it("named counterexample: denies admin.applications on native route when SCOPE_PEER_ADMIN is set without peer_roles_v1", () => {
    const gate = new Pwf3ViewerObservationGate(() => 1_000);
    const route: RemoteObservationRoute = {
      capabilities: ["remote_window", "thread_navigation"],
      isNativeRoute: true,
      native: {
        threadsVersion: 6,
        sessionSignal: new AbortController().signal,
        hasScope: (mask) => (8191n & mask) === mask,
      },
    };
    expect(gate.canAccessRemoteApplications("peer-1", route)).toBe(false);
  });

  it("named counterexample: denies native v5 observation fallback when THREADS_CORE < 5 even with SCOPE_PEER_ADMIN", () => {
    const gate = new Pwf3ViewerObservationGate(() => 1_000);
    for (const threadsVersion of [0, 4]) {
      const route: RemoteObservationRoute = {
        capabilities: ["remote_window", "peer_roles_v1", "pwrsnap_connection", "thread_navigation"],
        isNativeRoute: true,
        native: {
          threadsVersion,
          sessionSignal: new AbortController().signal,
          hasScope: () => true,
        },
      };
      expect(gate.canAccessRemoteApplications("peer-v4", route)).toBe(false);
      expect(gate.canObserveRemotePwrSnapStatus("peer-v4", route)).toBe(false);
      expect(gate.canObserveRemoteLoadStatus("peer-v4", route)).toBe(false);
    }
    expect(isPwf3ObservationDeniedError({ code: E.ERR_SCOPE_DENIED })).toBe(true);
    expect(isPwf3ObservationDeniedError({ code: E.ERR_PROFILE_UNSUPPORTED })).toBe(true);
    expect(isPwf3ObservationDeniedError({ code: E.ERR_INTERNAL })).toBe(false);
  });

  it("enforces owner authorizeAdminRequest invariants across arbitrary grants, capabilities, and delegated namespaces", () => {
    fc.assert(fc.property(
      fc.constantFrom(
        "admin.capture" as const,
        "admin.load" as const,
        "admin.applications" as const,
        "admin.workspace" as const,
      ),
      fc.boolean(),
      fc.boolean(),
      fc.option(fc.constant("phone-caller"), { nil: undefined }),
      fc.bigInt({ min: 0n, max: 8191n }),
      fc.subarray([...ALL_CAPS]),
      fc.boolean(),
      (tag, observation, viewer, callerNamespace, grants, caps, allowPeerAdmin) => {
        const request: DomainRead = tag === "admin.workspace"
          ? { tag, selector: { dirId: "/repo", ...(viewer && { viewer: true as const }) } }
          : {
              tag,
              selector: {
                ...(observation && { observation: true as const }),
                ...(viewer && { viewer: true as const }),
              },
            };
        const allowed = authorizeAdminRequest(
          request,
          { authenticatedOrigin: "viewer", callerNamespace, grants },
          caps,
          "owner",
          () => allowPeerAdmin,
        );
        const isViewerObs = tag === "admin.workspace"
          ? viewer
          : observation && viewer;
        const expected = isViewerObs
          ? callerNamespace === undefined
            && (tag === "admin.capture"
              ? (grants & 3n) === 3n && caps.includes("pwrsnap_connection")
              : tag === "admin.applications" || tag === "admin.workspace"
                ? (grants & 3n) === 3n && caps.includes("remote_window")
                : (grants & 1n) === 1n && caps.includes("thread_navigation"))
          : allowPeerAdmin && (grants & Pwf3GrantScope.SCOPE_PEER_ADMIN) === Pwf3GrantScope.SCOPE_PEER_ADMIN;
        expect(allowed).toBe(expected);
      },
    ));
  });

  it("DST: rejects mid-flight capability or full-role revocation before returning viewer observation results", async () => {
    type Step =
      | { kind: "readCapture" }
      | { kind: "readLoad" }
      | { kind: "readApps" }
      | { kind: "setFull"; full: boolean }
      | { kind: "setCap"; cap: "pwrsnap_connection" | "thread_navigation"; present: boolean };

    const stepArb: fc.Arbitrary<Step> = fc.oneof(
      fc.constant({ kind: "readCapture" as const }),
      fc.constant({ kind: "readLoad" as const }),
      fc.constant({ kind: "readApps" as const }),
      fc.record({ kind: fc.constant("setFull" as const), full: fc.boolean() }),
      fc.record({
        kind: fc.constant("setCap" as const),
        cap: fc.constantFrom("pwrsnap_connection" as const, "thread_navigation" as const),
        present: fc.boolean(),
      }),
    );

    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(stepArb, { minLength: 4, maxLength: 16, size: "max" }),
        async (scheduler, steps) => {
          let isFull = true;
          const capSet = new Set<FederationCapability>([
            "thread_navigation",
            "thread_detail",
            "pwrsnap_connection",
          ]);
          const currentCaps = (): FederationCapability[] => (isFull ? [...capSet] : []);
          const currentGrants = () =>
            isFull
              ? Pwf3GrantScope.SCOPE_NAV_READ | Pwf3GrantScope.SCOPE_TRANSCRIPT_READ
              : Pwf3GrantScope.SCOPE_NAV_READ;

          const dispatcher = createDesktopDomainAdapter({
            owner: "owner",
            store: unusedReceiptStore,
            capabilities: () => currentCaps(),
            authorize: (ctx, req, caps) => authorizeAdminRequest(req, ctx, caps, "owner", () => false),
            admin: {
              readApplications: async () => ({
                editors: [],
                terminals: [],
                preferredEditorId: { value: "", source: "default" },
                preferredTerminalId: { value: "", source: "default" },
                gh: { enabled: { value: false, source: "default" }, path: { value: "", source: "default" }, discovery: { candidates: [] } },
                git: { path: { value: "", source: "default" }, discovery: { candidates: [] } },
              }),
              getLoadStatus: () => scheduler.schedule(Promise.resolve({
                loadAvg1: 1,
                loadAvg5: 1,
                loadAvg15: 1,
                cpuCount: 8,
                availableMemoryBytes: 4096,
                sampledAt: 100,
              }), "owner.getLoadStatus"),
            },
            reads: {
              adminCapture: async () => {
                const capture = await scheduler.schedule(Promise.resolve({
                  connectionId: "pwrsnap" as const,
                  displayName: "PwrSnap" as const,
                  availability: "running" as const,
                  configured: true,
                }), "owner.readCapture");
                return { id: "pwrsnap", status: "running", revision: new Uint8Array(16), capture };
              },
            },
          });

          const context = {
            authenticatedOrigin: "viewer",
            grants: Pwf3GrantScope.SCOPE_NAV_READ | Pwf3GrantScope.SCOPE_TRANSCRIPT_READ,
            role: PeerRole.client,
            currentAccess: () => ({
              grants: currentGrants(),
              caps: currentCaps(),
            }),
          };

          let settled = 0;
          let expectedSettled = 0;
          const outcomes: Array<{
            kind: "capture" | "load" | "apps";
            ok: boolean;
            code?: number;
            authorizedAtCompletion: boolean;
          }> = [];

          const startRead = (kind: "capture" | "load" | "apps", request: DomainRead) => {
            expectedSettled += 1;
            void dispatcher.read(request, context, new AbortController().signal).then(
              () => {
                outcomes.push({
                  kind,
                  ok: true,
                  authorizedAtCompletion: kind === "capture"
                    ? isFull && capSet.has("pwrsnap_connection")
                    : kind === "load"
                      ? isFull && capSet.has("thread_navigation")
                      : false,
                });
                settled += 1;
              },
              (error: unknown) => {
                const code = typeof error === "object" && error !== null && "code" in error
                  ? Number((error as { code: unknown }).code)
                  : undefined;
                outcomes.push({ kind, ok: false, code, authorizedAtCompletion: false });
                settled += 1;
              },
            );
          };

          for (const step of steps) {
            if (step.kind === "readCapture") {
              startRead("capture", { tag: "admin.capture", selector: { observation: true, viewer: true } });
            } else if (step.kind === "readLoad") {
              startRead("load", { tag: "admin.load", selector: { observation: true, viewer: true } });
            } else if (step.kind === "readApps") {
              startRead("apps", { tag: "admin.applications", selector: { observation: true } });
            } else if (step.kind === "setFull") {
              void scheduler.schedule(Promise.resolve().then(() => { isFull = step.full; }), `setFull(${step.full})`);
            } else {
              void scheduler.schedule(Promise.resolve().then(() => {
                if (step.present) capSet.add(step.cap);
                else capSet.delete(step.cap);
              }), `setCap(${step.cap},${step.present})`);
            }
          }

          await drainSchedulerUntil(scheduler, () => settled === expectedSettled && scheduler.count() === 0);

          for (const outcome of outcomes) {
            if (outcome.kind === "apps") {
              expect(outcome.ok).toBe(false);
              expect(outcome.code).toBe(E.ERR_SCOPE_DENIED);
            } else if (outcome.ok) {
              // Post-handler recheck must never return a result after revocation.
              expect(outcome.authorizedAtCompletion).toBe(true);
            } else {
              expect(outcome.code).toBe(E.ERR_SCOPE_DENIED);
            }
          }
        },
      ),
      { numRuns: dstRunCount(10) },
    );
  });

  it("scaling probe: caps routed ERR_SCOPE_DENIED wire RPCs at O(1) across N=8/16/32 and resets across reconnect or clock rollback", () => {
    const clock = createSimulatedClock(1_700_000_000_000);
    onTestFinished(() => clock.restore());

    for (const n of [8, 16, 32]) {
      const gate = new Pwf3ViewerObservationGate(clock.now);
      const session = new AbortController();
      const routedAdminGateway: RemoteObservationRoute = {
        capabilities: ["remote_window", "peer_roles_v1", "pwrsnap_connection", "thread_navigation"],
        isNativeRoute: true,
        native: {
          threadsVersion: 5,
          sessionSignal: session.signal,
          // Gateway granted SCOPE_PEER_ADMIN, but target owner denies with 514.
          hasScope: () => true,
        },
      };

      let appWireCalls = 0;
      let pwrSnapWireCalls = 0;
      let loadWireCalls = 0;
      for (let i = 0; i < n; i += 1) {
        if (gate.canAccessRemoteApplications("routed-owner", routedAdminGateway)) {
          appWireCalls += 1;
          gate.noteScopeDenied("applications", "routed-owner", session.signal);
        }
        if (gate.canObserveRemotePwrSnapStatus("routed-owner", routedAdminGateway)) {
          pwrSnapWireCalls += 1;
          gate.noteScopeDenied("pwrsnap", "routed-owner", session.signal);
        }
        if (gate.canObserveRemoteLoadStatus("routed-owner", routedAdminGateway)) {
          loadWireCalls += 1;
          gate.noteScopeDenied("load", "routed-owner", session.signal);
        }
      }
      expect(appWireCalls).toBe(1);
      expect(pwrSnapWireCalls).toBe(1);
      expect(loadWireCalls).toBe(1);

      // Lifecycle transitions on a routed peer (same gateway sessionSignal)
      // must clear immediately via clearPeer / clear without waiting for TTL.
      gate.clearPeer("routed-owner");
      expect(gate.canAccessRemoteApplications("routed-owner", routedAdminGateway)).toBe(true);
      expect(gate.canObserveRemotePwrSnapStatus("routed-owner", routedAdminGateway)).toBe(true);
      expect(gate.canObserveRemoteLoadStatus("routed-owner", routedAdminGateway)).toBe(true);
      gate.noteScopeDenied("load", "routed-owner", session.signal);
      expect(gate.canObserveRemoteLoadStatus("routed-owner", routedAdminGateway)).toBe(false);
      gate.clear();
      expect(gate.canObserveRemoteLoadStatus("routed-owner", routedAdminGateway)).toBe(true);
      gate.noteScopeDenied("applications", "routed-owner", session.signal);

      // Clock rollback must never pin a denial entry past reconnect/NTP skew.
      clock.jump(-60_000);
      expect(gate.canAccessRemoteApplications("routed-owner", routedAdminGateway)).toBe(true);
      gate.noteScopeDenied("applications", "routed-owner", session.signal);
      expect(gate.canAccessRemoteApplications("routed-owner", routedAdminGateway)).toBe(false);

      // TTL expiry clears the denial so later admin grants can take effect.
      clock.advance(VIEWER_OBSERVATION_DENIAL_TTL_MS);
      expect(gate.canAccessRemoteApplications("routed-owner", routedAdminGateway)).toBe(true);
      gate.noteScopeDenied("applications", "routed-owner", session.signal);

      // Reconnect (new session signal) clears immediately.
      session.abort();
      const nextSession = new AbortController();
      expect(gate.canAccessRemoteApplications("routed-owner", {
        ...routedAdminGateway,
        native: { ...routedAdminGateway.native!, sessionSignal: nextSession.signal },
      })).toBe(true);
    }
  });
});
