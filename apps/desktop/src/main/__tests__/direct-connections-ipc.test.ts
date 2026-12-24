import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { FederationDirectConnectionsStatus } from "@pwragent/shared/contracts/federation-direct-connections";
import { FEDERATION_DIRECT_CONNECTIONS_CHANNEL } from "../../shared/ipc";
import type { DormerLink } from "../federation/dormer-link";
import {
  disposeDirectConnectionsIpc,
  dormerApp,
  registerDirectConnectionsIpc,
} from "../shell/ipc/federation-direct-connections";

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  openPath: vi.fn(async (_path: string) => ""),
  remoteWindow: false,
  lease: undefined as { leaseHeld: boolean; disabledReasonKind?: string } | undefined,
  dormer: undefined as DormerLink | undefined,
  owner: undefined as unknown,
}));
vi.mock("electron", () => ({
  ipcMain: {
    handle: (name: string, handler: (...args: unknown[]) => Promise<unknown>) => mocks.handlers.set(name, handler),
    removeHandler: (name: string) => mocks.handlers.delete(name),
  },
}));
vi.mock("../shell/open-external", () => ({ openPath: mocks.openPath }));
vi.mock("../shell/federation-window-registry", () => ({ isFederationWindowWebContents: () => mocks.remoteWindow }));
vi.mock("../runtime-federation-lease", () => ({
  getExistingRuntimeFederationLeaseCoordinator: () => mocks.lease && { snapshot: () => mocks.lease },
}));
vi.mock("../federation/owner-access", () => ({ getDirectConnectionsOwner: () => mocks.owner }));

const signIn = { finish: () => {} };
const connect = {
  signInUrl: undefined as string | undefined,
  signIn: vi.fn(() => new Promise<void>(resolve => {
    connect.signInUrl = "https://connect.example.test/authorize";
    signIn.finish = () => { connect.signInUrl = undefined; resolve(); };
  })),
  cancelSignIn: vi.fn(() => signIn.finish()),
  signOut: vi.fn(async () => {}),
  status: vi.fn(async () => ({
    origin: "https://connect.example.test", account: connect.signInUrl ? "signing_in" : "signed_out", presence: "stopped", computers: [],
  })),
};
const recheckDormer = vi.fn(async () => mocks.dormer);
const invoke = (action: string) =>
  mocks.handlers.get(FEDERATION_DIRECT_CONNECTIONS_CHANNEL)!({ sender: {} }, { action }) as Promise<FederationDirectConnectionsStatus>;

beforeEach(() => {
  mocks.owner = { pwrdrvrConnect: connect, recheckDormer, dormerLinks: { find: async () => mocks.dormer } };
  mocks.dormer = undefined;
  mocks.lease = undefined;
  mocks.remoteWindow = false;
  vi.clearAllMocks();
  registerDirectConnectionsIpc();
});
afterEach(() => disposeDirectConnectionsIpc());

it("answers a sign-in at once with its link, runs only one, and settles a cancel before it answers", async () => {
  const first = await invoke("sign-in");
  expect(first.connect.account).toBe("signing_in");
  expect(first.signInUrl).toBe("https://connect.example.test/authorize");
  await invoke("sign-in");
  expect(connect.signIn).toHaveBeenCalledTimes(1);
  const cancelled = await invoke("cancel-sign-in");
  expect(cancelled.connect.account).toBe("signed_out");
  expect(cancelled.signInUrl).toBeUndefined();
  await invoke("sign-in");
  expect(connect.signIn).toHaveBeenCalledTimes(2);
});

it("never changes the account while another process runs Federation for the profile", async () => {
  mocks.lease = { leaseHeld: false, disabledReasonKind: "lease_held" };
  expect((await invoke("status")).ownedElsewhere).toBe(true);
  await expect(invoke("sign-in")).rejects.toThrow("Another PwrAgent");
  await expect(invoke("sign-out")).rejects.toThrow("Another PwrAgent");
  expect(connect.signIn).not.toHaveBeenCalled();
  expect(connect.signOut).not.toHaveBeenCalled();
  mocks.lease = { leaseHeld: false, disabledReasonKind: "federation_disabled" };
  expect((await invoke("status")).ownedElsewhere).toBe(false);
});

it("refuses a remote Federation window and an unknown action", async () => {
  await expect(invoke("wipe")).rejects.toThrow("Invalid");
  mocks.remoteWindow = true;
  await expect(invoke("status")).rejects.toThrow("local window");
  expect(connect.status).not.toHaveBeenCalled();
});

it("reports Dormer without its path and restarts nothing on a status read", async () => {
  mocks.dormer = { state: "ready", command: ["/opt/example/dormer", "pwr-link"], version: "0.2.0", vpnPreference: false };
  const status = await invoke("status");
  expect(status.dormer).toEqual({ state: "ready", version: "0.2.0", canOpen: false, supportsVpnPreference: false });
  expect(recheckDormer).not.toHaveBeenCalled();
  mocks.dormer = { state: "ready", command: ["/opt/example/dormer", "pwr-link"], version: "0.3.0", vpnPreference: true };
  expect((await invoke("check-dormer")).dormer).toEqual({ state: "ready", version: "0.3.0", canOpen: false, supportsVpnPreference: true });
  expect(recheckDormer).toHaveBeenCalledTimes(1);
});

it.runIf(process.platform === "darwin")("opens only the app that holds the detected program", async () => {
  expect(dormerApp("/Applications/Dormer.app/Contents/MacOS/dormer")).toBe("/Applications/Dormer.app");
  expect(dormerApp("/usr/local/bin/dormer")).toBeUndefined();
  await expect(invoke("open-dormer")).rejects.toThrow("not found");
  mocks.dormer = { state: "outdated", path: "/Applications/Dormer.app/Contents/MacOS/dormer" };
  await invoke("open-dormer");
  expect(mocks.openPath).toHaveBeenCalledWith("/Applications/Dormer.app");
});
