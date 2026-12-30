import { afterEach, expect, it, vi } from "vitest";
import type { CloudflareSetupStatus, ConnectVerificationField } from "@pwragent/shared/contracts/federation-cloudflare";
import { FEDERATION_CLOUDFLARE_SETUP_CHANNEL } from "../../shared/ipc";
import { CloudflareSetupService } from "../federation/cloudflare-setup-service";
import { registerCloudflareSetupIpc } from "../shell/ipc/federation-cloudflare";

const ipc = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  run: vi.fn(),
  recheck: vi.fn(),
  authorize: vi.fn(),
}));
vi.mock("electron", () => ({
  ipcMain: {
    handle: (name: string, handler: (...args: unknown[]) => Promise<unknown>) => ipc.handlers.set(name, handler),
    removeHandler: (name: string) => ipc.handlers.delete(name),
  },
}));
vi.mock("../federation/federation-runtime", () => ({
  getDesktopFederationRuntime: () => ({
    clientEnrollment: () => undefined,
    refreshCloudflareTokenExpiry: async () => {},
    cloudflareGateway: { status: async () => ({ state: "connected" }) },
  }),
}));
vi.mock("../settings/desktop-settings-singleton", () => ({
  getDesktopSettingsService: () => ({ readFederationConfig: () => ({ cloudflareGatewayEnabled: true }) }),
}));
vi.mock("../federation/connect-service", () => ({
  getManagedConnect: () => ({ run: ipc.run, recheck: ipc.recheck, status: { linked: true, state: "failed" } }),
}));
vi.mock("../federation/cloudflare-account-oauth", () => ({
  setupClientId: "synthetic-client",
  authorizeCloudflareAccount: ipc.authorize,
}));

const missing: { missing: ConnectVerificationField[] } = { missing: ["audience", "team-domain"] };
const status = (overrides: Partial<CloudflareSetupStatus>): CloudflareSetupStatus => ({
  connected: true, connectorRunning: false, connectorInstalled: false, clients: [], ...overrides,
});
const invoke = (request: Record<string, unknown>) =>
  ipc.handlers.get(FEDERATION_CLOUDFLARE_SETUP_CHANNEL)!({}, request) as Promise<CloudflareSetupStatus>;

afterEach(() => {
  vi.restoreAllMocks();
  ipc.run.mockReset();
  ipc.recheck.mockReset();
  ipc.authorize.mockReset();
});

it("reports each repair step to status polls and lets Cancel stop the sign-in without checking Connect", async () => {
  vi.spyOn(CloudflareSetupService.prototype, "status")
    .mockResolvedValue(status({ connected: false, accessVerification: missing }));
  const audit = vi.spyOn(CloudflareSetupService.prototype, "audit").mockResolvedValue([]);
  const signingIn = Promise.withResolvers<void>();
  ipc.authorize.mockImplementation((_open: unknown, signal: AbortSignal) => new Promise((_resolve, reject) => {
    signingIn.resolve();
    signal.addEventListener("abort", () => reject(new Error("Synthetic sign-in cancelled")));
  }));
  registerCloudflareSetupIpc();
  const repair = invoke({ action: "connect-repair" });
  await signingIn.promise;
  await expect(invoke({ action: "connect-status" })).resolves.toMatchObject({ connectRepair: { step: "sign-in", reached: ["sign-in"] } });
  await invoke({ action: "cancel-authorization" }).catch(() => undefined);
  const result = await repair;
  expect(result.connectRepair).toBeUndefined();
  expect(audit).not.toHaveBeenCalled();
  expect(ipc.run).not.toHaveBeenCalled();
  await expect(invoke({ action: "connect-status" })).resolves.not.toHaveProperty("connectRepair");
});

it("names why it stopped when Cloudflare still withholds the Access values, and never checks Connect", async () => {
  vi.spyOn(CloudflareSetupService.prototype, "status")
    .mockResolvedValue(status({ accessVerification: { ...missing, teamDomainRead: "no-organization" } }));
  const audit = vi.spyOn(CloudflareSetupService.prototype, "audit").mockResolvedValue([]);
  registerCloudflareSetupIpc();
  const result = await invoke({ action: "connect-repair" });
  expect(ipc.authorize).not.toHaveBeenCalled();
  expect(audit).toHaveBeenCalledOnce();
  expect(ipc.run).not.toHaveBeenCalled();
  expect(result).toMatchObject({
    // The read ran even if no poll caught it, so the pane does not call it skipped.
    connectRepair: { stopped: "no-organization", reached: ["read"] },
    accessVerification: { teamDomainRead: "no-organization" },
  });
  expect(result.connectRepair).not.toHaveProperty("step");
});

