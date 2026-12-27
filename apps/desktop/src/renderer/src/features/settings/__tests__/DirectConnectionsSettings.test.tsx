import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  FederationDirectConnectionsRequest,
  FederationDirectConnectionsStatus,
  PwrDrvrConnectStatus,
} from "@pwragent/shared/contracts/federation-direct-connections";
import type {
  DesktopFederationMode,
  DesktopFederationProtocolMode,
  DesktopFederationVpnPreference,
  DesktopSettingsConfigPatch,
} from "@pwragent/shared/contracts/settings";
import type { DesktopApi } from "../../../lib/desktop-api";
import { createSettingsSnapshot } from "../../../test/settings-snapshot";
import { DirectConnectionsSettings } from "../DirectConnectionsSettings";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const signedOut: PwrDrvrConnectStatus = {
  origin: "https://connect.example.test", account: "signed_out", presence: "stopped", computers: [],
  manageUrl: "https://connect.example.test/dashboard",
};
const signedIn: PwrDrvrConnectStatus = {
  ...signedOut, account: "signed_in", presence: "online",
  computers: [
    { name: "Laptop", self: true, online: true, paired: false },
    { name: "Studio", self: false, online: true, paired: true },
    { name: "Build box", self: false, online: true, paired: false },
  ],
};
const ready = { state: "ready", version: "0.2.0", canOpen: true, supportsVpnPreference: true } as const;

function status(overrides: Partial<FederationDirectConnectionsStatus> = {}): FederationDirectConnectionsStatus {
  return { dormer: ready, connect: signedOut, ownedElsewhere: false, ...overrides };
}

async function renderSettings(
  answer: FederationDirectConnectionsStatus | ((request: FederationDirectConnectionsRequest) => FederationDirectConnectionsStatus),
  options: {
    on?: boolean;
    protocol?: DesktopFederationProtocolMode;
    mode?: DesktopFederationMode;
    phones?: boolean;
    vpnPreference?: DesktopFederationVpnPreference;
    vpnSource?: "default" | "config";
  } = {},
) {
  const base = createSettingsSnapshot();
  const snapshot = createSettingsSnapshot({
    federation: {
      ...base.federation,
      mode: { value: options.mode ?? "client", source: "config" },
      protocolMode: { value: options.protocol ?? "auto", source: "config" },
      directConnections: { value: options.on ?? true, source: "config" },
      pwrdrvrConnectPhones: { value: options.phones ?? false, source: "config" },
      vpnPreference: {
        value: options.vpnPreference ?? "avoid",
        source: options.vpnSource ?? "default",
      },
    },
  });
  const configure = vi.fn(async (request: FederationDirectConnectionsRequest) =>
    typeof answer === "function" ? answer(request) : answer);
  const copyText = vi.fn(async () => undefined);
  const onWriteConfig = vi.fn(async (_patch: DesktopSettingsConfigPatch) => true);
  const view = render(
    <DirectConnectionsSettings
      desktopApi={{ configureFederationDirectConnections: configure, copyText } as unknown as DesktopApi}
      saving={false}
      snapshot={snapshot}
      onWriteConfig={onWriteConfig}
    />,
  );
  await act(async () => {});
  return { ...view, configure, copyText, onWriteConfig };
}

const chip = (container: Element) => container.querySelector(".settings-card__chip")?.textContent;
const directSwitch = () => screen.getByRole("switch", { name: "Direct connections" });

