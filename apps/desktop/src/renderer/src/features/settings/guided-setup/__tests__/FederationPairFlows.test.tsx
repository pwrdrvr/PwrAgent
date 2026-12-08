// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  FederationPairingEvent,
  FederationPairingSessionSnapshot,
  FederationTailscaleStatus,
} from "@pwragent/shared/contracts/federation";
import type { DesktopSettingsSnapshot } from "@pwragent/shared/contracts/settings";
import type { DesktopApi } from "../../../../lib/desktop-api";
import type { DesktopSettingsState } from "../../useDesktopSettings";
import { FederationPairHostFlow } from "../FederationPairHostFlow";
import { FederationPairJoinFlow } from "../FederationPairJoinFlow";
import {
  formatCoarsePairingRemaining,
  mapJoinClaimError,
} from "../federation-pair-flow";

function makeSettingsState(
  overrides: {
    mode?: "disabled" | "gateway" | "client" | "dual";
    listenHost?: string;
    listenPort?: number;
  } = {},
): DesktopSettingsState {
  const snapshot = {
    federation: {
      mode: { value: overrides.mode ?? "disabled", source: "default" },
      listenHost: { value: overrides.listenHost ?? "127.0.0.1", source: "default" },
      listenPort: { value: overrides.listenPort ?? 47830, source: "default" },
      publicUrl: { value: "", source: "default" },
      gatewayEndpoints: { value: [], source: "default" },
      advertisedEndpoints: { value: [], source: "default" },
      cloudflareEndpoint: { value: "", source: "default" },
    },
  } as unknown as DesktopSettingsSnapshot;

  return {
    composerImplementation: "tiptap-wysiwyg-markdown-chips",
    loading: false,
    saving: false,
    snapshot,
    clearSecret: vi.fn().mockResolvedValue(true),
    refresh: vi.fn().mockResolvedValue(undefined),
    replaceSecret: vi.fn().mockResolvedValue(true),
    writeConfig: vi.fn().mockResolvedValue(true),
    writeConfigWithSnapshot: vi.fn().mockResolvedValue(snapshot),
  };
}

function makeRunningTailscale(
  overrides: Partial<FederationTailscaleStatus> = {},
): FederationTailscaleStatus {
  return {
    installed: true,
    connected: true,
    version: "1.96.4",
    deviceState: "running",
    platform: "darwin",
    dnsName: "mac-studio.tail4f2a.ts.net",
    hostName: "mac-studio",
    tailnetName: "example-tailnet",
    magicDnsSuffix: "tail4f2a.ts.net",
    tailnetIPv4: "100.64.0.9",
    addressSource: "cli",
    magicDnsEnabled: true,
    httpsCertificatesEnabled: true,
    serveConfigured: false,
    funnelConfigured: false,
    serve: { state: "off", funnel: false },
    ...overrides,
  };
}

function makeOpenSession(
  overrides: Partial<FederationPairingSessionSnapshot> = {},
): FederationPairingSessionSnapshot {
  return {
    id: "pair-1",
    code: "K7M9P4X2",
    formattedCode: "K7M9-P4X2",
    permissionRole: "contained",
    createdAt: Date.now(),
    expiresAt: Date.now() + 300_000,
    attemptsLeft: 5,
    state: "open",
    ...overrides,
  };
}