it("reads the saved values and retries the linked phone gateway once", async () => {
  vi.spyOn(CloudflareSetupService.prototype, "status")
    .mockResolvedValueOnce(status({ accessVerification: missing }))
    .mockResolvedValue(status({}));
  vi.spyOn(CloudflareSetupService.prototype, "audit").mockResolvedValue([]);
  registerCloudflareSetupIpc();
  const result = await invoke({ action: "connect-repair" });
  expect(ipc.run).toHaveBeenCalledExactlyOnceWith({ action: "connect-retry" });
  expect(result).not.toHaveProperty("connectRepair");
});

it("repairs a disconnected saved gateway with browser authorization and checks Connect after the audit", async () => {
  let connected = false;
  let repaired = false;
  vi.spyOn(CloudflareSetupService.prototype, "status").mockImplementation(async () =>
    status({ connected, accessVerification: repaired ? { missing: [] } : missing }));
  ipc.authorize.mockResolvedValue("synthetic-grant");
  const attach = vi.spyOn(CloudflareSetupService.prototype, "connect").mockImplementation(async () => {
    connected = true;
  });
  vi.spyOn(CloudflareSetupService.prototype, "audit").mockImplementation(async () => {
    expect(connected).toBe(true);
    repaired = true;
    return [];
  });
  registerCloudflareSetupIpc();
  const result = await invoke({ action: "connect-repair" });
  expect(ipc.authorize).toHaveBeenCalledOnce();
  expect(attach).toHaveBeenCalledExactlyOnceWith("synthetic-grant", "", "", "oauth", expect.any(AbortSignal));
  expect(repaired).toBe(true);
  expect(ipc.run).toHaveBeenCalledExactlyOnceWith({ action: "connect-retry" });
  expect(result).not.toHaveProperty("connectRepair");
});

it("does not link or restart Connect when repair recovered the metadata but gateway checks still fail", async () => {
  vi.spyOn(CloudflareSetupService.prototype, "status")
    .mockResolvedValueOnce(status({ accessVerification: missing }))
    .mockResolvedValue(status({ accessVerification: { missing: [] } }));
  vi.spyOn(CloudflareSetupService.prototype, "audit").mockResolvedValue([]);
  vi.spyOn(CloudflareSetupService.prototype, "requirePhonePairingAllowed").mockImplementation(() => {
    throw new Error("Gateway checks failed.");
  });
  registerCloudflareSetupIpc();
  await expect(invoke({ action: "connect-repair" })).rejects.toThrow("Gateway checks failed.");
  expect(ipc.run).not.toHaveBeenCalled();
});

const check = (label: string, passed: boolean, id?: "validator-expiry") => ({ label, passed, detail: "", ...(id && { id }) });
it.each([
  // The policy stops the check before any renewal, so the token is not what to repair.
  ["a failed audit", [check("Allowed people", false), check("Validator token expiry", false, "validator-expiry")], "2020-01-01T00:00:00.000Z", "checks"],
  ["a failed audit before the token lapses", [check("Tunnel origin", false), check("Validator token expiry", true, "validator-expiry")], "2020-01-01T00:00:00.000Z", "checks"],
  ["a failed live check after renewal", [check("HTTPS request without sign-in", false)], undefined, "checks"],
  ["a refused renewal", [check("Allowed people", true), check("Validator token expiry", false, "validator-expiry")], "2020-01-01T00:00:00.000Z", "renewal"],
] as const)("names %s as why a token repair stopped", async (_name, checks, renewBy, stopped) => {
  let checked = false;
  vi.spyOn(CloudflareSetupService.prototype, "status").mockImplementation(async () => checked
    ? status({ accessVerification: { missing: [], renewBy }, checks: [...checks] })
    : status({ accessVerification: { missing: [], renewBy: "2020-01-01T00:00:00.000Z" } }));
  vi.spyOn(CloudflareSetupService.prototype, "audit").mockResolvedValue([]);
  vi.spyOn(CloudflareSetupService.prototype, "validate").mockImplementation(async () => { checked = true; });
  registerCloudflareSetupIpc();
  const result = await invoke({ action: "connect-repair" });
  expect(result.connectRepair).toMatchObject({ stopped });
  expect(ipc.run).not.toHaveBeenCalled();
});