describe("DirectConnectionsSettings", () => {
  it("is absent without Dormer, except when an account still has to be signed out", async () => {
    const absent = await renderSettings(status({ dormer: { state: "missing" } }));
    expect(absent.container).toBeEmptyDOMElement();
    absent.unmount();

    await renderSettings(status({ dormer: { state: "missing" }, connect: signedIn }), { on: false });
    expect(screen.getByText("Not found")).toBeVisible();
    expect(screen.getByRole("button", { name: "Sign out" })).toBeEnabled();
  });

  it("starts off, offers no account until it is on, and saves the switch", async () => {
    const { container, onWriteConfig } = await renderSettings(status(), { on: false });
    expect(chip(container)).toBe("Off");
    expect(screen.queryByText("PwrDrvr Connect")).toBeNull();
    fireEvent.click(directSwitch());
    await waitFor(() => expect(onWriteConfig).toHaveBeenCalledWith({ federation: { directConnections: true } }));
  });

  it.each(["legacy", "force_legacy"] as const)("cannot be turned on while the protocol is %s, but can be turned off", async protocol => {
    const off = await renderSettings(status(), { on: false, protocol });
    fireEvent.click(directSwitch());
    expect(off.onWriteConfig).not.toHaveBeenCalled();
    expect(screen.getByText("Turn on Federation protocol v3 first.")).toBeVisible();
    off.unmount();

    const on = await renderSettings(status(), { protocol });
    expect(chip(on.container)).toBe("Off");
    fireEvent.click(directSwitch());
    await waitFor(() => expect(on.onWriteConfig).toHaveBeenCalledWith({ federation: { directConnections: false } }));
  });

  it("asks for a newer Dormer and looks again", async () => {
    const { container, configure } = await renderSettings(
      ({ action }) => status(action === "check-dormer" ? {} : { dormer: { state: "outdated", canOpen: false } }), { on: false });
    expect(chip(container)).toBe("Update Dormer");
    expect(screen.queryByRole("button", { name: "Open Dormer" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(screen.getByText("0.2.0")).toBeVisible());
    expect(configure).toHaveBeenLastCalledWith({ action: "check-dormer" });
    expect(chip(container)).toBe("Off");
  });

  it.each(["Open Dormer", "Check again"])("says why %s failed while the account row is hidden", async (name) => {
    await renderSettings(({ action }) => {
      if (action !== "status") throw new Error("The app could not be opened.");
      return status({ dormer: { state: "outdated", canOpen: true } });
    }, { on: false });
    expect(screen.queryByText("PwrDrvr Connect")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name }));
    await waitFor(() => expect(screen.getByText("The app could not be opened.")).toBeVisible());
  });

  it("shows a service address that is not a URL as it is written", async () => {
    await renderSettings(status({ connect: { ...signedIn, origin: "connect.example.test" } }));
    expect(screen.getByText("connect.example.test")).toBeVisible();
  });

  it("follows a browser sign-in to its end", async () => {
    vi.useFakeTimers();
    let stage: "before" | "open" | "done" = "before";
    const { container, copyText } = await renderSettings(({ action }) => {
      if (action === "sign-in") stage = "open";
      if (stage === "done") return status({ connect: signedIn });
      return stage === "open"
        ? status({ connect: { ...signedOut, account: "signing_in" }, signInUrl: "https://connect.example.test/authorize" })
        : status();
    });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await act(async () => {});
    expect(chip(container)).toBe("Signing in");
    fireEvent.click(screen.getByRole("button", { name: "Copy link" }));
    await act(async () => {});
    expect(copyText).toHaveBeenCalledWith("https://connect.example.test/authorize");
    expect(screen.getByRole("button", { name: "Copied" })).toBeVisible();
    stage = "done";
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(chip(container)).toBe("Online");
    expect(screen.getByRole("button", { name: "Sign out" })).toBeEnabled();
  });

  it("does not let a slow poll undo a sign-out", async () => {
    vi.useFakeTimers();
    const slow = Promise.withResolvers<FederationDirectConnectionsStatus>();
    const { configure } = await renderSettings(status({ connect: signedIn }));
    configure.mockImplementation(({ action }) =>
      action === "status" ? slow.promise : Promise.resolve(status()));
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    await act(async () => {});
    slow.resolve(status({ connect: signedIn }));
    await act(async () => {});
    expect(screen.getByRole("button", { name: "Sign in" })).toBeEnabled();
  });

  it("says which computers can connect, and claims nothing while the service is away", async () => {
    const online = await renderSettings(status({ connect: signedIn }));
    const rows = () => screen.getAllByRole("listitem").map(item => item.textContent);
    expect(rows()).toEqual(["LaptopThis computer", "StudioPaired, online", "Build boxNot paired, ignored"]);
    online.unmount();

    const { container } = await renderSettings(status({ connect: { ...signedIn, presence: "waiting" } }));
    expect(chip(container)).toBe("Offline");
    expect(rows()).toEqual(["LaptopThis computer, offline", "StudioPaired, status unknown", "Build boxNot paired, ignored"]);
  });

  it("orders routes only on a computer that connects to a gateway", async () => {
    const client = await renderSettings(status({ connect: signedIn }), { mode: "client" });
    fireEvent.click(screen.getByRole("radio", { name: "First" }));
    await waitFor(() => expect(client.onWriteConfig).toHaveBeenCalledWith({ federation: { pwrdrvrConnectRoute: "first" } }));
    client.unmount();
    await renderSettings(status({ connect: signedIn }), { mode: "gateway" });
    expect(screen.queryByRole("radiogroup", { name: "Use PwrDrvr Connect" })).toBeNull();
  });

  it("offers iPhones the route only on a gateway that is signed in, and can always turn it off", async () => {
    const name = { name: "iPhones without Cloudflare" };
    for (const [mode, connect] of [["client", signedIn], ["gateway", signedOut]] as const) {
      const view = await renderSettings(status({ connect }), { mode });
      expect(screen.queryByRole("switch", name)).toBeNull();
      view.unmount();
    }
    const gateway = await renderSettings(status({ connect: signedIn }), { mode: "gateway" });
    expect(screen.getByRole("switch", name)).not.toBeChecked();
    fireEvent.click(screen.getByRole("switch", name));
    await waitFor(() => expect(gateway.onWriteConfig).toHaveBeenCalledWith({ federation: { pwrdrvrConnectPhones: true } }));
    gateway.unmount();
    const on = await renderSettings(status({ connect: signedOut }), { mode: "dual", phones: true });
    fireEvent.click(screen.getByRole("switch", name));
    await waitFor(() => expect(on.onWriteConfig).toHaveBeenCalledWith({ federation: { pwrdrvrConnectPhones: false } }));
  });

  it("lets the operator switch between Prefer direct and Prefer VPN on both client and gateway", async () => {
    const client = await renderSettings(status(), { mode: "client" });
    expect(screen.getByRole("radio", { name: "Prefer direct" })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByRole("radio", { name: "Prefer VPN" }));
    await waitFor(() => expect(client.onWriteConfig).toHaveBeenCalledWith({ federation: { vpnPreference: "prefer" } }));
    client.unmount();

    const gateway = await renderSettings(status(), { mode: "gateway", vpnPreference: "prefer", vpnSource: "config" });
    expect(screen.getByRole("radio", { name: "Prefer VPN" })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByRole("radio", { name: "Prefer direct" }));
    await waitFor(() => expect(gateway.onWriteConfig).toHaveBeenCalledWith({ federation: { vpnPreference: "avoid" } }));
  });

  it("tells the operator to update Dormer instead of ignoring VPN preference when Dormer lacks the feature", async () => {
    const older = { state: "ready", version: "0.2.0", canOpen: true, supportsVpnPreference: false } as const;
    const updated = { state: "ready", version: "0.3.0", canOpen: true, supportsVpnPreference: true } as const;
    const { configure, onWriteConfig } = await renderSettings(
      ({ action }) => status({ dormer: action === "check-dormer" ? updated : older }),
      { vpnPreference: "prefer", vpnSource: "config" },
    );
    expect(screen.getByRole("radio", { name: "Prefer direct" })).toBeDisabled();
    expect(screen.getByRole("radio", { name: "Prefer VPN" })).toBeDisabled();
    expect(screen.getByText(/doesn't support VPN preference yet, so Prefer VPN isn't applied\. Update Dormer/i)).toBeVisible();
    expect(screen.getByRole("button", { name: "Open Dormer" })).toBeEnabled();
    fireEvent.click(screen.getByRole("radio", { name: "Prefer direct" }));
    expect(onWriteConfig).not.toHaveBeenCalled();

    // Operator can still clear an unsupported Prefer VPN opt-in back to Prefer direct.
    fireEvent.click(screen.getByRole("button", { name: "Reset to Prefer direct" }));
    await waitFor(() => expect(onWriteConfig).toHaveBeenCalledWith({ federation: { vpnPreference: "avoid" } }));
    onWriteConfig.mockClear();

    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(screen.getByRole("radio", { name: "Prefer direct" })).toBeEnabled());
    expect(configure).toHaveBeenLastCalledWith({ action: "check-dormer" });
    fireEvent.click(screen.getByRole("radio", { name: "Prefer direct" }));
    await waitFor(() => expect(onWriteConfig).toHaveBeenCalledWith({ federation: { vpnPreference: "avoid" } }));
  });

  it("hides the VPN preference control when direct connections are off or Dormer is outdated", async () => {
    const off = await renderSettings(status(), { on: false });
    expect(screen.queryByRole("radiogroup", { name: "When Tailscale or a VPN is on" })).toBeNull();
    off.unmount();

    await renderSettings(status({ dormer: { state: "outdated", canOpen: false } }), { on: true });
    expect(screen.queryByRole("radiogroup", { name: "When Tailscale or a VPN is on" })).toBeNull();
  });

  it.each([
    ["sign_in_expired", "Sign-in didn't finish", "Action needed"],
    ["signed_out", "PwrDrvr Connect signed this computer out", "Signed out"],
    ["device_revoked", "This computer was removed from PwrDrvr Connect", "Action needed"],
  ] as const)("explains %s and offers another sign-in", async (notice, title, label) => {
    const { container } = await renderSettings(status({ connect: { ...signedOut, notice } }));
    expect(screen.getByText(title)).toBeVisible();
    expect(chip(container)).toBe(label);
    expect(screen.getByRole("button", { name: "Sign in again" })).toBeEnabled();
  });

  it("names the account only when it is a team's, and links to the page that manages it", async () => {
    const personal = await renderSettings(status({ connect: signedIn }));
    expect(personal.container).toHaveTextContent("Signed in on connect.example.test.");
    expect(personal.container).not.toHaveTextContent(/workspace|PwrApps/i);
    expect(screen.getByRole("link", { name: "Manage Connect account" }))
      .toHaveAttribute("href", "https://connect.example.test/dashboard");
    personal.unmount();

    const team = await renderSettings(status({ connect: { ...signedIn, team: "Example Robotics" } }));
    expect(team.container).toHaveTextContent("Signed in to Example Robotics on connect.example.test.");
    team.unmount();

    await renderSettings(status());
    expect(screen.queryByRole("link", { name: "Manage Connect account" })).toBeNull();
  });

  it.each([
    ["subscription_required", "waiting", "PwrDrvr Connect needs a subscription", "Subscription needed"],
    ["limit_reached", "waiting", "Your Connect account is at its limit", "Limit reached"],
    ["subscription_required", "failed", "PwrDrvr Connect refused this computer", "Action needed"],
    ["relay_used_up", "online", "This month's Connect relay allowance is used up", "Online"],
    ["relay_off", "online", "Your Connect plan doesn't include the relay", "Online"],
    ["relay_used_up", "waiting", "Can't reach PwrDrvr Connect", "Offline"],
  ] as const)("explains %s while the device is %s, and stays signed in", async (kind, presence, title, label) => {
    const upgradeUrl = "https://connect.example.test/billing";
    const { container } = await renderSettings(status({ connect: { ...signedIn, presence, limit: { kind, upgradeUrl } } }));
    expect(screen.getByText(title)).toBeVisible();
    expect(container.querySelectorAll(".tailscale-setup__notice")).toHaveLength(1);
    expect(chip(container)).toBe(label);
    expect(screen.getByRole("button", { name: "Sign out" })).toBeEnabled();
    const plans = screen.queryByRole("link", { name: "View plans" });
    if (presence === "failed" || label === "Offline") expect(plans).toBeNull();
    else expect(plans).toHaveAttribute("href", upgradeUrl);
  });

  it("explains a sign-in that the plan refused, without a link the service did not name", async () => {
    const { container } = await renderSettings(status({ connect: { ...signedOut, limit: { kind: "subscription_required" } } }));
    expect(chip(container)).toBe("Subscription needed");
    expect(screen.getByText(/Sign-in didn't finish/)).toBeVisible();
    expect(screen.queryByText(/still signed in/)).toBeNull();
    expect(screen.queryByRole("link", { name: "View plans" })).toBeNull();
    expect(screen.getByRole("link", { name: "Manage Connect account" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Sign in again" })).toBeEnabled();
  });

  it("leaves the account to the process that runs Federation", async () => {
    await renderSettings(status({ connect: signedIn, ownedElsewhere: true }));
    expect(screen.queryByRole("button", { name: "Sign out" })).toBeNull();
    expect(screen.getByText(/Another PwrAgent runs Federation for this profile/)).toBeVisible();
  });
});
