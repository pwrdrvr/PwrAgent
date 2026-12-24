import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { describe, expect, it, vi } from "vitest";
import { CloudflareSetup } from "../CloudflareSetup";
import { DomainChoice } from "../ConnectGatewaySetup";
import type {
  CloudflareSetupRequest,
  CloudflareSetupStatus,
} from "@pwragent/shared/contracts/federation-cloudflare";
import type { DesktopApi } from "../../../lib/desktop-api";

const connected: CloudflareSetupStatus = {
  connected: true, zoneName: "example.com", connectorInstalled: true,
  connectorRunning: false, clients: [],
};

// Much of the form renders before the first status read lands: the hostname
// field, the listener notices, and the Create button. A test that finds one of
// those and then acts can run before the component has applied its status,
// which fails only when the suite is busy. Wait for that read to be applied.
async function statusApplied(call: { mock: { calls: unknown[][]; results: { value: unknown }[] } }) {
  const isStatusRead = ([request]: unknown[]) => (request as CloudflareSetupRequest | undefined)?.action === "status";
  await waitFor(() => expect(call.mock.calls.some(isStatusRead)).toBe(true));
  const read = call.mock.results[call.mock.calls.findIndex(isStatusRead)]?.value;
  await act(async () => {
    await Promise.resolve(read).catch(() => undefined);
    // Run the component's own continuation of the read inside act, however
    // many promise steps it takes, so its state updates commit here.
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("Cloudflare setup flow", () => {
  it.each(["oauth", "service-token"] as const)("reconciles a past %s gateway date through the account check", async gate => {
    const date = "2020-01-01T12:00:00Z";
    let authorized = false;
    let due = true;
    const call = vi.fn(async ({ action }: CloudflareSetupRequest): Promise<CloudflareSetupStatus> => {
      if (action === "authorize-account") authorized = true;
      if (action === "validate") due = false;
      const renewBy = due ? date : undefined;
      return { ...connected, gate, connected: authorized, browserAuthorization: true,
        hostname: "gateway.example.com", phase: "Published", gatewayListening: true,
        gatewayConnection: { state: "connected", connector: "external" },
        ...(gate === "oauth" ? { accessVerification: { missing: [], renewBy } } : { gatewayTokenRenewBy: renewBy }) };
    });
    render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
    await screen.findByText("Gateway connected");
    const note = screen.getByText(/saved expiry/i);
    expect(note).not.toHaveTextContent(/expired/i);
    expect(call.mock.calls.map(([request]) => request.action)).toEqual(["status"]);
    const gateway = within(note.closest<HTMLElement>(".connect-gateway")!);
    fireEvent.click(gateway.getByRole("button", { name: "Sign in with Cloudflare" }));
    fireEvent.click(await gateway.findByRole("button", { name: "Check and renew" }));
    await waitFor(() => expect(gateway.queryByText(/saved expiry/i)).not.toBeInTheDocument());
    expect(call.mock.calls.map(([request]) => request.action)).toEqual(["status", "authorize-account", "validate"]);
  });

  it("shows a working external tunnel and toggles gateway access without offering to stop its service", async () => {
    let enabled = true;
    const call = vi.fn(async (request: CloudflareSetupRequest): Promise<CloudflareSetupStatus> => {
      if (request.action === "set-gateway-enabled") enabled = request.enabled;
      return { ...connected, connected: false, hostname: "federation.example.com", phase: "Published",
        gatewayEnabled: enabled, gatewayListening: true, connectorInstalled: false, connectorRunning: false,
        gatewayConnection: { state: enabled ? "connected" : "disabled", connector: enabled ? "external" : "none" } };
    });
    render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
    await screen.findByText("Gateway connected");
    expect(screen.getByText(/Cloudflare reaches this gateway through an externally managed tunnel/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Start connector" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Stop connector" })).not.toBeInTheDocument();
    const toggle = screen.getByRole("switch", { name: "Cloudflare Access for this gateway" });
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "false"));
    expect(call).toHaveBeenCalledWith({ action: "set-gateway-enabled", enabled: false });
    expect(screen.getByText(/Cloudflare Access is disabled for this gateway/)).toBeInTheDocument();
    await waitFor(() => expect(toggle).toBeEnabled());
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
  });

  it("resumes the DNS countdown on the card without polling or leaving a second validation timer", async () => {
    vi.useFakeTimers();
    try {
      const deadline = Date.now() + 120_000;
      const requests: string[] = [];
      const call = async (request: CloudflareSetupRequest): Promise<CloudflareSetupStatus> => {
        requests.push(request.action);
        return { ...connected, hostname: "lab.example.com", phase: "Published", gate: "oauth", gatewayListening: true,
          dnsCheckAfter: Date.now() < deadline ? deadline : undefined };
      };
      const open = () => render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
        listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
      const first = open();
      await act(async () => {});
      expect(screen.getByRole("button", { name: "Check now" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Check gateway status" })).toBeDisabled();
      await act(async () => { await vi.advanceTimersByTimeAsync(55_000); });
      first.unmount();
      const reopened = open();
      await act(async () => {});
      expect(screen.getByRole("timer")).toHaveTextContent("1:05");
      expect(requests).toEqual(["status", "status"]);
      await act(async () => { await vi.advanceTimersByTimeAsync(65_000); });
      expect(requests).toEqual(["status", "status", "validate"]);
      expect(screen.queryByRole("timer")).toBeNull();
      reopened.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("runs overdue DNS validation once when Settings reopens after the deadline", async () => {
    vi.useFakeTimers();
    try {
      const deadline = Date.now() + 120_000;
      const requests: string[] = [];
      const call = async (request: CloudflareSetupRequest): Promise<CloudflareSetupStatus> => {
        requests.push(request.action);
        return { ...connected, hostname: "lab.example.com", phase: "Published", gate: "oauth", gatewayListening: true,
          dnsCheckAfter: Date.now() < deadline ? deadline : undefined,
          dnsValidationDue: Date.now() >= deadline && !requests.includes("validate") ? deadline : undefined };
      };
      const open = () => render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
        listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
      const first = open();
      await act(async () => {});
      first.unmount();
      await act(async () => { await vi.advanceTimersByTimeAsync(120_001); });
      for (let i = 0; i < 2; i++) {
        const view = open();
        await act(async () => {});
        await act(async () => { await vi.advanceTimersByTimeAsync(100); });
        view.unmount();
      }
      expect(requests).toEqual(["status", "status", "validate", "status"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("validates once when an allowlist update outlasts the DNS countdown", async () => {
    vi.useFakeTimers();
    try {
      const deadline = Date.now() + 1000;
      const requests: string[] = [];
      let finish!: () => void;
      const update = new Promise<void>(resolve => { finish = resolve; });
      const call = async (request: CloudflareSetupRequest): Promise<CloudflareSetupStatus> => {
        requests.push(request.action);
        if (request.action === "set-emails") await update;
        return { ...connected, hostname: "lab.example.com", phase: "Published", gate: "oauth", gatewayListening: true,
          dnsCheckAfter: Date.now() < deadline ? deadline : undefined };
      };
      const view = render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
        listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
      await act(async () => {});
      fireEvent.change(screen.getByLabelText("People who can sign in"), { target: { value: "client@example.com" } });
      fireEvent.click(screen.getByText("Update allowlist"));
      await act(async () => { await vi.advanceTimersByTimeAsync(1100); });
      expect(requests).toEqual(["status", "set-emails"]);
      await act(async () => { finish(); });
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(requests).toEqual(["status", "set-emails", "validate"]);
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("refreshes edge readiness and removes a green status if refreshing fails", async () => {
    const saved: CloudflareSetupStatus = {
      ...connected, hostname: "federation.example.com", phase: "Published", connectorRunning: true,
      gatewayListening: true, connectorHealth: { state: "connecting" },
    };
    const call = vi.fn(async () => saved);
    const view = render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
    await screen.findByText("Connection unconfirmed");
    // Re-render the polling effect under the fake clock, without waiting for
    // the real interval or replacing the component's saved setup.
    vi.useFakeTimers();
    try {
      view.rerender(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
        listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
      await act(async () => {});
      call.mockResolvedValue({ ...saved, gatewayConnection: { state: "connected", connector: "pwragent" } });
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      expect(screen.getByText("Gateway connected")).toBeInTheDocument();
      call.mockRejectedValue(new Error("IPC unavailable"));
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      expect(screen.queryByText("Gateway connected")).not.toBeInTheDocument();
      expect(screen.getByText(/Could not refresh gateway status/)).toBeInTheDocument();
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  it.each([
    { running: false, listening: true, health: "stopped" as const, message: /connection to this gateway has not been confirmed/ },
    { running: true, listening: true, health: "connecting" as const, message: /connection to this gateway has not been confirmed/ },
    { running: true, listening: false, health: "connected" as const, message: /The gateway is not listening/ },
    { running: true, listening: true, health: "connected" as const, message: /PwrAgent manages its connector/ },
  ])("shows saved gateway readiness without an administration token ($health, listener $listening)", async ({ running, listening, health, message }) => {
    const call = vi.fn(async () => ({
      ...connected, connected: false, hostname: "federation.example.com", tunnelId: "tunnel", phase: "Published",
      connectorRunning: running, gatewayListening: listening, connectorHealth: { state: health },
      gatewayConnection: health === "connected" && listening ? { state: "connected" as const, connector: "pwragent" as const } : undefined,
    }));
    render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
    await screen.findByText("Gateway setup saved");
    expect(screen.getByText("federation.example.com")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy hostname" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Copy address" })).toBeEnabled();
    expect(screen.getByText(message)).toBeInTheDocument();
    expect(screen.getByText("Optional · manage endpoint")).toBeInTheDocument();
    expect(screen.getByText(/The gateway keeps running without setup access/)).toBeInTheDocument();
    expect(screen.queryByText("Incomplete.")).not.toBeInTheDocument();
    if (!running) expect(screen.getByRole("button", { name: "Start connector" })).toBeEnabled();
  });

  it("preserves the listener address and existing client role when provisioning", async () => {
    const events: string[] = [];
    const call = vi.fn(async (request: CloudflareSetupRequest) => {
      if (request.action !== "status") events.push(request.action);
      return connected;
    });
    const write = vi.fn(async () => { events.push("bind"); return true; });
    render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      listenPort="47830" listenHost="0.0.0.0" mode="client" onWriteConfig={write} onSettingsChanged={async () => {}} />);
    await statusApplied(call);
    await screen.findByLabelText("Cloudflare public hostname");
    fireEvent.change(screen.getByLabelText("Cloudflare public hostname"), { target: { value: "federation.example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Create protected endpoint" }));
    await waitFor(() => expect(events).toEqual(["bind", "provision"]));
    expect(write).toHaveBeenCalledWith({ federation: { mode: "dual", listenHost: "0.0.0.0", listenPort: 47830 } });
  });

  it("does not provision when enabling the listener fails", async () => {
    const call = vi.fn(async (_request: CloudflareSetupRequest) => connected);
    render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      listenPort="47830" onWriteConfig={async () => false} onSettingsChanged={async () => {}} />);
    await statusApplied(call);
    await screen.findByLabelText("Cloudflare public hostname");
    fireEvent.change(screen.getByLabelText("Cloudflare public hostname"), { target: { value: "federation.example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Create protected endpoint" }));
    await screen.findByRole("alert");
    expect(call.mock.calls.every((args) => (args[0] as { action: string })?.action === "status")).toBe(true);
  });

  it("shows failed security evidence and requires an installed connector and API connection", async () => {
    const call = vi.fn(async () => ({ ...connected, tunnelId: "tunnel", hostname: "federation.example.com", phase: "Published",
      checks: [{ label: "WebSocket upgrade without certificate", passed: false, detail: "The request reached the gateway." }] }));
    render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
    // The card names what failed beside its "Check failed" chip, and the
    // Verify stage under Advanced keeps the full evidence.
    const failed = await screen.findByLabelText("Failed gateway checks");
    expect(within(failed).getByText("FAIL")).toBeInTheDocument();
    expect(within(failed).getByText("The request reached the gateway.")).toBeInTheDocument();
    const evidence = screen.getByLabelText("Endpoint security results");
    expect(within(evidence).getByText("FAIL")).toBeInTheDocument();
    expect(within(evidence).getByText("The request reached the gateway.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Validate Endpoint Security" })).toBeDisabled();
  });

  it("names the product, discloses the plan requirement, and opens reference links", async () => {
    const call = vi.fn(async (_request: CloudflareSetupRequest) => connected);
    render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
    await screen.findByLabelText("Cloudflare public hostname");
    // The pane has to name Access mTLS: two different Cloudflare products are
    // called mTLS and only one of them is what this provisions.
    // mTLS is not the default any more, so its plan warning must appear only
    // when the operator actually selects that gate.
    expect(screen.queryByText(/Confirmed unavailable on the Free plan/)).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: /Client certificate/ }));
    expect(screen.getByText(/Confirmed unavailable on the Free plan/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Open Mutual TLS in the dashboard" }));
    await waitFor(() => expect(call).toHaveBeenCalledWith({ action: "open-link", link: "dash-mtls" }));
  });

  it("keeps reference links usable while an operation is running", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const call = vi.fn(async (request: CloudflareSetupRequest) => {
      if (request.action === "provision") await gate;
      return connected;
    });
    render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
    await statusApplied(call);
    await screen.findByLabelText("Cloudflare public hostname");
    // Select mTLS so its plan notice — and the reference links inside it — render.
    fireEvent.click(screen.getByRole("radio", { name: /Client certificate/ }));
    fireEvent.change(screen.getByLabelText("Cloudflare public hostname"), { target: { value: "federation.example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Create protected endpoint" }));
    expect(await screen.findByText("Creating CA, Access policy, and tunnel…")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create protected endpoint" })).toHaveAttribute("aria-busy", "true");
    // Reading the docs is exactly what an operator does while provisioning runs.
    expect(screen.getByRole("button", { name: "Access mTLS documentation" })).toBeEnabled();
    await act(async () => {
      release();
      await gate;
    });
  });
  it("defaults to service tokens and provisions with that gate", async () => {
    const events: CloudflareSetupRequest[] = [];
    const call = vi.fn(async (request: CloudflareSetupRequest) => { events.push(request); return connected; });
    render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
    await statusApplied(call);
    await screen.findByLabelText("Cloudflare public hostname");
    expect(screen.getByRole("radio", { name: /Service token/ })).toBeChecked();
    fireEvent.change(screen.getByLabelText("Cloudflare public hostname"), { target: { value: "federation.example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Create protected endpoint" }));
    await waitFor(() => expect(events.some((event) => event.action === "provision")).toBe(true));
    expect(events.find((event) => event.action === "provision")).toMatchObject({ gate: "service-token" });
  });

  it("locks the gate once an endpoint reports one", async () => {
    const call = vi.fn(async () => ({ ...connected, gate: "mtls" as const, tunnelId: "tunnel",
      hostname: "federation.example.com", phase: "Published" }));
    render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
    // The Access policy and every issued credential are built around the gate,
    // so a provisioned endpoint must not offer to switch it.
    await waitFor(() => expect(screen.getByRole("radio", { name: /Client certificate/ })).toBeChecked());
    expect(screen.getByRole("radio", { name: /Service token/ })).toBeDisabled();
    expect(screen.getByText(/Changing how clients get in means recreating it/)).toBeInTheDocument();
  });

  it("sends an older sign-in gateway straight to phone repair without a numbered setup detour", async () => {
    const older: CloudflareSetupStatus = { ...connected, connected: false, gate: "oauth", tunnelId: "tunnel",
      hostname: "federation.example.com", phase: "Published", gatewayEnabled: true, gatewayListening: true,
      gatewayConnection: { state: "connected", connector: "pwragent" }, browserAuthorization: true,
      accessVerification: { missing: ["audience", "team-domain"] } };
    const call = vi.fn(async () => older);
    render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      phones={({ enabled, repair }) => enabled && repair && <button>Repair and pair iPhone</button>}
      listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
    const phone = await screen.findByLabelText("iPhone pairing");
    expect(within(phone).getByRole("button", { name: "Repair and pair iPhone" })).toBeEnabled();
    expect(phone.closest("details")).toBeNull();
    expect(screen.queryByText("Needed · iPhone pairing")).toBeNull();
    expect(screen.getByRole("radio", { name: /Sign in with an identity/ })).toBeDisabled();
  });

  it("shows no iPhone refresh once the gateway has its Access values", async () => {
    const call = vi.fn(async () => ({ ...connected, connected: false, gate: "oauth" as const, tunnelId: "tunnel",
      hostname: "federation.example.com", phase: "Published", accessVerification: { missing: [] } }));
    render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
    await screen.findByText("Optional · manage endpoint");
    expect(screen.queryByLabelText("iPhone pairing")).not.toBeInTheDocument();
  });

  it("saves a partial draft without connecting, validating, or enabling anything", async () => {
    const events: CloudflareSetupRequest[] = [];
    const empty: CloudflareSetupStatus = { connected: false, connectorInstalled: false, connectorRunning: false, clients: [] };
    const call = vi.fn(async (request: CloudflareSetupRequest) => {
      events.push(request);
      return request.action === "save-draft" ? { ...empty, draft: request.draft, message: "Draft saved." } : empty;
    });
    const write = vi.fn(async () => true);
    render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      listenPort="47830" onWriteConfig={write} onSettingsChanged={async () => {}} />);
    await statusApplied(call);
    const account = await screen.findByLabelText("Cloudflare account ID");
    // Nothing typed yet: no draft to save, and no nagging about what is missing.
    expect(screen.getAllByRole("button", { name: "Save draft" })[0]).toBeDisabled();
    expect(screen.queryByText(/Incomplete\./)).toBeNull();

    fireEvent.change(account, { target: { value: "not-even-an-id" } });
    // The draft names what is still needed, in words, before anything is saved.
    expect(screen.getByText(/Incomplete\./).parentElement).toHaveTextContent(
      "Still needed: Zone ID, API token, cloudflared, public hostname.");
    expect(screen.getByRole("button", { name: "Connect Cloudflare" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Create protected endpoint" })).toBeDisabled();

    fireEvent.click(screen.getAllByRole("button", { name: "Save draft" })[0]);
    await screen.findByText("Draft saved.");
    expect(events.filter((event) => event.action !== "status")).toEqual([
      { action: "save-draft", draft: { accountId: "not-even-an-id", zoneId: "", hostname: "", gate: "service-token", emails: undefined } },
    ]);
    // Saving a draft never touches the federation listener.
    expect(write).not.toHaveBeenCalled();
    expect(screen.getAllByRole("button", { name: "Save draft" })[0]).toBeDisabled();
  });

  it("restores a saved draft as the starting point", async () => {
    const call = vi.fn(async () => ({ connected: false, connectorInstalled: true, connectorRunning: false, clients: [],
      draft: { accountId: "a".repeat(32), zoneId: "b".repeat(32), hostname: "federation.example.com", gate: "oauth" as const, emails: ["me@example.com"] } }));
    render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
    await waitFor(() => expect(screen.getByLabelText("Cloudflare account ID")).toHaveValue("a".repeat(32)));
    expect(screen.getByRole("radio", { name: /Sign in with an identity/ })).toBeChecked();
    expect(screen.getByLabelText("People who can sign in")).toHaveValue("me@example.com");
    // Unchanged since it was saved.
    expect(screen.getAllByRole("button", { name: "Save draft" })[0]).toBeDisabled();
    expect(screen.getByText(/Incomplete\./).parentElement).toHaveTextContent("Still needed: API token.");
  });

  it("marks exactly one stage as the current step", async () => {
    const call = vi.fn(async () => ({ ...connected, connectorInstalled: false }));
    const { container } = render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
    await screen.findByText("Connected · example.com");
    const current = container.querySelectorAll('[aria-current="step"]');
    expect(current).toHaveLength(1);
    // Connected, so the next thing to do is install the connector.
    expect(current[0]).toHaveTextContent("Tunnel connector");
    expect(current[0]).toHaveTextContent("Next");
  });

  it("provisions a sign-in endpoint with its allowlist", async () => {
    const events: CloudflareSetupRequest[] = [];
    const call = vi.fn(async (request: CloudflareSetupRequest) => { events.push(request); return connected; });
    render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
    await statusApplied(call);
    await screen.findByLabelText("Cloudflare public hostname");
    fireEvent.click(screen.getByRole("radio", { name: /Sign in with an identity/ }));
    expect(screen.getByText(/Cloudflare marks Beta/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Cloudflare public hostname"), { target: { value: "federation.example.com" } });
    // An endpoint nobody may sign in to is not a setup, so it cannot be created.
    expect(screen.getByRole("button", { name: "Create protected endpoint" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("People who can sign in"), { target: { value: "me@example.com, you@example.com\n" } });
    fireEvent.click(screen.getByRole("button", { name: "Create protected endpoint" }));
    await waitFor(() => expect(events.some((event) => event.action === "provision")).toBe(true));
    expect(events.find((event) => event.action === "provision")).toMatchObject({
      gate: "oauth", emails: ["me@example.com", "you@example.com"],
    });
    fireEvent.click(screen.getByRole("button", { name: "Open login methods in the dashboard" }));
    await waitFor(() => expect(call).toHaveBeenCalledWith({ action: "open-link", link: "dash-login-methods" }));
  });

  it("says what creating the endpoint changes in the federation listener", async () => {
    const call = vi.fn(async () => connected);
    render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      listenPort="47830" listenHost="0.0.0.0" mode="client" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
    await screen.findByLabelText("Cloudflare public hostname");
    const statement = screen.getByText(/Creating the endpoint uses this profile’s saved listener/);
    expect(statement).toHaveTextContent("0.0.0.0:47830");
    expect(statement).toHaveTextContent("change it in Configuration and save it first");
    expect(statement).toHaveTextContent("changes from client to dual");
    expect(statement).not.toHaveTextContent("moves from");
  });

  it.each(["oauth", "service-token", "mtls"] as const)(
    "requires an administration token for credential exports only (%s)", async (gate) => {
      const published: CloudflareSetupStatus = {
        ...connected, connected: false, gate, gatewayListening: true, admissionVerified: true,
        gatewayConnection: { state: "connected", connector: "pwragent" }, tunnelId: "t", hostname: "federation.example.com", phase: "Published",
      };
      const call = vi.fn(async (_request: CloudflareSetupRequest) => published);
      render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
        listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
      if (gate === "oauth") {
        const button = await screen.findByRole("button", { name: "Pair a computer" });
        expect(screen.queryByLabelText("Cloudflare client transfer password")).toBeNull();
        fireEvent.click(button);
        await waitFor(() => expect(call).toHaveBeenCalledWith({ action: "start-computer", hostname: published.hostname }));
        return;
      }
      await screen.findByLabelText("Cloudflare client name");
      fireEvent.change(screen.getByLabelText("Cloudflare client name"), { target: { value: "Travel laptop" } });
      fireEvent.change(screen.getByLabelText("Cloudflare client transfer password"), { target: { value: "long-enough-password" } });
      expect(screen.getByRole("button", { name: "Issue & save client setup" })).toBeDisabled();
      expect(screen.getByText(/Still needed: a connected Cloudflare account/)).toBeInTheDocument();
    },
  );

  it("offers code pairing after Forget gateway even with a retained disconnected Access endpoint", async () => {
    let enrolled = true;
    const call = vi.fn(async (): Promise<CloudflareSetupStatus> => ({
      ...connected, computerPairing: enrolled ? "enrolled" : "available",
      clientConnection: { state: "disconnected", endpoint: "wss://studio.example.test" },
    }));
    const api = { configureFederationCloudflare: call } as DesktopApi;
    const pane = (revision: number) => <CloudflareSetup api={api} edgePolicyRevision={revision}
      listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />;
    const view = render(pane(0));
    await statusApplied(call);
    expect(screen.queryByLabelText("Connect address")).toBeNull();
    enrolled = false;
    view.rerender(pane(1));
    expect(await screen.findByLabelText("Connect address")).toBeEnabled();
  });

  it("refreshes saved enrollment after a failed restart instead of retrying the consumed code", async () => {
    let pinned = false;
    const call = vi.fn(async (request: CloudflareSetupRequest): Promise<CloudflareSetupStatus> => {
      if (request.action === "join-computer") {
        pinned = true;
        throw new Error("Runtime restart failed");
      }
      return pinned ? { ...connected, computerPairing: "enrolled",
        clientConnection: { state: "disconnected", endpoint: "wss://studio.example.test" } } : connected;
    });
    const refresh = vi.fn(async () => {});
    render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={refresh} />);
    await statusApplied(call);
    const click = async (name: string) => act(async () => { fireEvent.click(screen.getByRole("button", { name })); });
    await click("Connect to a gateway");
    fireEvent.change(screen.getByLabelText("Connect address"), { target: { value: "studio.example.test" } });
    await click("Review address");
    await click("Confirm and sign in");
    fireEvent.change(screen.getByLabelText("Connect pairing code"), { target: { value: "ABCD-2345" } });
    await click("Pair this computer");
    expect(refresh).toHaveBeenCalledOnce();
    expect(screen.queryByLabelText("Connect pairing code")).toBeNull();
    expect(screen.getByLabelText("Cloudflare client connection")).toHaveTextContent("not connected");
    expect(screen.getByRole("alert")).toHaveTextContent(/saved/i);
  });

  it("requires explicit address confirmation, ignores a cancelled login and retries the code without another login", async () => {
    const first = Promise.withResolvers<CloudflareSetupStatus>();
    let logins = 0;
    let claims = 0;
    const configure = vi.fn(async (request: CloudflareSetupRequest): Promise<CloudflareSetupStatus> => {
      if (request.action === "authorize-computer" && ++logins === 1) return first.promise;
      if (request.action === "join-computer") {
        if (++claims === 1) throw new Error("Code expired. Get a new code.");
        return { ...connected, clientConnection: { state: "connected", endpoint: "wss://studio.example.test", gateway: "Studio" } };
      }
      return connected;
    });
    render(<CloudflareSetup api={{ configureFederationCloudflare: configure } as DesktopApi}
      listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
    await screen.findByLabelText("Cloudflare public hostname");
    const click = async (name: string) => act(async () => { fireEvent.click(screen.getByRole("button", { name })); });
    await click("Connect to a gateway");
    const address = screen.getByLabelText("Connect address");
    fireEvent.change(address, { target: { value: "http://bad.test/path" } });
    await click("Review address");
    expect(screen.getByRole("alert")).toHaveTextContent("gateway domain");
    fireEvent.change(address, { target: { value: "https://Studio.example.test/" } });
    await click("Review address");
    expect(logins).toBe(0);
    await click("Confirm and sign in");
    await click("Cancel sign-in");
    const cancelled = configure.mock.calls.find(([r]) => r.action === "cancel-computer")![0];
    expect(cancelled).toMatchObject({ action: "cancel-computer", attempt: expect.any(String) });
    await click("Review address");
    await click("Confirm and sign in");
    await act(async () => { first.resolve(connected); });
    const code = await screen.findByLabelText("Connect pairing code");
    fireEvent.change(code, { target: { value: "ABCD-2345" } });
    await click("Pair this computer");
    expect(await screen.findByRole("alert")).toHaveTextContent("Code expired");
    fireEvent.change(code, { target: { value: "BCDE-2345" } });
    await click("Pair this computer");
    expect(await screen.findByLabelText("Cloudflare client connection")).toHaveTextContent("connected to Studio");
    expect([logins, claims]).toEqual([2, 2]);
    expect(configure.mock.calls.map(([r]) => r.action)).not.toContain("import-client");
  });

  it("passes the chosen invite lifetime when issuing a client", async () => {
    const events: CloudflareSetupRequest[] = [];
    const published = { ...connected, gate: "service-token" as const, tunnelId: "t", hostname: "federation.example.com", phase: "Published" };
    const call = vi.fn(async (request: CloudflareSetupRequest) => { events.push(request); return published; });
    render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
    await screen.findByLabelText("Cloudflare client name");
    fireEvent.change(screen.getByLabelText("Cloudflare client name"), { target: { value: "Travel laptop" } });
    fireEvent.change(screen.getByLabelText("Cloudflare client transfer password"), { target: { value: "long-enough-password" } });
    fireEvent.change(screen.getByLabelText("Invite lifetime"), { target: { value: "24" } });
    fireEvent.click(screen.getByRole("button", { name: "Issue & save client setup" }));
    await waitFor(() => expect(events.some((event) => event.action === "export-client")).toBe(true));
    expect(events.find((event) => event.action === "export-client")).toMatchObject({ inviteTtlHours: 24, label: "Travel laptop" });
  });

  it("offers sign-in when a client's Cloudflare grant has lapsed, and can cancel it", async () => {
    let finish = () => {};
    const events: string[] = [];
    const lapsed: CloudflareSetupStatus = { connected: false, connectorInstalled: false, connectorRunning: false, clients: [],
      signIn: { endpoint: "wss://federation.example.com", state: "sign-in-required", signedInAt: "2026-09-01T00:00:00Z",
        lastError: "Your Cloudflare sign-in expired or no longer passes the Access policy." } };
    const call = vi.fn(async (request: CloudflareSetupRequest) => {
      events.push(request.action);
      if (request.action === "sign-in") await new Promise<void>((resolve) => { finish = resolve; });
      return lapsed;
    });
    render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
    // A client-only instance opens on the half it uses, and says why it is stuck.
    expect(await screen.findByText("Sign-in required.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Connect this client" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getAllByText("Sign-in required").length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel sign-in" }));
    await waitFor(() => expect(events).toContain("cancel-sign-in"));
    finish();
    await waitFor(() => expect(screen.getByRole("button", { name: "Sign in" })).toBeEnabled());
  });

  it("keeps manual credentials inside the one Cloudflare section", async () => {
    const call = vi.fn(async () => connected);
    render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}}
      manual={<label>Manual endpoint field</label>} manualConfigured />);
    await screen.findByLabelText("Cloudflare public hostname");
    expect(screen.getByText("Enter Cloudflare credentials manually")).toBeInTheDocument();
    expect(screen.getByText("Manual endpoint field")).toBeInTheDocument();
  });

  it("fills in the free hostname the main process found", async () => {
    const call = vi.fn(async (_request: CloudflareSetupRequest) => ({ ...connected, suggestedHostname: "federation-2.example.com" }));
    render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
    // A placeholder read as already filled in while Create stayed disabled, and
    // the first conventional name is often another profile's endpoint.
    await waitFor(() => expect(screen.getByLabelText("Cloudflare public hostname")).toHaveValue("federation-2.example.com"));
    expect(screen.getByRole("button", { name: "Create protected endpoint" })).toBeEnabled();
  });

  it("offers the next free name after starting over", async () => {
    const stopped: CloudflareSetupStatus = { ...connected, hostname: "federation.example.com", listenPort: 47830,
      phase: "Setup incomplete — resume creation", resources: ["1 service token"] };
    const call = vi.fn(async (request: CloudflareSetupRequest) => request.action === "remove"
      ? { ...connected, suggestedHostname: "federation-2.example.com", message: "Deleted what this setup had created in Cloudflare: 1 service token. Nothing else changed." }
      : stopped);
    render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Start over" }));
    await waitFor(() => expect(screen.getByLabelText("Cloudflare public hostname")).toHaveValue("federation-2.example.com"));
  });

  it("shows the published allowlist after creating a sign-in endpoint, and never offers to empty it", async () => {
    const published: CloudflareSetupStatus = { ...connected, hostname: "federation.example.com", listenPort: 47830,
      tunnelId: "tunnel", phase: "Published", gate: "oauth", emails: ["operator@example.com"] };
    let current: CloudflareSetupStatus = connected;
    const call = vi.fn(async (request: CloudflareSetupRequest) => {
      if (request.action === "provision") current = published;
      return current;
    });
    render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
    await statusApplied(call);
    await screen.findByLabelText("Cloudflare public hostname");
    fireEvent.click(screen.getByRole("radio", { name: /Sign in with an identity/ }));
    fireEvent.change(screen.getByLabelText("People who can sign in"), { target: { value: "operator@example.com" } });
    fireEvent.change(screen.getByLabelText("Cloudflare public hostname"), { target: { value: "federation.example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Create protected endpoint" }));
    await screen.findByRole("button", { name: "Update allowlist" });
    expect(screen.getByLabelText("People who can sign in")).toHaveValue("operator@example.com");
    expect(screen.getByRole("button", { name: "Update allowlist" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("People who can sign in"), { target: { value: "" } });
    expect(screen.getByRole("button", { name: "Update allowlist" })).toBeDisabled();
  });

  it("offers to reopen a waiting sign-in, and shows an IPC error without Electron's wrapper", async () => {
    let finish: (value: CloudflareSetupStatus) => void = () => undefined;
    const signIn = { endpoint: "wss://federation.example.com", state: "signed-out" as const };
    const call = vi.fn(async (request: CloudflareSetupRequest) => {
      if (request.action === "sign-in") return new Promise<CloudflareSetupStatus>((resolve) => { finish = resolve; });
      if (request.action === "sign-out") throw new Error("Error invoking remote method 'federation:cloudflare-setup': Error: Cloudflare refused.");
      if (request.action === "reopen-sign-in") return { ...connected, signIn, message: "No sign-in is waiting. Choose Sign in, or open the client setup file again." };
      return { ...connected, signIn };
    });
    render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Connect this client" }));
    fireEvent.click(await screen.findByRole("button", { name: "Sign in" }));
    fireEvent.click(await screen.findByRole("button", { name: "Open the sign-in page again" }));
    await waitFor(() => expect(call).toHaveBeenCalledWith({ action: "reopen-sign-in" }));
    // The answer shows beside the button while the sign-in still waits; the
    // stage's outcome line is busy reporting the wait itself.
    expect(await screen.findByText("No sign-in is waiting. Choose Sign in, or open the client setup file again.")).toBeInTheDocument();
    expect(screen.getByText(/one-time PIN works with any address/)).toBeInTheDocument();
    finish({ ...connected, signIn: { ...signIn, state: "signed-in" } });
    fireEvent.click(await screen.findByRole("button", { name: "Sign out" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/^Cloudflare refused\.$/);
  });

  it("dates a signed-in grant when its setup file stated the lifetime", async () => {
    const signInExpiresAt = "2026-10-21T15:30:00.000Z";
    const signIn = { endpoint: "wss://federation.example.com", state: "signed-in" as const, signInExpiresAt };
    const call = vi.fn(async (_request: CloudflareSetupRequest): Promise<CloudflareSetupStatus> => ({ ...connected, signIn }));
    const view = render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Connect this client" }));
    expect(await screen.findByText(new RegExp(`Access refreshes automatically until ${new Date(signInExpiresAt).toLocaleString()}\\. PwrAgent asks you to sign in again before then`)))
      .toBeInTheDocument();
    view.unmount();
    call.mockImplementation(async () => ({ ...connected, signIn: { ...signIn, signInExpiresAt: undefined } }));
    render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Connect this client" }));
    expect(await screen.findByText(/When this sign-in expires or Access revokes it, PwrAgent asks you to sign in again\./)).toBeInTheDocument();
  });

  it("lists what a stopped creation left and offers to resume on the moved port or start over", async () => {
    const stopped: CloudflareSetupStatus = { ...connected, hostname: "federation.example.com", listenPort: 47830,
      tunnelId: "tunnel", phase: "Setup incomplete — resume creation",
      resources: ["1 service token", "Access application", "Service Auth policy", "Tunnel"] };
    const call = vi.fn(async (_request: CloudflareSetupRequest) => stopped);
    render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      listenPort="47831" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
    await screen.findByText("Creation stopped before the endpoint was published.");
    expect(screen.getByText(/Created in Cloudflare so far: 1 service token, Access application, Service Auth policy, Tunnel\./)).toBeInTheDocument();
    expect(screen.getByText(/set up for 127\.0\.0\.1:47830; resuming moves it to 47831/)).toBeInTheDocument();
    // The button says what it does to the tunnel, not only the sentence above it.
    fireEvent.click(screen.getByRole("button", { name: "Resume and move tunnel to 47831" }));
    await waitFor(() => expect(call).toHaveBeenCalledWith(expect.objectContaining({ action: "provision", listenPort: 47831 })));
    fireEvent.click(screen.getByRole("button", { name: "Start over" }));
    await waitFor(() => expect(call).toHaveBeenCalledWith({ action: "remove" }));
  });

  it("moves a published tunnel to the listener's new port, and can remove the endpoint", async () => {
    const published: CloudflareSetupStatus = { ...connected, hostname: "federation.example.com", listenPort: 47830,
      tunnelId: "tunnel", phase: "Published", gate: "service-token" };
    const call = vi.fn(async (_request: CloudflareSetupRequest) => published);
    render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      listenPort="47831" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
    await screen.findByText("The tunnel points at a port the gateway no longer uses.");
    fireEvent.click(screen.getByRole("button", { name: "Move tunnel to port 47831" }));
    await waitFor(() => expect(call).toHaveBeenCalledWith({ action: "provision", hostname: "federation.example.com", listenPort: 47831, gate: "service-token" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove endpoint" }));
    await waitFor(() => expect(call).toHaveBeenCalledWith({ action: "remove" }));
  });

  it("does not offer to move a tunnel onto a listener it cannot reach", async () => {
    const published: CloudflareSetupStatus = { ...connected, hostname: "federation.example.com", listenPort: 47830,
      tunnelId: "tunnel", phase: "Published", gate: "service-token" };
    const call = vi.fn(async () => published);
    render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      listenHost="192.168.1.10" listenPort="47831" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
    await statusApplied(call);
    await screen.findByText("Cloudflare cannot reach a listener on 192.168.1.10.");
    expect(screen.getByRole("button", { name: "Move tunnel to port 47831" })).toBeDisabled();
  });

  it("does not warn about the tunnel port while it matches the listener", async () => {
    const published: CloudflareSetupStatus = { ...connected, hostname: "federation.example.com", listenPort: 47830,
      tunnelId: "tunnel", phase: "Published", gate: "service-token" };
    render(<CloudflareSetup api={{ configureFederationCloudflare: vi.fn(async () => published) } as DesktopApi}
      listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
    await screen.findByRole("button", { name: "Remove endpoint" });
    expect(screen.queryByText("The tunnel points at a port the gateway no longer uses.")).toBeNull();
  });

  const stage = (title: string) => screen.getByRole("heading", { name: title }).closest("section") as HTMLElement;

  it("shows a failure in the stage whose button was clicked, and names it on the section badge", async () => {
    const call = vi.fn(async (request: CloudflareSetupRequest) => {
      if (request.action === "provision") throw new Error("Error invoking remote method 'federation:cloudflare-setup': Error: An Access application already covers federation.example.com.");
      return connected;
    });
    render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
    await statusApplied(call);
    await screen.findByLabelText("Cloudflare public hostname");
    fireEvent.change(screen.getByLabelText("Cloudflare public hostname"), { target: { value: "federation.example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Create protected endpoint" }));
    // Beside the button in step 4, not a screen away at the foot of the section.
    const alert = await within(stage("Protected endpoint")).findByRole("alert");
    expect(alert).toHaveTextContent(/^An Access application already covers federation\.example\.com\.$/);
    expect(within(stage("Cloudflare account")).queryByRole("alert")).toBeNull();
    expect(screen.getByText("Create failed")).toBeInTheDocument();
  });

  it("shows a result in the stage that produced it", async () => {
    const call = vi.fn(async (request: CloudflareSetupRequest) => request.action === "save-draft"
      ? { ...connected, connected: false, message: "Draft saved." }
      : { ...connected, connected: false });
    render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
    await statusApplied(call);
    fireEvent.change(await screen.findByLabelText("Cloudflare account ID"), { target: { value: "a".repeat(32) } });
    // Save draft appears in steps 2 and 4; the one clicked answers.
    fireEvent.click(within(stage("Protected endpoint")).getByRole("button", { name: "Save draft" }));
    expect(await within(stage("Protected endpoint")).findByText("Draft saved.")).toBeInTheDocument();
    expect(within(stage("Cloudflare account")).queryByText("Draft saved.")).toBeNull();
  });

  it("puts the listener back when Create fails before recording anything", async () => {
    const writes: unknown[] = [];
    const call = vi.fn(async (request: CloudflareSetupRequest) => {
      if (request.action === "provision") throw new Error("The gateway is not listening on 127.0.0.1:47830: Port 47830 is already in use by another process.");
      return connected;
    });
    render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      listenPort="47830" listenHost="0.0.0.0" mode="client" onWriteConfig={async (patch) => { writes.push(patch); return true; }} onSettingsChanged={async () => {}} />);
    await statusApplied(call);
    await screen.findByLabelText("Cloudflare public hostname");
    fireEvent.change(screen.getByLabelText("Cloudflare public hostname"), { target: { value: "federation.example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Create protected endpoint" }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("The federation listener was put back as it was."));
    expect(writes).toEqual([
      { federation: { mode: "dual", listenHost: "0.0.0.0", listenPort: 47830 } },
      { federation: { mode: "client", listenHost: "0.0.0.0" } },
    ]);
  });

  it("keeps the listener when a failed Create already recorded resources on it", async () => {
    const writes: unknown[] = [];
    let current: CloudflareSetupStatus = connected;
    const call = vi.fn(async (request: CloudflareSetupRequest) => {
      if (request.action === "provision") {
        current = { ...connected, hostname: "federation.example.com", listenPort: 47830, resources: ["1 service token"] };
        throw new Error("Cloudflare refused the tunnel.");
      }
      return current;
    });
    render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      listenPort="47830" listenHost="0.0.0.0" mode="client" onWriteConfig={async (patch) => { writes.push(patch); return true; }} onSettingsChanged={async () => {}} />);
    await statusApplied(call);
    await screen.findByLabelText("Cloudflare public hostname");
    fireEvent.change(screen.getByLabelText("Cloudflare public hostname"), { target: { value: "federation.example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Create protected endpoint" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/^Cloudflare refused the tunnel\.$/);
    expect(writes).toHaveLength(1);
  });

  it("leads a connected client with its connection, and folds away the import steps", async () => {
    const call = vi.fn(async (_request: CloudflareSetupRequest) => ({ ...connected, zoneName: undefined, connected: false,
      clientConnection: { endpoint: "wss://federation.example.com", state: "connected" as const, gateway: "Mac mini / dev" } }));
    render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
    expect(await screen.findByRole("status", { name: "Cloudflare client connection" }))
      .toHaveTextContent("Federation is connected to Mac mini / dev through this endpoint.");
    expect(screen.getByText("Connect with a different setup file").closest("details")).not.toHaveAttribute("open");
  });

  it("says why a client is not connected", async () => {
    const detail = "Cloudflare Access refused this client's credential for federation.example.com. It may have been revoked or expired; ask the gateway's operator for a new client setup file.";
    const call = vi.fn(async (_request: CloudflareSetupRequest) => ({ ...connected, zoneName: undefined, connected: false,
      clientConnection: { endpoint: "wss://federation.example.com", state: "rejected" as const, detail } }));
    render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
    const connection = await screen.findByRole("status", { name: "Cloudflare client connection" });
    expect(connection).toHaveTextContent(`Federation is not connected. ${detail}`);
    expect(screen.getAllByText("Refused").length).toBeGreaterThan(0);
  });

  it("offers sign-in help during an import only once a browser sign-in is waiting", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      let pending = false;
      const call = vi.fn(async (request: CloudflareSetupRequest) => {
        if (request.action === "import-client") return new Promise<CloudflareSetupStatus>(() => undefined);
        return { ...connected, signInPending: pending || undefined };
      });
      render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
        listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
      fireEvent.click(await screen.findByRole("button", { name: "Connect this client" }));
      fireEvent.change(screen.getByLabelText("Cloudflare client import password"), { target: { value: "transfer-password" } });
      fireEvent.click(screen.getByRole("button", { name: "Open client setup file" }));
      await act(async () => { vi.advanceTimersByTime(1000); });
      // A service-token file never opens a browser; nothing to cancel.
      expect(screen.queryByRole("button", { name: "Open the sign-in page again" })).toBeNull();
      pending = true;
      await act(async () => { vi.advanceTimersByTime(1000); });
      expect(await screen.findByRole("button", { name: "Open the sign-in page again" })).toBeInTheDocument();
    } finally { vi.useRealTimers(); }
  });

  it("names a newer cloudflared release and how to update to it", async () => {
    const call = vi.fn(async (_request: CloudflareSetupRequest) => ({ ...connected, connectorRunning: true,
      connectorVersion: "2026.8.3", connectorUpdate: "2026.9.0" }));
    render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
    await screen.findByText("cloudflared 2026.9.0 is available.");
    expect(screen.getByText("PwrAgent is running cloudflared 2026.8.3.")).toBeInTheDocument();
    expect(screen.getByText(/keeps the old version until you disable and re-enable Cloudflare Access/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "How to update cloudflared" }));
    await waitFor(() => expect(call).toHaveBeenCalledWith({ action: "open-link", link: "cloudflared-update-docs" }));
  });

  it("says nothing about updates while the installed cloudflared is current", async () => {
    render(<CloudflareSetup api={{ configureFederationCloudflare: vi.fn(async () => ({ ...connected, connectorVersion: "2026.9.0" })) } as DesktopApi}
      listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
    await screen.findByText("cloudflared 2026.9.0 is installed. When enabled, PwrAgent starts it if no working external tunnel reaches this gateway.");
    expect(screen.queryByRole("button", { name: "How to update cloudflared" })).toBeNull();
  });

  it("inspects the endpoint's own Access application", async () => {
    const published: CloudflareSetupStatus = { ...connected, hostname: "federation.example.com", listenPort: 47830,
      tunnelId: "tunnel", phase: "Published", gate: "service-token" };
    const call = vi.fn(async (_request: CloudflareSetupRequest) => published);
    render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Access application" }));
    await waitFor(() => expect(call).toHaveBeenCalledWith({ action: "open-link", link: "dash-endpoint-application" }));
  });
});


describe("Cloudflare operation feedback", () => {
  it("releases a failed import without waiting for another status read", async () => {
    const call = vi.fn(async (request: CloudflareSetupRequest) => {
      if (request.action === "import-client") throw new Error("Sign-in endpoint unreachable");
      if (call.mock.calls.length > 1) return new Promise<CloudflareSetupStatus>(() => {});
      return connected;
    });
    render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
    await screen.findByLabelText("Cloudflare public hostname");
    fireEvent.click(screen.getByRole("button", { name: "Connect this client" }));
    fireEvent.change(screen.getByLabelText("Cloudflare client import password"), { target: { value: "transfer-password" } });
    fireEvent.click(screen.getByRole("button", { name: "Open client setup file" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Sign-in endpoint unreachable");
    expect(screen.getByRole("button", { name: "Open client setup file" })).toBeEnabled();
  });

  it("shows pending and saved allowlist feedback beside the action", async () => {
    const published = { ...connected, hostname: "federation.example.com", phase: "Published", gate: "oauth" as const, emails: ["one@example.com"] };
    let complete!: (status: CloudflareSetupStatus) => void;
    const call = vi.fn(async (request: CloudflareSetupRequest) => request.action === "set-emails"
      ? new Promise<CloudflareSetupStatus>((resolve) => { complete = resolve; }) : published);
    render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      listenPort="47830" listenHost="0.0.0.0" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
    fireEvent.change(await screen.findByLabelText("People who can sign in"), { target: { value: "one@example.com\ntwo@example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Update allowlist" }));
    const update = screen.getByRole("button", { name: "Update allowlist" });
    expect(update).toBeDisabled();
    expect(update).toHaveAttribute("aria-busy", "true");
    // Beside the action: the pending line shares the button's row.
    expect(update.parentElement).toHaveTextContent("Updating the Access policy…");
    await act(async () => complete({ ...published, emails: ["one@example.com", "two@example.com"], message: "Sign-in allowlist updated." }));
    expect(screen.getByText("Sign-in allowlist updated.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Update allowlist" })).toBeDisabled();
  });

  it("marks only the client row whose revoke is running", async () => {
    const published: CloudflareSetupStatus = {
      ...connected, gate: "service-token", hostname: "federation.example.com", phase: "Published",
      clients: [
        { id: "laptop", label: "Travel laptop", expiresAt: "2027-01-01T00:00:00Z", revoked: false },
        { id: "studio", label: "Studio Mac", expiresAt: "2027-01-01T00:00:00Z", revoked: false },
      ],
    };
    const call = vi.fn(async (request: CloudflareSetupRequest) => request.action === "revoke-client"
      ? new Promise<CloudflareSetupStatus>(() => {}) : published);
    render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
    const revokes = await screen.findAllByRole("button", { name: "Revoke service token" });
    fireEvent.click(revokes[0]);
    await waitFor(() => expect(revokes[0]).toHaveAttribute("aria-busy", "true"));
    expect(revokes[1]).not.toHaveAttribute("aria-busy");
    expect(screen.getAllByText("Revoking service token…")).toHaveLength(1);
    expect(screen.getByText("Travel laptop").closest(".cloudflare-setup__client")).toHaveTextContent("Revoking service token…");
  });

  it("marks only the Save draft that was clicked", async () => {
    const call = vi.fn(async (request: CloudflareSetupRequest) => request.action === "save-draft"
      ? new Promise<CloudflareSetupStatus>(() => {}) : { ...connected, connected: false });
    render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
    fireEvent.change(await screen.findByLabelText("Cloudflare public hostname"), { target: { value: "federation.example.com" } });
    const drafts = screen.getAllByRole("button", { name: "Save draft" });
    expect(drafts).toHaveLength(2);
    fireEvent.click(drafts[0]);
    await waitFor(() => expect(drafts[0]).toHaveAttribute("aria-busy", "true"));
    expect(drafts[1]).not.toHaveAttribute("aria-busy");
    expect(screen.getAllByText("Saving draft…")).toHaveLength(1);
  });
});


describe("Cloudflare listener address", () => {
  it("says nothing about a loopback listener", async () => {
    render(<CloudflareSetup api={{ configureFederationCloudflare: vi.fn(async () => connected) } as DesktopApi}
      listenPort="47830" listenHost="127.0.0.1" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
    await screen.findByLabelText("Cloudflare public hostname");
    expect(screen.queryByRole("button", { name: /^Listen on/ })).not.toBeInTheDocument();
  });

  it("offers loopback in step 4 when peers on the network can connect directly", async () => {
    const write = vi.fn(async () => true);
    const changed = vi.fn(async () => {});
    const call = vi.fn(async () => connected);
    render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      listenPort="47830" listenHost="0.0.0.0" mode="gateway" onWriteConfig={write} onSettingsChanged={changed} />);
    await statusApplied(call);
    fireEvent.change(await screen.findByLabelText("Cloudflare public hostname"), { target: { value: "federation.example.com" } });
    const notice = screen.getByText("Peers on your network can also connect directly.").closest(".cloudflare-setup__notice") as HTMLElement;
    // Beside the sentence that names the listener, not above the whole setup.
    expect(notice.closest(".automation-stage")).toHaveTextContent("Protected endpoint");
    expect(within(notice).queryByRole("button", { name: "Listen on 0.0.0.0" })).not.toBeInTheDocument();
    // 0.0.0.0 accepts loopback, so Create stays available.
    expect(screen.getByRole("button", { name: "Create protected endpoint" })).toBeEnabled();
    fireEvent.click(within(notice).getByRole("button", { name: "Listen on 127.0.0.1 only" }));
    await waitFor(() => expect(write).toHaveBeenCalledWith({ federation: { listenHost: "127.0.0.1" } }));
    expect(await screen.findByText("Listener address saved as 127.0.0.1.")).toBeInTheDocument();
    expect(changed).toHaveBeenCalled();
  });

  it("blocks Create on an address the tunnel cannot reach", async () => {
    const call = vi.fn(async () => connected);
    const write = vi.fn(async () => true);
    render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      listenPort="47830" listenHost="192.168.1.10" mode="gateway" onWriteConfig={write} onSettingsChanged={async () => {}} />);
    await statusApplied(call);
    fireEvent.change(await screen.findByLabelText("Cloudflare public hostname"), { target: { value: "federation.example.com" } });
    expect(screen.getByText("Cloudflare cannot reach a listener on 192.168.1.10.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create protected endpoint" })).toBeDisabled();
    expect(screen.getByText("Still needed: a listener on 127.0.0.1 or 0.0.0.0.")).toBeInTheDocument();
    expect(screen.queryByText(/Everything needed to create the endpoint is in place/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Listen on 0.0.0.0" }));
    await waitFor(() => expect(write).toHaveBeenCalledWith({ federation: { listenHost: "0.0.0.0" } }));
    expect(call).not.toHaveBeenCalledWith(expect.objectContaining({ action: "provision" }));
  });

  it("reports a failed listener save in step 4", async () => {
    render(<CloudflareSetup api={{ configureFederationCloudflare: vi.fn(async () => connected) } as DesktopApi}
      listenPort="47830" listenHost="0.0.0.0" onWriteConfig={async () => false} onSettingsChanged={async () => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Listen on 127.0.0.1 only" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The listener address could not be saved.");
    expect(alert.closest(".automation-stage")).toHaveTextContent("Protected endpoint");
  });
});


describe("Cloudflare partial-operation recovery", () => {
  const published: CloudflareSetupStatus = {
    ...connected, gate: "service-token", hostname: "federation.example.com", phase: "Published",
  };
  const issued: CloudflareSetupStatus = {
    ...published, clients: [{ id: "issued-token", label: "Travel laptop", expiresAt: "2027-01-01T00:00:00Z", revoked: false }],
  };

  it.each(["export-client", "remove"] as const)("refreshes persisted state after %s fails without holding controls", async (action) => {
    let refresh!: (status: CloudflareSetupStatus) => void;
    let failed = false;
    const call = vi.fn(async (request: CloudflareSetupRequest) => {
      if (request.action === action) {
        failed = true;
        throw new Error("Operation partially completed");
      }
      if (failed) return new Promise<CloudflareSetupStatus>((resolve) => { refresh = resolve; });
      return published;
    });
    render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
    await screen.findByLabelText("Cloudflare client name");
    fireEvent.change(screen.getByLabelText("Cloudflare client name"), { target: { value: "Travel laptop" } });
    fireEvent.change(screen.getByLabelText("Cloudflare client transfer password"), { target: { value: "long-enough-password" } });
    const button = action === "remove" ? "Remove endpoint" : "Issue & save client setup";
    fireEvent.click(screen.getByRole("button", { name: button }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Operation partially completed");
    expect(screen.getByRole("button", { name: button })).toBeEnabled();
    await act(async () => refresh(action === "remove" ? connected : issued));
    expect(screen.getByRole("alert")).toHaveTextContent("Operation partially completed");
    if (action === "remove") {
      expect(screen.queryByRole("button", { name: "Remove endpoint" })).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Create protected endpoint" })).toBeInTheDocument();
    } else {
      expect(screen.getByText("Travel laptop")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Revoke service token" })).toBeEnabled();
    }
  });

  it("discards a delayed recovery read after a newer action succeeds", async () => {
    let refresh!: (status: CloudflareSetupStatus) => void;
    let failed = false;
    const call = vi.fn(async (request: CloudflareSetupRequest) => {
      if (request.action === "remove") {
        if (failed) return connected;
        failed = true;
        throw new Error("Removal partially completed");
      }
      if (failed) return new Promise<CloudflareSetupStatus>((resolve) => { refresh = resolve; });
      return published;
    });
    render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Remove endpoint" }));
    await screen.findByRole("alert");
    fireEvent.click(screen.getByRole("button", { name: "Remove endpoint" }));
    await screen.findByRole("button", { name: "Create protected endpoint" });
    await act(async () => refresh(published));
    expect(screen.queryByRole("button", { name: "Remove endpoint" })).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  // The action fails, a second window updates the setup, and the next
  // poll reads it while the first window's recovery response is in flight.
  async function withDelayedRecovery(
    initial: CloudflareSetupStatus,
    next: CloudflareSetupStatus,
    action: "remove" | "validate",
    button: string,
    check: (poll: () => Promise<void>, finishRecovery: () => Promise<void>) => Promise<void>,
  ) {
    vi.useFakeTimers();
    const recovery = Promise.withResolvers<CloudflareSetupStatus>();
    let reads = 0;
    const call = async (request: CloudflareSetupRequest): Promise<CloudflareSetupStatus> => {
      if (request.action === action) throw new Error("Operation partially completed");
      if (++reads === 1) return initial;
      if (reads === 2) return recovery.promise;
      return next;
    };
    const view = render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
      listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
    try {
      await act(async () => {});
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: button })); });
      expect(reads).toBe(2);
      await check(async () => {
        await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
        expect(reads).toBe(3);
      }, async () => { await act(async () => recovery.resolve(initial)); });
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  }

  it("clears a removed hostname from the winning poll and preserves the next edit", async () => {
    const suggestedHostname = "next.example.com";
    await withDelayedRecovery(published, { ...connected, suggestedHostname }, "remove", "Remove endpoint", async (poll, finish) => {
      await poll();
      const name = screen.getByLabelText("Cloudflare public hostname");
      expect(name).toHaveValue(suggestedHostname);
      fireEvent.change(name, { target: { value: "custom.example.com" } });
      await finish();
      expect(screen.getByLabelText("Cloudflare public hostname")).toHaveValue("custom.example.com");
    });
  });

  it.each([false, true])("reconciles the allowlist from the winning poll with pending edits = %s", async edited => {
    const original: CloudflareSetupStatus = { ...published, gate: "oauth", gatewayListening: true,
      emails: ["first@example.com"] };
    const next = { ...original, emails: ["updated@example.com"] };
    await withDelayedRecovery(original, next, "validate", "Check now", async (poll, finish) => {
      const emails = screen.getByLabelText("People who can sign in");
      if (edited) fireEvent.change(emails, { target: { value: "draft@example.com" } });
      await poll();
      await finish();
      expect(emails).toHaveValue(edited ? "draft@example.com" : "updated@example.com");
    });
  });

  it("never restores an old gateway date when a recovery read finishes after a successful poll", async () => {
    const due: CloudflareSetupStatus = { ...published, gate: "oauth", gatewayListening: true,
      accessVerification: { missing: [], renewBy: "2020-01-01T00:00:00Z" } };
    const next = { ...due, accessVerification: { missing: [] } };
    await withDelayedRecovery(due, next, "validate", "Check and renew", async (poll, finish) => {
      await poll();
      expect(screen.queryByText(/saved expiry/i)).toBeNull();
      await finish();
      expect(screen.queryByText(/saved expiry/i)).toBeNull();
    });
  });
});

it("reconnects and opens the token template for the provisioned scope instead of a stale draft", async () => {
  const scope = { accountId: "a".repeat(32), zoneId: "b".repeat(32) };
  let current: CloudflareSetupStatus = { ...connected, connected: false, browserAuthorization: true,
    draft: { accountId: "c".repeat(32), zoneId: "d".repeat(32) } };
  const call = vi.fn(async (request: CloudflareSetupRequest): Promise<CloudflareSetupStatus> => {
    switch (request.action) {
      case "authorize-account": return current = { ...connected, ...scope, suggestedHostname: "lab.example.com" };
      case "plan-gateway": return { ...current, gatewayPlan: { hostname: request.hostname, emails: request.emails,
        reviewKey: "review", teamDomain: "team.cloudflareaccess.com", resources: [] } };
      case "provision": return current = { ...current, hostname: request.hostname, gate: "oauth", phase: "Published",
        emails: request.emails, admissionVerified: true };
      case "disconnect": return current = { ...current, connected: false };
      default: return current;
    }
  });
  render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
    listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
  await statusApplied(call);
  fireEvent.click(screen.getByText("Set up PwrAgent Connect"));
  const dialog = within(await screen.findByRole("dialog"));
  const click = async (name: string) => {
    await act(async () => { fireEvent.click(dialog.getByRole("button", { name })); });
  };
  await click("Sign in with Cloudflare");
  fireEvent.change(dialog.getByLabelText("Who can sign in"), { target: { value: "me@example.com" } });
  await click("Review changes");
  await click("Create in Cloudflare");
  await click("Continue to pairing");
  await click("Done");
  await act(async () => { fireEvent.click(screen.getByText("Disconnect account")); });
  await act(async () => { fireEvent.click(screen.getByText("Create user token")); });
  expect(call).toHaveBeenCalledWith({ action: "token-link", ...scope });
  fireEvent.change(screen.getByLabelText("Cloudflare setup API token"), { target: { value: "synthetic" } });
  await act(async () => { fireEvent.click(screen.getByText("Connect Cloudflare")); });
  expect(call).toHaveBeenCalledWith({ action: "connect", ...scope, token: "synthetic", gate: "oauth" });
});

it("checks the review before saving listener changes in a stale Settings window", async () => {
  const write = vi.fn(async () => true);
  const current = { ...connected, suggestedHostname: "lab.example.com" };
  const call = vi.fn(async (request: CloudflareSetupRequest) => {
    if (request.action === "plan-gateway") return { ...current, gatewayPlan: {
      hostname: request.hostname, emails: request.emails, teamDomain: "team.cloudflareaccess.com",
      reviewKey: "stale", resources: [],
    } };
    if (request.action === "check-gateway-review" || request.action === "provision") throw new Error("Review expired");
    return current;
  });
  render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
    listenPort="47830" onWriteConfig={write} onSettingsChanged={async () => {}} />);
  await statusApplied(call);
  fireEvent.click(screen.getByText("Set up PwrAgent Connect"));
  const dialog = within(await screen.findByRole("dialog"));
  fireEvent.change(dialog.getByLabelText("Who can sign in"), { target: { value: "me@example.com" } });
  fireEvent.click(dialog.getByRole("button", { name: "Review changes" }));
  fireEvent.click(await dialog.findByText("Create in Cloudflare"));
  await dialog.findByText(/Review expired/);
  expect(write).not.toHaveBeenCalled();
  expect(call.mock.calls.some(([request]) => request.action === "provision")).toBe(false);
});

it("reviews a browser-authorized domain without writes and gates pairing on live admission, including retry", async () => {
  const events: CloudflareSetupRequest[] = [];
  let checked = 0;
  let current: CloudflareSetupStatus = { ...connected, connected: false, browserAuthorization: true };
  const name = "phone.example.com";
  const call = async (request: CloudflareSetupRequest): Promise<CloudflareSetupStatus> => {
    events.push(request);
    switch (request.action) {
      case "authorize-account":
        return current = { ...current, zones: [{ key: "choice", account: "Team", name: "example.com" }] };
      case "select-zone":
        return current = { ...connected, suggestedHostname: name };
      case "plan-gateway":
        return { ...current, gatewayPlan: { hostname: request.hostname, emails: request.emails,
          teamDomain: "team.cloudflareaccess.com", reviewKey: "review", resources: ["A tunnel"] } };
      case "provision":
        return current = { ...current, gate: "oauth", hostname: request.hostname, phase: "Published", emails: request.emails,
          dnsCheckAfter: Date.now() + 120_000 };
      case "validate":
        checked++;
        return current = { ...current, dnsCheckAfter: undefined, admissionVerified: checked === 2,
          checks: [{ label: "WebSocket upgrade without sign-in", passed: checked === 2, detail: "Fixture" }] };
      default: return current;
    }
  };
  const write = vi.fn(async () => true);
  const pair = vi.fn();
  render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi} onPair={pair}
    listenPort="47830" onWriteConfig={write} onSettingsChanged={async () => {}} />);
  await waitFor(() => expect(screen.getByText("Set up PwrAgent Connect")).toBeEnabled());
  fireEvent.click(screen.getByText("Set up PwrAgent Connect"));
  const dialog = within(await screen.findByRole("dialog", { name: "Set up PwrAgent Connect" }));
  const click = async (label: string) => {
    const button = await dialog.findByRole("button", { name: label });
    await act(async () => { fireEvent.click(button); });
  };
  expect(dialog.queryByLabelText(/account ID|zone ID|API token/i)).toBeNull();
  await click("Sign in with Cloudflare");
  await click("example.com · Team");
  const input = await dialog.findByRole("textbox", { name: /Who can sign in/ });
  expect(input).toHaveValue("");
  fireEvent.change(input, { target: { value: "me@example.com" } });
  await click("Review changes");
  await dialog.findByText("A tunnel");
  expect(dialog.getByRole("button", { name: "Copy hostname" })).toBeEnabled();
  expect(write).not.toHaveBeenCalled();
  expect(events.map(request => request.action)).toEqual(["status", "authorize-account", "select-zone", "plan-gateway"]);
  vi.useFakeTimers();
  try {
    await act(async () => { fireEvent.click(dialog.getByRole("button", { name: "Create in Cloudflare" })); });
    expect(checked).toBe(0);
    expect(dialog.getByRole("timer")).toHaveTextContent("2:00");
    expect(dialog.getByRole("button", { name: "Copy hostname" })).toBeEnabled();
    expect(dialog.queryByText("Check again")).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(119_999); });
    expect(dialog.getByRole("timer")).toHaveTextContent("0:01");
    expect(checked).toBe(0);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(checked).toBe(1);
    expect(dialog.queryByRole("timer")).toBeNull();
  } finally {
    vi.useRealTimers();
  }
  await dialog.findByText("FAIL");
  expect(dialog.queryByText("Continue to pairing")).toBeNull();
  await click("Check again");
  await click("Continue to pairing");
  expect(dialog.getByRole("button", { name: "Copy hostname" })).toBeEnabled();
  await click("Pair iPhone");
  expect(pair).toHaveBeenCalledOnce();
  expect(events.filter(request => request.action === "provision")).toEqual([
    { action: "provision", gate: "oauth", emails: ["me@example.com"], hostname: name, listenPort: 47830,
      reviewedTeamDomain: "team.cloudflareaccess.com", reviewKey: "review" },
  ]);
});

it("offers the prefilled account template and accepts a single token when this build lacks a client", async () => {
  const events: CloudflareSetupRequest[] = [];
  const call = async (request: CloudflareSetupRequest) => {
    events.push(request);
    return { ...connected, connected: request.action === "connect" };
  };
  render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
    listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
  await waitFor(() => expect(screen.getByText("Set up PwrAgent Connect")).toBeEnabled());
  fireEvent.click(screen.getByText("Set up PwrAgent Connect"));
  const dialog = within(await screen.findByRole("dialog"));
  expect(dialog.queryByText("Sign in with Cloudflare")).toBeNull();
  fireEvent.click(dialog.getByText("Create account token in Cloudflare"));
  const token = dialog.getByLabelText("API token");
  await waitFor(() => expect(token).toBeEnabled());
  fireEvent.change(token, { target: { value: "synthetic" } });
  fireEvent.click(dialog.getByText("Connect Cloudflare"));
  await dialog.findByText("Review changes");
  expect(events.slice(1)).toEqual([
    { action: "account-token-link", gate: "oauth" },
    { action: "connect", gate: "oauth", accountId: "", zoneId: "", token: "synthetic" },
  ]);
});

it("shows a reconnect error even when an earlier provisioning run left progress behind", async () => {
  const call = async (request: CloudflareSetupRequest) => {
    if (request.action === "authorize-account") throw new Error("Sign-in expired");
    return { ...connected, connected: false, browserAuthorization: true, hostname: "saved.example.com",
      gate: "oauth", phase: "Creating", gatewayProgress: ["Creating the gateway credential"] };
  };
  render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
    listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
  fireEvent.click(await screen.findByText("Resume setup"));
  const dialog = within(await screen.findByRole("dialog"));
  fireEvent.click(dialog.getByText("Sign in with Cloudflare"));
  expect(await dialog.findByRole("alert")).toHaveTextContent("Sign-in expired");
});

it("resumes a saved gateway after restart and keeps pairing locked when the policy audit stops publication", async () => {
  let current: CloudflareSetupStatus = {
    ...connected, connected: false, hostname: "saved.example.com", gate: "oauth",
    phase: "Setup incomplete — resume creation", emails: ["original@example.com"],
  };
  const call = async (request: CloudflareSetupRequest) => {
    switch (request.action) {
      case "connect": return current = { ...current, connected: true };
      case "plan-gateway":
        return { ...current, gatewayPlan: { hostname: request.hostname, emails: request.emails,
          teamDomain: "team.cloudflareaccess.com", reviewKey: "review", resources: ["Reuse the saved tunnel"] } };
      case "provision":
        current = { ...current, checks: [{ label: "Policy audit", passed: false, detail: "Unexpected policy" }] };
        throw new Error("Policy audit failed");
      default: return current;
    }
  };
  render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
    listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
  fireEvent.click(await screen.findByText("Resume setup"));
  const dialog = within(await screen.findByRole("dialog"));
  fireEvent.change(dialog.getByLabelText("API token"), { target: { value: "synthetic" } });
  fireEvent.click(dialog.getByText("Connect Cloudflare"));
  expect(await dialog.findByLabelText("Gateway hostname")).toBeDisabled();
  expect(dialog.getByLabelText("Who can sign in")).toHaveValue("original@example.com");
  fireEvent.click(dialog.getByRole("button", { name: "Review changes" }));
  await dialog.findByText("Reuse the saved tunnel");
  fireEvent.click(dialog.getByText("Resume in Cloudflare"));
  await dialog.findByText("Unexpected policy");
  expect(dialog.getByText("Remove what was created…")).toBeEnabled();
  expect(dialog.queryByText("Continue to pairing")).toBeNull();
  fireEvent.click(dialog.getByRole("button", { name: "Review changes" }));
  expect(await dialog.findByText("Reuse the saved tunnel")).toBeInTheDocument();
});

it("visits only the next page of matches when paging through a filtered domain list", () => {
  let reads = 0;
  const zones = Array.from({ length: 24 }, (_, i) => ({
    key: String(i), account: "Example",
    get name() { reads++; return `sub${i}.example.com`; },
  }));
  render(<DomainChoice status={{ ...connected, zones }} run={vi.fn()} configure={undefined} />);
  fireEvent.change(screen.getByLabelText("Choose your Cloudflare domain"), { target: { value: "example" } });
  reads = 0;
  fireEvent.click(screen.getByText("Next domains"));
  expect(screen.getByText("sub8.example.com · Example")).toBeEnabled();
  expect(reads).toBe(8);
});

it("keeps domain choices reachable when refreshed results lose the current page", () => {
  const zones = Array.from({ length: 17 }, (_, i) => ({
    key: String(i), name: `sub${i}.example.com`, account: "Example",
  }));
  const picker = (count: number) => <DomainChoice status={{ ...connected, zones: zones.slice(0, count) }}
    run={vi.fn()} configure={undefined} />;
  const view = render(picker(17));
  fireEvent.click(screen.getByText("Next domains"));
  fireEvent.click(screen.getByText("Next domains"));
  view.rerender(picker(13));
  expect(screen.getByText("sub8.example.com · Example")).toBeEnabled();
  view.rerender(picker(2));
  expect(screen.getByText("sub0.example.com · Example")).toBeEnabled();
});

it("can select a parent domain beyond the first page of matching subdomains", async () => {
  const zones = Array.from({ length: 9 }, (_, index) => ({
    key: String(index), name: index === 8 ? "example.com" : "sub" + index + ".example.com", account: "Example",
  }));
  const configure = vi.fn(async (request: CloudflareSetupRequest) =>
    request.action === "select-zone" ? connected : { ...connected, connected: false, zones });
  render(<CloudflareSetup api={{ configureFederationCloudflare: configure } as DesktopApi}
    listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
  await waitFor(() => expect(screen.getByText("Set up PwrAgent Connect")).toBeEnabled());
  fireEvent.click(screen.getByText("Set up PwrAgent Connect"));
  const dialog = within(await screen.findByRole("dialog"));
  const search = dialog.getByLabelText("Choose your Cloudflare domain");
  fireEvent.change(search, { target: { value: "example.com" } });
  fireEvent.click(dialog.getByRole("button", { name: "Next domains" }));
  expect(dialog.getByText("example.com · Example")).toBeEnabled();
  fireEvent.change(search, { target: { value: "sub0" } });
  expect(dialog.getByText("sub0.example.com · Example")).toBeEnabled();
  fireEvent.change(search, { target: { value: "" } });
  fireEvent.click(dialog.getByRole("button", { name: "Next domains" }));
  fireEvent.click(dialog.getByText("example.com · Example"));
  await dialog.findByLabelText("Gateway hostname");
  expect(configure).toHaveBeenCalledWith({ action: "select-zone", key: "8" });
});

it("requires explicit gateway enablement before reviewing a new gateway on a disabled profile", async () => {
  let enabled = false;
  const configure = vi.fn(async (request: CloudflareSetupRequest) => {
    if (request.action === "set-gateway-enabled") enabled = request.enabled;
    return { ...connected, suggestedHostname: "test.example.com", gatewayEnabled: enabled };
  });
  const write = vi.fn(async () => true);
  render(<CloudflareSetup api={{ configureFederationCloudflare: configure } as DesktopApi}
    listenPort="47830" onWriteConfig={write} onSettingsChanged={async () => {}} />);
  await waitFor(() => expect(screen.getByText("Set up PwrAgent Connect")).toBeEnabled());
  fireEvent.click(screen.getByText("Set up PwrAgent Connect"));
  const dialog = within(await screen.findByRole("dialog"));
  fireEvent.change(dialog.getByLabelText("Who can sign in"), { target: { value: "me@example.com" } });
  const review = dialog.getByRole("button", { name: "Review changes" });
  expect(review).toBeDisabled();
  expect(configure.mock.calls.map(([r]) => r.action)).toEqual(["status"]);
  fireEvent.click(dialog.getByRole("button", { name: "Enable gateway" }));
  await waitFor(() => expect(review).toBeEnabled());
  expect(configure).toHaveBeenCalledWith({ action: "set-gateway-enabled", enabled: true });
  expect(write).not.toHaveBeenCalled();
});

it("keeps browser authorization primary on a saved gateway with Advanced open", async () => {
  const call = vi.fn(async () => ({
    ...connected, connected: false, browserAuthorization: true, gate: "oauth" as const,
    hostname: "studio.example.test", phase: "Published", gatewayEnabled: true,
  }));
  render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
    listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
  await statusApplied(call);
  const advanced = screen.getByText(/Advanced · authorization/).closest("details")!;
  advanced.open = true;
  expect(within(advanced).getByRole("button", { name: "Sign in with Cloudflare" })).toBeEnabled();
  expect(screen.getByLabelText("Cloudflare setup API token").closest("details")).not.toHaveAttribute("open");
  expect(screen.queryAllByText(/in step 2/i)).toHaveLength(0);
});

it("uses the Settings switch and standard copy icons for gateway details", async () => {
  const call = vi.fn(async () => ({ ...connected, hostname: "studio.example.test", phase: "Published" }));
  render(<CloudflareSetup api={{ configureFederationCloudflare: call } as DesktopApi}
    listenPort="47830" onWriteConfig={async () => true} onSettingsChanged={async () => {}} />);
  await statusApplied(call);
  expect(screen.getByRole("switch", { name: "Cloudflare Access for this gateway" })).toHaveClass("settings-switch");
  for (const name of ["Copy hostname", "Copy address"]) {
    const button = screen.getByRole("button", { name });
    expect(button.querySelector("svg")).toBeInTheDocument();
    expect(button).toHaveClass("tooltip-target");
    expect(button).toHaveAttribute("data-tooltip", name);
    expect(button).not.toHaveAttribute("title");
  }
});
