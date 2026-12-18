import { expect, it, vi } from "vitest";
import { FEDERATION_CLOUDFLARE_SETUP_CHANNEL } from "../../shared/ipc";
import { CloudflareSetupService } from "../federation/cloudflare-setup-service";
import { registerCloudflareSetupIpc } from "../shell/ipc/federation-cloudflare";

const ipc = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  run: vi.fn(),
  mint: vi.fn(),
}));
vi.mock("electron", () => ({
  ipcMain: {
    handle: (name: string, handler: (...args: unknown[]) => Promise<unknown>) => ipc.handlers.set(name, handler),
    removeHandler: (name: string) => ipc.handlers.delete(name),
  },
}));
vi.mock("../federation/federation-runtime", () => ({
  getDesktopFederationRuntime: () => ({ cloudflareGatewayStatus: async () => ({ state: "connected" }) }),
}));
vi.mock("../shell/ipc/federation-pairing", () => ({ startConnectComputerPairing: ipc.mint }));
vi.mock("../settings/desktop-settings-singleton", () => ({}));
vi.mock("../federation/connect-service", () => ({
  getManagedConnect: () => ({ run: ipc.run, status: { linked: true, state: "online" } }),
}));

it("dismisses the phone invite during validation without releasing the latch for approvals", async () => {
  const check = Promise.withResolvers<void>();
  const validate = vi.spyOn(CloudflareSetupService.prototype, "validate").mockReturnValue(check.promise);
  registerCloudflareSetupIpc();
  const invoke = (action: string) => ipc.handlers.get(FEDERATION_CLOUDFLARE_SETUP_CHANNEL)!({}, { action });
  const running = invoke("validate");
  try {
    expect(validate).toHaveBeenCalledOnce();
    await expect(invoke("connect-dismiss")).resolves.toMatchObject({ connect: { linked: true } });
    expect(ipc.run).toHaveBeenCalledWith({ action: "connect-dismiss" });
    await expect(invoke("connect-approve")).rejects.toThrow(/already running/);
  } finally {
    check.reject(new Error("Synthetic check stopped"));
    await expect(running).rejects.toThrow("Synthetic check stopped");
    validate.mockRestore();
  }
});

it("rejects a foreign sender, stale hostname, unpublished or credential gateway before minting a computer code", async () => {
  registerCloudflareSetupIpc();
  const invoke = (sender?: { id: number }) => ipc.handlers.get(FEDERATION_CLOUDFLARE_SETUP_CHANNEL)!({ sender },
    { action: "start-computer", hostname: "studio.example.test" });
  const ready = {
    connected: false, connectorRunning: true, connectorInstalled: true, clients: [],
    phase: "Published", gate: "oauth" as const, hostname: "studio.example.test",
  };
  const status = vi.spyOn(CloudflareSetupService.prototype, "status");
  try {
    await expect(invoke()).rejects.toThrow(/local window/);
    for (const change of [{ hostname: "other.example.test" }, { phase: "Creating" },
      { gate: "mtls" as const }, { gate: "service-token" as const }, { dnsCheckAfter: Date.now() + 1000 }, { dnsValidationDue: 1 }]) {
      status.mockResolvedValueOnce({ ...ready, ...change });
      await expect(invoke({ id: 1 })).rejects.toThrow(/finish setup/);
    }
    expect(ipc.mint).not.toHaveBeenCalled();
  } finally { status.mockRestore(); }
});
