import { expect, it, vi } from "vitest";
import type { MaterializeDirectoryLaunchpadOptions } from "@pwragent/shared/contracts/agent";
import { FederationRpcEndpoint } from "@pwragent/federation/federation-rpc";
import { durableFederationCallerScope } from "@pwragent/shared/contracts/durable-turn-requests";
import { SqliteCommandReceiptStore } from "@pwragent/sqlite-storage/pwf3-command-receipt-store";
import { launchOperation } from "../federation/connect-start-admission";
import { DesktopRemoteBackend } from "../federation/pwf3-desktop-engine";
import { createFederationAgentToolsHandler } from "../federation/federation-agent-tools-service";
import { gatewayId } from "./helpers/connect-topology";
import { talk, voiceGateway } from "./helpers/phone-voice";

vi.mock("../settings/desktop-settings-singleton", () => ({
  getDesktopSettingsService: () => ({ readFederationConfig: () => ({ instanceLabel: "Laptop" }) }),
}));
vi.mock("../app-server/backend-registry", () => ({ getDesktopBackendRegistry: () => ({}) }));
vi.mock("../storage/desktop-overlay-store", () => ({ getDesktopOverlayStore: () => ({}) }));
vi.mock("../app-server/navigation-query-source", () => ({ loadLocalNavigationQueryIndex: async () => ({ threads: [], directories: [] }) }));

// #5990. The desktop can still launch after a phone loses permission.
for (const local of [true, false]) {
  it.each(["lock", "exclude", "disconnect", "changed", "revoke", "lost", "accepted", "full", "full-locked", "full-omitted"])("checks the phone after project preparation (" + (local ? "local" : "peer") + ", %s)", async change => {
    const gateway = await voiceGateway(7, 22, undefined, true);
    const pairing = "00000000-0000-4000-8000-000000000400";
    const full = change.startsWith("full");
    const mode = full && change !== "full-omitted" ? "full-access" : "default";
    const line = await talk(await gateway.dial(15n, undefined, undefined, pairing), undefined, true, 0, true, full);
    if (full) await line.say({ visible: true });
    expect(line.phone.session.localId).toBe(pairing);
    expect(line.phone.session.localId).not.toBe(gatewayId);
    const instanceId = local ? gatewayId : gateway.remote;
    const directory = { key: "dir:/repo", kind: "directory", label: "Repo", path: "/repo", threadKeys: [] };
    const waiting = Promise.withResolvers<void>(), ready = Promise.withResolvers<void>();
    const launches: string[] = [];
    const backend = {
      getNavigationQueryPage: async () => ({ protocol: 2, complete: true, directories: [directory] }),
      getNavigationLaunchpadConfig: async () => {
        if (local) {
          waiting.resolve();
          await ready.promise;
        }
        return { protocol: 2, directoryKey: directory.key, defaults: { backend: "codex", executionMode: "full-access", workMode: "local" } };
      },
      materializeDirectoryLaunchpad: async (request: { launchpad: { executionMode: string } }, options: MaterializeDirectoryLaunchpadOptions) => {
        if (!local) {
          waiting.resolve();
          await ready.promise;
        }
        if (!options.admitPhoneStart) throw new Error("Missing admission at destination");
        expect(request.launchpad.executionMode).toBe(mode);
        await options.admitPhoneStart();
        launches.push(instanceId);
        if (change === "lost") {
          gateway.gateway.grants.set(gateway.remote, 3);
          throw new Error("provider reply lost");
        }
        return { backend: "codex", threadId: "new", executionMode: mode, workMode: "local" };
      },
    };
    Object.assign(gateway.owners[0]!.backend, backend);
    const app = gateway.gateway.app;
    if (!("client" in app)) throw new Error("Expected a desktop gateway");
    const legacy = vi.fn();
    const remote = new DesktopRemoteBackend(() => app.client(gateway.remote), () => [], new FederationRpcEndpoint({
      localInstanceId: gatewayId, remoteInstanceId: gateway.remote, sendEnvelope: legacy,
    }), async response => response);
    const runtime = {
      health: async () => ({ instanceId: gatewayId, peers: [{ id: gateway.remote, status: "connected", label: "Owner", capabilities: ["thread_navigation"] }] }),
      localBackend: () => backend, remoteBackend: () => remote,
      remoteNavigationLaunchpadConfig: backend.getNavigationLaunchpadConfig, remoteNavigationQueryPage: backend.getNavigationQueryPage,
      mountCreatedThreadOnTurnViewers: async () => [],
    };
    const handler = createFederationAgentToolsHandler({ runtime: () => runtime as never, collectHostInfo: async () => ({}) as never });
    const context = { backend: "codex" as const, threadId: "worker", turnId: "turn", callId: "call" };
    const action = gateway.voice.tool("create_instance_thread", { instanceId, projectKey: directory.key, input: "go", ...(mode === "full-access" && { executionMode: mode }) }, async (args, phoneStart) => {
      const response = await handler({
        context, operation: "create_instance_thread",
        args: args as never,
      }, { phoneStart });
      return { success: response.ok, contentItems: [{ type: "inputText", text: JSON.stringify(response.ok ? response.data : response.error) }] };
    });
    await Promise.race([waiting.promise, action.then(result => { throw new Error(JSON.stringify(result)); })]);
    if (change === "lock" || change === "full-locked") await line.say({ visible: false });
    if (change === "exclude") await gateway.voice.tool("set_computer_use", { instanceId, use: "exclude" });
    if (change === "disconnect") line.phone.close();
    if (change === "changed") {
      if (local) gateway.gateway.id = "00000000-0000-4000-8000-000000000777";
      else gateway.peer.close();
    }
    if (change === "revoke") {
      if (local) line.phone.pin.scopes = 3n;
      else gateway.owners[0]!.grants.set(gatewayId, 3);
    }
    ready.resolve();
    const result = await action;
    const permitted = change === "accepted" || change === "full" || change === "full-omitted";
    if (change === "lost") {
      expect(result.value.code).toBe("outcome_unknown");
      const retry = vi.fn();
      await gateway.voice.tool("create_instance_thread", { instanceId: gatewayId, projectKey: directory.key, input: "go" }, retry);
      expect(retry).not.toHaveBeenCalled();
    }
    expect(launches).toEqual(permitted || change === "lost" ? [instanceId] : []);
    expect(result.ok).toBe(permitted);
    expect(legacy).not.toHaveBeenCalled();
    if (!local) {
      const store = new SqliteCommandReceiptStore(gateway.owners[0]!.db!);
      const key = JSON.stringify([instanceId, durableFederationCallerScope(gatewayId, undefined), launchOperation(context)]);
      const receipt = () => store.read(key)?.receipt;
      // The caller may lose its link before the owner records the result.
      await vi.waitFor(() => expect(receipt()?.state).not.toBe("dispatching"));
      if (change === "lost") expect(receipt()?.state).toBe("uncertain");
      else expect(receipt()?.outcome).toBe(permitted ? "completed" : "failed");
    }
  });
}