it("runs the full check for a token already refreshed in Cloudflare, so an earlier failed check cannot block Connect", async () => {
  let audited = false;
  let checked = false;
  vi.spyOn(CloudflareSetupService.prototype, "status").mockImplementation(async () =>
    status({ accessVerification: { missing: [], ...(!audited && { renewBy: "2020-01-01T00:00:00.000Z" }) } }));
  vi.spyOn(CloudflareSetupService.prototype, "audit").mockImplementation(async () => { audited = true; return []; });
  vi.spyOn(CloudflareSetupService.prototype, "validate").mockImplementation(async () => { checked = true; });
  vi.spyOn(CloudflareSetupService.prototype, "requirePhonePairingAllowed").mockImplementation(() => {
    if (!checked) throw new Error("Gateway checks failed.");
  });
  registerCloudflareSetupIpc();
  await invoke({ action: "connect-repair" });
  expect(ipc.run).toHaveBeenCalledExactlyOnceWith({ action: "connect-retry" });
});

// Check now extended the token that had closed the iPhone route, and the route
// stayed closed until someone also clicked Retry Connect.
it.each(["audit", "validate"] as const)("checks a closed phone route again after %s, which may have repaired it", async (action) => {
  let checked = false;
  vi.spyOn(CloudflareSetupService.prototype, "status").mockResolvedValue(status({}));
  vi.spyOn(CloudflareSetupService.prototype, "audit").mockImplementation(async () => { checked = true; return []; });
  vi.spyOn(CloudflareSetupService.prototype, "validate").mockImplementation(async () => { checked = true; });
  ipc.recheck.mockImplementation(() => { expect(checked).toBe(true); });
  registerCloudflareSetupIpc();
  await invoke({ action });
  expect(ipc.recheck).toHaveBeenCalledOnce();
});

// PwrDrvr Connect goes on admitting a phone while Cloudflare is checked, and a
// repair waits for a browser. A lost phone must not stay in for as long.
it.each([
  [{ action: "connect-retry" }, { action: "connect-revoke", key: "A".repeat(43) }],
  [{ action: "connect-gateway" }, { action: "connect-unlink" }],
  [{ action: "connect-retry" }, { action: "connect-permission", key: "A".repeat(43), permission: "attachments", allow: false }],
])("takes phones away while another operation runs: %o", async (running, removal) => {
  const check = Promise.withResolvers<void>();
  ipc.run.mockImplementation((asked: { action: string }) => asked.action === running.action ? check.promise : Promise.resolve());
  registerCloudflareSetupIpc();
  const ask = (body: object, event: object = { sender: { id: 1 } }) => ipc.handlers.get(FEDERATION_CLOUDFLARE_SETUP_CHANNEL)!(event, body);
  const checking = ask(running);
  await ask(removal);
  expect(ipc.run).toHaveBeenLastCalledWith(removal);
  // Only here, and nothing else gets past the operation that runs.
  await expect(ask(removal, {})).rejects.toThrow("local window");
  await expect(ask({ action: "connect-pair" })).rejects.toThrow("already running");
  check.resolve();
  await checking;
});

it("ends a repair that waits for its sign-in when the operator unlinks", async () => {
  vi.spyOn(CloudflareSetupService.prototype, "status").mockResolvedValue(status({ connected: false, accessVerification: missing }));
  ipc.authorize.mockImplementation((_open: unknown, signal: AbortSignal) => new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
  }));
  registerCloudflareSetupIpc();
  const repair = invoke({ action: "connect-repair" });
  await vi.waitFor(() => expect(ipc.authorize).toHaveBeenCalled());
  await ipc.handlers.get(FEDERATION_CLOUDFLARE_SETUP_CHANNEL)!({ sender: { id: 1 } }, { action: "connect-unlink" });
  await repair;
  // It would have linked this computer again.
  expect(ipc.run.mock.calls.map(([asked]) => (asked as { action: string }).action)).toEqual(["connect-unlink"]);
});
