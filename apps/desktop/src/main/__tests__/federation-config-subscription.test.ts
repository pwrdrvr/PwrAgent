import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyFederationConfigPatch, subscribeFederationConfig } from "../federation/federation-config-subscription";
import { DesktopConfigStore } from "../settings/config-store/desktop-config-store";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()?.(); });

function fixture() {
  const directory = mkdtempSync(path.join(os.tmpdir(), "federation-config-subscription-"));
  const configPath = path.join(directory, "config.toml");
  writeFileSync(configPath, '[federation]\nmode = "dual"\nlisten_port = 47830\n');
  const store = new DesktopConfigStore({ configPath });
  const runtime = {
    restart: vi.fn(async () => {}),
    pendingRestart: vi.fn((): Promise<void> | undefined => undefined),
    applyCloudflareGatewaySetting: vi.fn(async () => {}),
  };
  const onError = vi.fn();
  const unsubscribe = subscribeFederationConfig(store, runtime, onError);
  cleanups.push(() => {
    unsubscribe();
    store.dispose();
    rmSync(directory, { recursive: true, force: true });
  });
  return { configPath, store, runtime, onError };
}

describe("federation config subscription", () => {
  it("restarts once per protocol change from a patch or external edit", async () => {
    const { configPath, store, runtime, onError } = fixture();
    await store.write({ federation: { protocolMode: "experimental_v3" } }, ["federation"]);
    expect(runtime.restart).toHaveBeenCalledOnce();
    writeFileSync(configPath, '[federation]\nmode = "dual"\nlisten_port = 47830\nprotocol_mode = "force_legacy"\n');
    store.reloadFromDisk("watch");
    expect(runtime.restart).toHaveBeenCalledTimes(2);
    await store.write({ federation: { protocolMode: "legacy" } }, ["federation"]);
    expect(runtime.restart).toHaveBeenCalledTimes(3);
    expect(onError).not.toHaveBeenCalled();
  });

  it("saves independent phone placement choices without restarting live links", async () => {
    const { store, runtime } = fixture();
    expect(store.read("federation").sharePhoneCapacity).toBeUndefined();
    expect(store.read("federation").sharePhoneConnection).toBeUndefined();
    for (const patch of [{ sharePhoneConnection: true }, { sharePhoneCapacity: true }, { sharePhoneConnection: false }]) {
      await store.write({ federation: patch }, ["federation"]);
      await applyFederationConfigPatch(runtime, patch);
      expect(store.read("federation")).toMatchObject(patch);
    }
    expect(store.read("federation").sharePhoneCapacity).toBe(true);
    expect(runtime.restart).not.toHaveBeenCalled();
  });

  it("keeps Federation sessions open when resource checkout availability changes", async () => {
    const { configPath, store, runtime } = fixture();
    await store.write({ federation: { resourceCheckoutsEnabled: false } }, ["federation"]);
    await applyFederationConfigPatch(runtime, { resourceCheckoutsEnabled: false });
    writeFileSync(configPath, '[federation]\nmode = "dual"\nlisten_port = 47830\nresource_checkouts_enabled = true\n');
    store.reloadFromDisk("watch");
    expect(runtime.restart).not.toHaveBeenCalled();
    expect(runtime.applyCloudflareGatewaySetting).not.toHaveBeenCalled();
  });

  it("applies persisted Cloudflare toggles without restarting unrelated connections", async () => {
    const { store, runtime } = fixture();
    for (const enabled of [false, true]) {
      await store.write({ federation: { cloudflareGatewayEnabled: enabled } }, ["federation"]);
      expect(runtime.restart).not.toHaveBeenCalled();
    }
    expect(runtime.applyCloudflareGatewaySetting).toHaveBeenCalledTimes(2);
  });

  it("handles external toggle edits and restores the enabled default when removed", () => {
    const { configPath, store, runtime } = fixture();
    writeFileSync(configPath, '[federation]\nmode = "dual"\nlisten_port = 47830\ncloudflare_gateway_enabled = false\n');
    store.reloadFromDisk("watch");
    expect(runtime.applyCloudflareGatewaySetting).toHaveBeenCalledOnce();
    writeFileSync(configPath, '[federation]\nmode = "dual"\nlisten_port = 47830\n');
    store.reloadFromDisk("watch");
    expect(runtime.applyCloudflareGatewaySetting).toHaveBeenCalledTimes(2);
    expect(runtime.restart).not.toHaveBeenCalled();
  });

  it("does not restart for explicit true replacing the enabled default or unrelated settings", async () => {
    const { store, runtime } = fixture();
    await store.write({ federation: { cloudflareGatewayEnabled: true } }, ["federation"]);
    await store.write({ general: { developerMode: true } }, ["general"]);
    expect(runtime.restart).not.toHaveBeenCalled();
    expect(runtime.applyCloudflareGatewaySetting).not.toHaveBeenCalled();
  });

  it("still restarts for listener changes, including changes bundled with the toggle", async () => {
    const { store, runtime } = fixture();
    await store.write({ federation: { listenPort: 49000 } }, ["federation"]);
    await store.write({ federation: { mode: "gateway", cloudflareGatewayEnabled: false } }, ["federation"]);
    expect(runtime.restart).toHaveBeenCalledTimes(2);
    expect(runtime.applyCloudflareGatewaySetting).not.toHaveBeenCalled();
  });

  it("restarts Federation for saved and externally revoked port-forwarding permission", async () => {
    const { configPath, store, runtime } = fixture();
    await store.write({ federation: { allowPortForwarding: true } }, ["federation"]);
    expect(runtime.restart).toHaveBeenCalledOnce();
    writeFileSync(configPath, '[federation]\nmode = "dual"\nlisten_port = 47830\nallow_port_forwarding = false\n');
    store.reloadFromDisk("watch");
    expect(runtime.restart).toHaveBeenCalledTimes(2);
    // The Settings IPC's follow-up waits on the store's restart, never a second one.
    await applyFederationConfigPatch(runtime, { allowPortForwarding: false });
    expect(runtime.restart).toHaveBeenCalledTimes(2);
    expect(runtime.applyCloudflareGatewaySetting).not.toHaveBeenCalled();
  });

  it("reports targeted refresh failures", async () => {
    const { store, runtime, onError } = fixture();
    const error = new Error("connector failed");
    runtime.applyCloudflareGatewaySetting.mockRejectedValueOnce(error);
    await store.write({ federation: { cloudflareGatewayEnabled: false } }, ["federation"]);
    expect(onError).toHaveBeenCalledWith(error);
    expect(runtime.restart).not.toHaveBeenCalled();
  });

  it("keeps direct Settings writes on the targeted path and awaits the store's restart for mixed patches", async () => {
    const { runtime } = fixture();
    await applyFederationConfigPatch(runtime, { cloudflareGatewayEnabled: false });
    expect(runtime.applyCloudflareGatewaySetting).toHaveBeenCalledOnce();
    expect(runtime.restart).not.toHaveBeenCalled();
    let finish!: () => void;
    const inFlight = new Promise<void>((resolve) => { finish = resolve; });
    runtime.pendingRestart.mockReturnValueOnce(inFlight);
    let settled = false;
    const applied = applyFederationConfigPatch(runtime, { cloudflareGatewayEnabled: true, listenPort: 49000 })
      .then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    finish();
    await applied;
    expect(runtime.restart).not.toHaveBeenCalled();
  });

  it("returns the store's restart failure to the Settings write", async () => {
    const { runtime } = fixture();
    const error = new Error("listener failed");
    runtime.pendingRestart.mockReturnValueOnce(Promise.reject(error));
    await expect(applyFederationConfigPatch(runtime, { listenPort: 49000 })).rejects.toBe(error);
    expect(runtime.restart).not.toHaveBeenCalled();
  });
});
