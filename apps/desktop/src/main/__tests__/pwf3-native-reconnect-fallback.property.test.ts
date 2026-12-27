import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { FEDERATION_CAPABILITIES } from "@pwragent/shared/contracts/federation";
import { WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import { FederationPeerUnavailableError } from "../federation/federation-peer-unavailable-error";
import { FederationRouter } from "../federation/federation-router";

vi.mock("../settings/desktop-settings-singleton", () => ({
  getDesktopSettingsService: () => ({ readFederationConfig: () => ({}) }),
}));
vi.mock("../app-server/backend-registry", () => ({
  getDesktopBackendRegistry: () => ({ getLocalFilePrivateStorageRoots: () => [] }),
}));

type Topology = "relayed-awaiting-directory" | "relayed-offline" | "direct-closing";

function createRuntime(params: {
  wireVersion: 1 | 3;
  topology: Topology;
}) {
  const gatewayId = "pwr_00000000-0000-4000-8000-000000000001";
  const relayedId = "pwr_00000000-0000-4000-8000-000000000002";
  const targetId = params.topology === "direct-closing" ? gatewayId : relayedId;
  const router = new FederationRouter({
    localInstanceId: "pwr_00000000-0000-4000-8000-000000000099",
    methodCapabilities: {},
  });
  const sendEnvelope = vi.fn((_envelope, hooks?: { onSendError?: (error: Error) => void }) => {
    const error = params.wireVersion === 3
      ? Object.assign(new Error("Native operation required"), { code: WireErrorCode.ERR_UPGRADE_REQUIRED })
      : new Error("legacy-envelope-sent");
    if (hooks?.onSendError) hooks.onSendError(error);
    else throw error;
  });
  router.registerConnection({
    peerId: gatewayId,
    wireVersion: params.wireVersion,
    capabilities: [...FEDERATION_CAPABILITIES],
    peerDirectoryPaging: true,
    sendEnvelope,
    sendEnvelopeWithBackpressure: async () => {
      throw params.wireVersion === 3
        ? Object.assign(new Error("Native operation required"), { code: WireErrorCode.ERR_UPGRADE_REQUIRED })
        : new Error("legacy-envelope-sent");
    },
  });
  const runtime = Object.assign(new DesktopFederationRuntime(), {
    localInstanceId: "pwr_00000000-0000-4000-8000-000000000099",
    gatewayInstanceId: gatewayId,
    router,
    // Native application has no live reader for targetId (either relayed peer
    // has not been advertised by the gateway directory yet, relayed peer is
    // offline, or the direct PWF3 session aborted before router teardown).
    application: {
      client: () => undefined,
      navigation: () => undefined,
      reader: () => undefined,
    },
    store: () => ({
      getPeer: () => undefined,
      listPeers: () => [],
    }),
  }) as unknown as DesktopFederationRuntime;
  if (params.topology === "relayed-offline") {
    (runtime as unknown as { remotePeerDirectory: Map<string, unknown> }).remotePeerDirectory.set(relayedId, {
      id: relayedId,
      label: "Offline Relayed Peer",
      role: "client",
      status: "disconnected",
      capabilities: [...FEDERATION_CAPABILITIES],
    });
  }
  return { runtime, targetId, sendEnvelope };
}

it("never falls back to legacy envelopes on a PWF3 route when a target is unavailable or awaiting post-reconnect directory", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom<Topology>("relayed-awaiting-directory", "relayed-offline", "direct-closing"),
      fc.constantFrom<"listBackends" | "readThreadFamilyPricing">("listBackends", "readThreadFamilyPricing"),
      async (topology, operation) => {
        const { runtime, targetId, sendEnvelope } = createRuntime({ wireVersion: 3, topology });
        const backend = runtime.remoteBackend({ scope: "remote", instanceId: targetId });
        const call = operation === "listBackends"
          ? () => backend.listBackends({ includeUnavailable: true })
          : () => backend.readThreadFamilyPricing({ backend: "codex", threadId: "t-1" });
        await expect(call()).rejects.toBeInstanceOf(FederationPeerUnavailableError);
        expect(sendEnvelope).not.toHaveBeenCalled();
      },
    ),
    { numRuns: 18 },
  );
});

it("still routes through legacy envelopes when the connected gateway is non-PWF3", async () => {
  const { runtime, targetId, sendEnvelope } = createRuntime({
    wireVersion: 1,
    topology: "relayed-awaiting-directory",
  });
  const backend = runtime.remoteBackend({ scope: "remote", instanceId: targetId });
  await expect(backend.listBackends({ includeUnavailable: true })).rejects.toThrow("legacy-envelope-sent");
  expect(sendEnvelope).toHaveBeenCalledTimes(1);
});

it("still fails closed with Native operation required if a live PWF3 route receives a raw legacy envelope", async () => {
  const { runtime, targetId, sendEnvelope } = createRuntime({
    wireVersion: 3,
    topology: "direct-closing",
  });
  (runtime as unknown as { application: { navigation: () => object } }).application.navigation = () => ({});
  const backend = runtime.remoteBackend({ scope: "remote", instanceId: targetId });
  await expect(backend.listBackends({ includeUnavailable: true })).rejects.toThrow("Native operation required");
  expect(sendEnvelope).toHaveBeenCalledTimes(1);
});
