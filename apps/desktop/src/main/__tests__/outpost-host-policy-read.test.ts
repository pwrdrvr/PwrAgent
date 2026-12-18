import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { FederationRouter } from "@pwragent/federation/federation-router";
import { OUTPOST_HOST_POLICY_CAPABILITY, type FederationCapability,
  type FederationProtocolEnvelope } from "@pwragent/shared/contracts/federation";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import { OUTPOST_HOST_POLICY_METHOD_CAPABILITIES, registerOutpostHostPolicyHandler } from "../federation/outpost-host-policy";
import { createHeadlessOwnerHostServices } from "../headless/owner-host-services";
import { forgetCachedGatewayAssignedMemberRole } from "../member-containment";
import { installOwnerHostServices } from "../owner-host";
import { createOutpostRuntimePolicy } from "../owner-runtime-policy";
import { resetCachedActiveProfileNameForTests } from "../profile";
import { disposeAppState, initializeAppState } from "../state/app-state";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { desktopFederationState } from "../storage/desktop-federation-storage";

it("reads current owner facts over Federation without a SQLite write and skips older peers", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "pwr160-read-"));
  vi.stubEnv("PWRAGENT_HOME", root);
  vi.stubEnv("PWRAGENT_PROFILE", "policy-test");
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  resetCachedActiveProfileNameForTests();
  try {
    initializeAppState();
    const setup = await measureSqliteWrites(() => {
      desktopFederationState.write("gatewayInstanceId", "pwr_gateway");
      desktopFederationState.write("gatewayAssignedRole", JSON.stringify({ gatewayInstanceId: "pwr_gateway", role: "full" }));
    });
    expect(setup.writes.commits).toBeGreaterThan(0);
    forgetCachedGatewayAssignedMemberRole();
    const runtimePolicy = createOutpostRuntimePolicy({ PWRAGENT_OUTPOST_FEDERATION_ROLE: "full", PWRAGENT_OUTPOST_AGENT_NETWORK_AUTO: "on" });
    installOwnerHostServices(createHeadlessOwnerHostServices({ runtime: { version: "1.0.0", isPackaged: false, resourcesPath: root, appRoot: root },
      profileDirectory: path.join(root, "profiles", "policy-test"), onQuit: () => undefined, runtimePolicy }));

    const owner = new DesktopFederationRuntime();
    const viewer = new DesktopFederationRuntime();
    const ownerRouter = new FederationRouter({ localInstanceId: "pwr_owner", trustedRelayPeerId: "pwr_gateway",
      methodCapabilities: OUTPOST_HOST_POLICY_METHOD_CAPABILITIES });
    const viewerRouter = new FederationRouter({ localInstanceId: "pwr_viewer", trustedRelayPeerId: "pwr_gateway" });
    const send = vi.fn((envelope: FederationProtocolEnvelope) => {
      void ownerRouter.routeEnvelope({ envelope, sourcePeerId: "pwr_viewer" });
    });
    Object.assign(viewer, { localInstanceId: "pwr_viewer", router: viewerRouter });
    const receive = (viewer as unknown as { receiveEnvelope(envelope: FederationProtocolEnvelope, peerId: string): Promise<void> });
    registerOutpostHostPolicyHandler(ownerRouter, () => owner.localOutpostHostPolicy());
    ownerRouter.registerConnection({ peerId: "pwr_viewer", capabilities: [OUTPOST_HOST_POLICY_CAPABILITY],
      sendEnvelope: (envelope) => { void receive.receiveEnvelope(envelope, "pwr_owner"); } });
    viewerRouter.registerConnection({ peerId: "pwr_owner", capabilities: [OUTPOST_HOST_POLICY_CAPABILITY], sendEnvelope: send });
    const measured = await measureSqliteWrites(async () => {
      const online = await viewer.readRemoteOutpostHostPolicy("pwr_owner");
      viewerRouter.registerConnection({ peerId: "pwr_owner", capabilities: [], sendEnvelope: send });
      const legacy = await viewer.readRemoteOutpostHostPolicy("pwr_owner");
      return { online, legacy };
    });
    expect(measured.result.online).toEqual(owner.localOutpostHostPolicy());
    expect(measured.result.online.policy).toMatchObject({ federationRole: "full", effectiveRole: "full",
      agentNetworkByMode: { default: false, auto: true } });
    expect(measured.result.legacy).toEqual({ policy: null });
    expect(send).toHaveBeenCalledTimes(1);
    expect(measured.writes).toMatchObject({ commits: 0, preparedDmlAttempts: 0, walCommits: 0 });

    const gateway = new FederationRouter({ localInstanceId: "pwr_gateway" });
    const relayGrants = [OUTPOST_HOST_POLICY_CAPABILITY, "gateway_relay"] satisfies FederationCapability[];
    viewerRouter.unregisterConnection("pwr_owner");
    Object.assign(viewer, { gatewayInstanceId: "pwr_gateway", remotePeerDirectory: new Map([[
      "pwr_owner", { id: "pwr_owner", status: "connected", capabilities: [OUTPOST_HOST_POLICY_CAPABILITY] },
    ]]) });
    viewerRouter.registerConnection({ peerId: "pwr_gateway", capabilities: relayGrants,
      sendEnvelope: (envelope) => { void gateway.routeEnvelope({ envelope, sourcePeerId: "pwr_viewer" }); } });
    gateway.registerConnection({ peerId: "pwr_owner", capabilities: relayGrants,
      sendEnvelope: (envelope) => { void ownerRouter.routeEnvelope({ envelope, sourcePeerId: "pwr_gateway" }); } });
    ownerRouter.registerConnection({ peerId: "pwr_gateway", capabilities: relayGrants,
      sendEnvelope: (envelope) => { void gateway.routeEnvelope({ envelope, sourcePeerId: "pwr_owner" }); } });
    gateway.registerConnection({ peerId: "pwr_viewer", capabilities: relayGrants,
      sendEnvelope: (envelope) => { void receive.receiveEnvelope(envelope, "pwr_gateway"); } });
    const relayed = await measureSqliteWrites(() => viewer.readRemoteOutpostHostPolicy("pwr_owner"));
    expect(relayed.result).toEqual(measured.result.online);
    expect(relayed.writes).toMatchObject({ commits: 0, preparedDmlAttempts: 0, walCommits: 0 });

    desktopFederationState.write("gatewayAssignedRole", JSON.stringify({ gatewayInstanceId: "pwr_gateway", role: "contained" }));
    forgetCachedGatewayAssignedMemberRole();
    const contained = await measureSqliteWrites(() => owner.localOutpostHostPolicy());
    expect(contained.result.policy).toMatchObject({ federationRole: "full", effectiveRole: "contained" });
    expect(contained.writes).toMatchObject({ commits: 0, preparedDmlAttempts: 0, walCommits: 0 });
  } finally {
    disposeAppState();
    vi.unstubAllEnvs();
    resetCachedActiveProfileNameForTests();
    forgetCachedGatewayAssignedMemberRole();
    rmSync(root, { recursive: true, force: true });
  }
});