describe("FederationPairHostFlow & FederationPairJoinFlow", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("clean host pairs in 2 actions (Start pairing -> code step -> live enrolled transition to Connected)", async () => {
    let pairingEventHandler: ((event: FederationPairingEvent) => void) | undefined;
    const settings = makeSettingsState({ mode: "disabled" });
    const session = makeOpenSession();
    const onClose = vi.fn();
    const onFocusPairingSection = vi.fn();

    const desktopApi: Partial<DesktopApi> = {
      readFederationTailscaleStatus: vi.fn().mockResolvedValue({
        status: makeRunningTailscale(),
        advertisedEndpointsPreview: ["ws://100.64.0.9:47830", "ws://192.168.1.42:47830"],
      }),
      readFederationHealth: vi.fn().mockResolvedValue({
        health: {
          mode: "gateway",
          role: "gateway",
          listenUrl: "ws://0.0.0.0:47830",
          peers: [],
        },
      }),
      readFederationPairing: vi.fn().mockResolvedValue({ session: null }),
      startFederationPairing: vi.fn().mockResolvedValue({
        session,
        fullInvite: "pwragent-federation:eyJ2ZXJzaW9uIjoxfQ",
      }),
      checkFederationRoutes: vi.fn().mockResolvedValue({
        checkedAt: new Date().toISOString(),
        results: [
          {
            kind: "direct-dns",
            url: "http://mac-studio.tail4f2a.ts.net:47830/",
            status: "verified",
            checkedAt: new Date().toISOString(),
          },
        ],
      }),
      onFederationPairingEvent: vi.fn((cb) => {
        pairingEventHandler = cb;
        return () => undefined;
      }),
    };

    render(
      <FederationPairHostFlow
        settings={settings}
        desktopApi={desktopApi as DesktopApi}
        onClose={onClose}
        onFocusPairingSection={onFocusPairingSection}
      />,
    );

    expect(
      screen.getByRole("heading", { name: "Let another computer connect to this one" }),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Start pairing" }));

    await waitFor(() => {
      expect(
        screen.getByRole("heading", { name: "Type this code on the other computer" }),
      ).toBeTruthy();
    });
    expect(settings.writeConfig).toHaveBeenCalledWith({
      federation: { mode: "gateway", listenHost: "0.0.0.0" },
    });
    expect(screen.getByLabelText("Pairing code K 7 M 9, P 4 X 2")).toBeTruthy();
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Copy code" }),
    );

    // Emit live enrolled event from main.
    const enrolledSession: FederationPairingSessionSnapshot = {
      ...session,
      state: "enrolled",
      enrolledPeer: {
        peerId: "pwr_22222222-2222-4222-8222-222222222222",
        label: "MacBook Pro",
        permissionRole: "contained",
        remoteAddress: "100.64.0.15:54321",
      },
    };
    act(() => {
      pairingEventHandler?.({
        kind: "enrolled",
        session: enrolledSession,
        peer: enrolledSession.enrolledPeer!,
      });
    });

    await waitFor(() => {
      expect(
        screen.getByRole("heading", { name: "MacBook Pro is connected" }),
      ).toBeTruthy();
    });
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Done" }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(onClose).toHaveBeenCalled();
    expect(onFocusPairingSection).toHaveBeenCalled();
  });

  it("keeps unavailable Serve card focusable with aria-disabled and moves focus to its reason when activated", async () => {
    const settings = makeSettingsState({ mode: "disabled" });
    const desktopApi: Partial<DesktopApi> = {
      readFederationTailscaleStatus: vi.fn().mockResolvedValue({
        status: makeRunningTailscale({
          deviceState: "cli-blocked",
          connected: false,
          platform: "darwin",
        }),
      }),
      readFederationHealth: vi.fn().mockResolvedValue({
        health: { mode: "disabled", role: "disabled", peers: [] },
      }),
      readFederationPairing: vi.fn().mockResolvedValue({ session: null }),
    };

    render(
      <FederationPairHostFlow
        settings={settings}
        desktopApi={desktopApi as DesktopApi}
        onClose={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(
        screen.getByText(/Needs Tailscale's command line, which macOS is blocking/),
      ).toBeTruthy();
    });

    const serveRadio = screen.getByRole("radio", { name: /Tailscale Serve/i });
    expect(serveRadio.getAttribute("aria-disabled")).toBe("true");
    expect((serveRadio as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(serveRadio);
    expect(serveRadio.getAttribute("aria-checked")).toBe("false");
    expect(document.activeElement?.textContent).toContain(
      "Needs Tailscale's command line",
    );
  });

  it("join flow auto-selects a single showingCode device, validates missing fields, handles wrong-code select, and routes pasted full invites to fallback", async () => {
    const settings = makeSettingsState({ mode: "disabled" });
    const claimFederationPairing = vi.fn().mockResolvedValue({
      ok: false,
      errorCode: "wrong-code",
      attemptsLeft: 4,
      hostDisplay: "mac-studio",
    });

    const desktopApi: Partial<DesktopApi> = {
      listFederationPairCandidates: vi.fn().mockResolvedValue({
        tailnetName: "example-tailnet",
        offlineCount: 2,
        candidates: [
          {
            id: "ts-peer-0",
            hostName: "mac-studio",
            dnsName: "mac-studio.tail4f2a.ts.net",
            ipv4: "100.64.0.9",
            os: "macOS",
            showingCode: true,
          },
          {
            id: "ts-peer-1",
            hostName: "linux-box",
            dnsName: "linux-box.tail4f2a.ts.net",
            ipv4: "100.64.0.10",
            os: "linux",
            showingCode: false,
          },
        ],
      }),
      readFederationHealth: vi.fn().mockResolvedValue({
        health: { mode: "disabled", role: "disabled", peers: [] },
      }),
      claimFederationPairing,
      importFederationInvite: vi.fn().mockResolvedValue({
        accepted: true,
        gatewayInstanceId: "pwr_11111111-1111-4111-8111-111111111111",
        gatewayUrl: "ws://100.64.0.9:47830",
        gatewayEndpoints: ["ws://100.64.0.9:47830"],
      }),
    };

    render(
      <FederationPairJoinFlow
        settings={settings}
        desktopApi={desktopApi as DesktopApi}
        onClose={vi.fn()}
      />,
    );

    // Exactly one device showing a code -> preselected!
    await waitFor(() => {
      const studioRadio = screen.getByRole("radio", { name: /mac-studio/i });
      expect(studioRadio.getAttribute("aria-checked")).toBe("true");
    });

    // Connect is never disabled; pressing without code shows inline alert & focuses code input.
    const connectBtn = screen.getByRole("button", { name: "Connect" });
    expect((connectBtn as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(connectBtn);
    expect(
      screen.getByText("Enter the 8-character code shown on the other computer."),
    ).toBeTruthy();

    const codeInput = screen.getByLabelText("Pairing code") as HTMLInputElement;
    expect(document.activeElement).toBe(codeInput);
    expect(codeInput.hasAttribute("maxlength")).toBe(false);

    // Spaced >12-char pastes normalize cleanly without truncation.
    fireEvent.change(codeInput, { target: { value: "  K 7 M 9 - P 4 X 2  " } });
    expect(codeInput.value).toBe("K7M9-P4X2");

    // Entering ambiguous '0' warns and drops it.
    fireEvent.change(codeInput, { target: { value: "k70m9p4x2" } });
    expect(codeInput.value).toBe("K7M9-P4X2");
    expect(
      screen.getByText(/Codes don't use 0, 1, I or O/),
    ).toBeTruthy();

    // Submitting wrong code returns to input with value kept and attempts left shown.
    fireEvent.click(connectBtn);
    await waitFor(() => {
      expect(screen.getByText(/That code didn't match\. 4 tries left\./)).toBeTruthy();
    });
    const codeInputAfterError = screen.getByLabelText("Pairing code") as HTMLInputElement;
    expect(codeInputAfterError.value).toBe("K7M9-P4X2");

    // Pasting a full invite switches to the fallback disclosure and clears code input.
    fireEvent.change(codeInputAfterError, {
      target: { value: "pwragent-federation:eyJ2ZXJzaW9uIjoxfQ" },
    });
    expect(codeInputAfterError.value).toBe("");
    const fullInviteArea = screen.getByLabelText("Full invite") as HTMLTextAreaElement;
    expect(fullInviteArea.value).toBe("pwragent-federation:eyJ2ZXJzaW9uIjoxfQ");
    expect(screen.getByRole("button", { name: "Import invite" })).toBeTruthy();
  });

  it("full-invite fallback polls health to report paired-not-connected on failure and real label/role on active connection", async () => {
    const gatewayId = "pwr_11111111-1111-4111-8111-111111111111";

    // Case 1: WebSocket stays failed -> reports paired-not-connected, not Connected/Contained.
    const settings1 = makeSettingsState({ mode: "disabled" });
    const desktopApi1: Partial<DesktopApi> = {
      listFederationPairCandidates: vi.fn().mockResolvedValue({
        tailscaleReadable: false,
        candidates: [],
        offlineCount: 0,
        unavailable: { deviceState: "not-installed" },
      }),
      readFederationHealth: vi.fn().mockResolvedValue({
        health: {
          enabled: true,
          role: "client",
          status: "connecting",
          peers: [],
          gatewayEndpoints: [
            {
              url: "ws://100.64.0.9:47830",
              state: "failed",
              lastError: "Connection refused",
            },
          ],
        },
      }),
      importFederationInvite: vi.fn().mockResolvedValue({
        accepted: true,
        gatewayInstanceId: gatewayId,
        gatewayUrl: "ws://100.64.0.9:47830",
        gatewayEndpoints: ["ws://100.64.0.9:47830"],
      }),
    };

    const { unmount } = render(
      <FederationPairJoinFlow
        settings={settings1}
        desktopApi={desktopApi1 as DesktopApi}
        fallbackConnectWaitMs={30}
        fallbackConnectPollMs={10}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Paste a full invite instead" }));
    fireEvent.change(screen.getByLabelText("Full invite"), {
      target: { value: "pwragent-federation:eyJ2ZXJzaW9uIjoxfQ" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Import invite" }));

    await waitFor(() => {
      expect(
        screen.getByRole("heading", { name: `Paired with ${gatewayId}, not connected yet` }),
      ).toBeTruthy();
    });
    expect(screen.getByText("Invite imported")).toBeTruthy();
    expect(screen.queryByText(/set this computer's access to Contained/i)).toBeNull();
    unmount();

    // Case 2: WebSocket becomes active -> reports resolved gateway label and real "Full" access.
    const settings2 = makeSettingsState({ mode: "disabled" });
    const desktopApi2: Partial<DesktopApi> = {
      listFederationPairCandidates: vi.fn().mockResolvedValue({
        tailscaleReadable: false,
        candidates: [],
        offlineCount: 0,
        unavailable: { deviceState: "not-installed" },
      }),
      readFederationHealth: vi.fn().mockResolvedValue({
        health: {
          enabled: true,
          role: "client",
          status: "connected",
          memberContainment: {
            configuredRole: "full",
            gatewayAssignedRole: "full",
            effectiveRole: "full",
          },
          peers: [
            {
              id: gatewayId,
              label: "Studio Mac",
              role: "gateway",
              status: "connected",
              capabilities: ["thread_navigation"],
              permissionRole: "full",
            },
          ],
          gatewayEndpoints: [{ url: "ws://100.64.0.9:47830", state: "active" }],
        },
      }),
      importFederationInvite: vi.fn().mockResolvedValue({
        accepted: true,
        gatewayInstanceId: gatewayId,
        gatewayUrl: "ws://100.64.0.9:47830",
        gatewayEndpoints: ["ws://100.64.0.9:47830"],
      }),
    };

    render(
      <FederationPairJoinFlow
        settings={settings2}
        desktopApi={desktopApi2 as DesktopApi}
        fallbackConnectWaitMs={30}
        fallbackConnectPollMs={10}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Paste a full invite instead" }));
    fireEvent.change(screen.getByLabelText("Full invite"), {
      target: { value: "pwragent-federation:eyJ2ZXJzaW9uIjoxfQ" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Import invite" }));

    await waitFor(() => {
      expect(
        screen.getByRole("heading", { name: "Connected to Studio Mac" }),
      ).toBeTruthy();
    });
    expect(screen.getByText(/Studio Mac set this computer's access to/i)).toBeTruthy();
    expect(screen.getByText("Full access")).toBeTruthy();
  });

  it("maps rate-limited errors to retryable guidance and formats coarse Settings pairing countdowns", () => {
    const rateLimited = mapJoinClaimError({
      errorCode: "rate-limited",
      hostName: "mac-studio",
    });
    expect(rateLimited.tone).toBe("warn");
    expect(rateLimited.message).toMatch(/Too many pairing attempts right now on mac-studio/i);
    expect(rateLimited.focusTarget).toBe("connect");

    expect(formatCoarsePairingRemaining(287_000)).toBe("~5 min left");
    expect(formatCoarsePairingRemaining(61_000)).toBe("~2 min left");
    expect(formatCoarsePairingRemaining(45_000)).toBe("< 1 min left");
    expect(formatCoarsePairingRemaining(25_000)).toBe("< 30 s left");
    expect(formatCoarsePairingRemaining(0)).toBe("Expired");
  });
});
