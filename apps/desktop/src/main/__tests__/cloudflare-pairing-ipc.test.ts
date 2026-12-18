import { expect, it, vi } from "vitest";
import { FEDERATION_CLOUDFLARE_SETUP_CHANNEL } from "../../shared/ipc";
import { CloudflareSetupService } from "../federation/cloudflare-setup-service";
import { registerCloudflareSetupIpc } from "../shell/ipc/federation-cloudflare";

const ipc = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  run: vi.fn(),
  mint: vi.fn(),
  health: vi.fn(),
  enrollment: vi.fn(),
  phoneStatus: vi.fn(() => ({ linked: true, state: "online" })),
}));
vi.mock("electron", () => ({
  ipcMain: {
    handle: (name: string, handler: (...args: unknown[]) => Promise<unknown>) => ipc.handlers.set(name, handler),
    removeHandler: (name: string) => ipc.handlers.delete(name),
  },
}));
vi.mock("../federation/federation-runtime", () => ({
  getDesktopFederationRuntime: () => ({
    health: ipc.health,
    clientEnrollment: ipc.enrollment,
    cloudflareGatewayStatus: async () => ({ state: "connected" }),
  }),
}));
vi.mock("../shell/ipc/federation-pairing", () => ({ startConnectComputerPairing: ipc.mint }));
vi.mock("../settings/desktop-settings-singleton", () => ({
  getDesktopSettingsService: () => ({ readFederationConfig: () => ({}) }),
}));
vi.mock("../federation/cloudflare-setup-storage", () => ({
  requireSecureStorage: () => {},
  loadCloudflareSetup: vi.fn(),
  saveCloudflareSetup: vi.fn(),
  clearCloudflareSetup: vi.fn(),
}));
vi.mock("../federation/cloudflare-access-sign-in", () => ({
  getCloudflareAccessSignIn: () => ({
    signIn: async (endpoint: string, { stage }: { stage: (session: unknown) => void }) =>
      stage({ version: 1, endpoint, accessToken: "synthetic", accessExpiresAt: Date.now() + 3_600_000 }),
  }),
}));
vi.mock("../federation/connect-service", () => ({
  getManagedConnect: () => ({ run: ipc.run, get status() { return ipc.phoneStatus(); } }),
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

function computer(action: string, owner = 1, attempt = "desktop") {
  return ipc.handlers.get(FEDERATION_CLOUDFLARE_SETUP_CHANNEL)!({ sender: { id: owner } }, {
    action, attempt, address: "studio.example.test", code: "ABCD-2345",
  });
}

it("checks the local enrollment without projecting peer health or returning phone invitations", async () => {
  registerCloudflareSetupIpc();
  const saved = { gatewayInstanceId: "existing" };
  ipc.enrollment.mockReturnValueOnce(saved);
  ipc.health.mockResolvedValueOnce({ clientEnrollment: saved }).mockResolvedValue({});
  ipc.phoneStatus.mockClear();
  await expect(computer("authorize-computer")).rejects.toThrow(/already paired/);
  await computer("authorize-computer");
  await computer("cancel-computer");
  expect(ipc.health).not.toHaveBeenCalled();
  expect(ipc.phoneStatus).not.toHaveBeenCalled();
});

it("expires staged sign-in on wake before the cleanup timer runs", async () => {
  registerCloudflareSetupIpc();
  ipc.health.mockReset().mockResolvedValue({});
  vi.useFakeTimers();
  const send = vi.fn(async () => new Response(null, { status: 410 }));
  vi.stubGlobal("fetch", send);
  try {
    await computer("authorize-computer");
    vi.setSystemTime(Date.now() + 300_000);
    await expect(computer("join-computer")).rejects.toThrow(/expired/);
    expect(send).not.toHaveBeenCalled();
    await computer("authorize-computer", 2);
  } finally {
    await computer("cancel-computer");
    await computer("cancel-computer", 2);
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
