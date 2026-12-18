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
  buildHostPairAddresses,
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

    // The heading can render before the passive effect moves focus.
    await waitFor(() => {
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "Copy code" }),
      );
    });
    expect(
      screen.getByRole("heading", { name: "Type this code on the other computer" }),
    ).toBeTruthy();
    expect(settings.writeConfig).toHaveBeenCalledWith({
      federation: { mode: "gateway", listenHost: "0.0.0.0" },
    });
    expect(screen.getByLabelText("Pairing code K 7 M 9, P 4 X 2")).toBeTruthy();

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

  it.each([
    { name: "Access refused the upgrade", pending: true, other: false, active: false },
    { name: "the old gateway is still active", pending: false, other: true, active: true },
    { name: "the invite is still pending on an active transport", pending: true, other: false, active: true },
  ])("never claims enrollment from a local import when $name", async ({ pending, other, active }) => {
    const gatewayInstanceId = "pwr_11111111-1111-4111-8111-111111111111";
    const gatewayUrl = "wss://connect.example.com";
    const id = other ? "pwr_22222222-2222-4222-8222-222222222222" : gatewayInstanceId;
    const desktopApi: Partial<DesktopApi> = {
      importFederationInvite: vi.fn().mockResolvedValue({
        accepted: true, gatewayInstanceId, gatewayUrl, gatewayEndpoints: [gatewayUrl],
      }),
      readFederationHealth: vi.fn().mockResolvedValue({
        health: {
          clientEnrollment: { gatewayInstanceId: id, pendingInvite: pending },
          peers: active ? [{ id, status: "connected" }] : [],
          gatewayEndpoints: [active ? { url: gatewayUrl, state: "active" }
            : { url: gatewayUrl, state: "failed", lastError: "Unexpected server response: 401" }],
        },
      }),
    };
    const focusSection = vi.fn();
    render(
      <FederationPairJoinFlow settings={makeSettingsState({ mode: "disabled" })}
        desktopApi={desktopApi as DesktopApi} onClose={vi.fn()} fallbackConnectWaitMs={0} onFocusFederationSection={focusSection} />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Paste a full invite instead" }));
    fireEvent.change(screen.getByLabelText("Full invite"), {
      target: { value: "pwragent-federation:eyJ2ZXJzaW9uIjoxfQ" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Import invite" }));
    await screen.findByRole("button", { name: "Done" });
    expect(screen.queryAllByText(/Paired with|is enrolled|Code accepted|Connected to/i)).toHaveLength(0);
    expect(screen.getByRole("heading", { name: "Enrollment pending" })).toBeTruthy();
    if (!active) expect(screen.getByText(/Access sign-in/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: active ? "Open Connection" : "Open PwrAgent Connect" }));
    expect(focusSection).toHaveBeenCalledWith(active ? "connection" : "connect");
  });

  it("distinguishes an enrolled but disconnected gateway from a live full-invite connection", async () => {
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
          clientEnrollment: { gatewayInstanceId: gatewayId, pendingInvite: false },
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
          clientEnrollment: { gatewayInstanceId: gatewayId, pendingInvite: false },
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

    const authRequired = mapJoinClaimError({
      errorCode: "auth-required",
      hostName: "gateway.example.com",
      reason: "Sign in required.",
    });
    expect(authRequired.tone).toBe("warn");
    expect(authRequired.openFallback).toBe(true);
    expect(authRequired.message).toMatch(/Cloudflare Access/i);

    const withCf = buildHostPairAddresses({
      listenHost: "127.0.0.1",
      listenPort: 47830,
      cloudflarePublicUrl: "wss://gateway.example.com/custom-path",
    });
    expect(withCf).toEqual([
      {
        id: "cloudflare-access",
        address: "https://gateway.example.com/custom-path",
        routeLabel: "Cloudflare Access",
      },
    ]);
  });

  it("reports remote wrong-server note on Host step 2 and preserves user selection across Refresh after deep-link prefill", async () => {
    // 1. Host step 2 shows remote wrong-server explanation instead of generic firewall note.
    const hostSettings = makeSettingsState({ mode: "gateway", listenHost: "0.0.0.0" });
    const hostApi: Partial<DesktopApi> = {
      readFederationTailscaleStatus: vi.fn().mockResolvedValue({
        status: makeRunningTailscale(),
        advertisedEndpointsPreview: ["ws://100.64.0.9:47830"],
      }),
      readFederationHealth: vi.fn().mockResolvedValue({
        health: { mode: "gateway", role: "gateway", listenUrl: "ws://0.0.0.0:47830", peers: [] },
      }),
      readFederationPairing: vi.fn().mockResolvedValue({
        session: makeOpenSession({ code: "K7M4R9T2", formattedCode: "K7M4-R9T2" }),
      }),
      checkFederationRoutes: vi.fn().mockResolvedValue({
        checkedAt: new Date().toISOString(),
        results: [
          {
            kind: "direct-dns",
            url: "http://mac-studio.tail4f2a.ts.net:47830/",
            status: "verified",
            checkedAt: new Date().toISOString(),
            remoteConfirmation: {
              status: "wrong-server",
              peerId: "pwr_55555555-5555-4555-8555-555555555555",
              peerLabel: "Travel MacBook",
              checkedAt: new Date().toISOString(),
            },
          },
        ],
      }),
      onFederationPairingEvent: vi.fn(() => () => undefined),
    };

    const { unmount } = render(
      <FederationPairHostFlow
        settings={hostSettings}
        desktopApi={hostApi as DesktopApi}
        startAt="code"
        onClose={vi.fn()}
      />,
    );
    expect(
      await screen.findByText(/Something answered when Travel MacBook checked this route/i),
    ).toBeTruthy();
    expect(screen.queryByText(/Cloudflare Access/i)).toBeNull();
    unmount();

    // 2. Join flow Refresh after deep-link prefill does NOT clobber user's device choice.
    const joinSettings = makeSettingsState({ mode: "disabled" });
    const listCandidates = vi.fn().mockResolvedValue({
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
          hostName: "linux-builder",
          dnsName: "linux-builder.tail4f2a.ts.net",
          ipv4: "100.64.0.10",
          os: "linux",
          showingCode: false,
        },
      ],
      offlineCount: 0,
      tailnetName: "example.ts.net",
    });
    render(
      <FederationPairJoinFlow
        settings={joinSettings}
        desktopApi={{
          listFederationPairCandidates: listCandidates,
          readFederationHealth: vi.fn().mockResolvedValue({
            health: { mode: "disabled", role: "disabled", peers: [] },
          }),
          onFederationPairClaimProgress: vi.fn(() => () => undefined),
        } as DesktopApi}
        initialPrefill={{ host: "mac-studio.tail4f2a.ts.net", code: "K7M4-R9T2" }}
        onClose={vi.fn()}
      />,
    );
    const linuxRadio = await screen.findByRole("radio", { name: /linux-builder/i });
    fireEvent.click(linuxRadio);
    expect(linuxRadio.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => {
      expect(listCandidates).toHaveBeenCalledTimes(2);
    });
    expect(
      screen.getByRole("radio", { name: /linux-builder/i }).getAttribute("aria-checked"),
    ).toBe("true");
  });

  it("renders optional QR code encoding pwragent://pair URI and shows Verified remotely chip when peer confirms reachability", async () => {
    const settings = makeSettingsState({ mode: "gateway", listenHost: "0.0.0.0" });
    const session = makeOpenSession({ code: "K7M4R9T2", formattedCode: "K7M4-R9T2" });
    const copyTextMock = vi.fn().mockResolvedValue(undefined);
    const desktopApi: Partial<DesktopApi> = {
      readFederationTailscaleStatus: vi.fn().mockResolvedValue({
        status: makeRunningTailscale(),
        advertisedEndpointsPreview: ["ws://100.64.0.9:47830"],
      }),
      readFederationHealth: vi.fn().mockResolvedValue({
        health: { mode: "gateway", role: "gateway", listenUrl: "ws://0.0.0.0:47830", peers: [] },
      }),
      readFederationPairing: vi.fn().mockResolvedValue({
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
            remoteConfirmation: {
              status: "verified",
              peerId: "pwr_55555555-5555-4555-8555-555555555555",
              peerLabel: "Travel MacBook",
              checkedAt: new Date().toISOString(),
            },
          },
        ],
      }),
      copyText: copyTextMock,
      onFederationPairingEvent: vi.fn(() => () => undefined),
    };

    render(
      <FederationPairHostFlow
        settings={settings}
        desktopApi={desktopApi as DesktopApi}
        startAt="code"
        onClose={vi.fn()}
      />,
    );

    const qrToggle = await screen.findByRole("button", { name: "Show QR code" });
    expect(qrToggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByText("Verified remotely")).toBeTruthy();
    expect(screen.getByText(/Confirmed remotely from Travel MacBook/i)).toBeTruthy();

    fireEvent.click(qrToggle);
    expect(
      screen.getByRole("button", { name: "Hide QR code" }).getAttribute("aria-expanded"),
    ).toBe("true");
    const qrImg = screen.getByAltText(
      /QR code for pairing with mac-studio\.tail4f2a\.ts\.net/i,
    ) as HTMLImageElement;
    expect(qrImg.src.startsWith("data:image/svg+xml,")).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Copy link" }));
    await waitFor(() => {
      expect(copyTextMock).toHaveBeenCalledWith(
        "pwragent://pair?host=mac-studio.tail4f2a.ts.net&code=K7M4-R9T2",
      );
    });
  });

  it("prefills Join flow from a pwragent://pair deep link without auto-submitting until user clicks Connect", async () => {
    const settings = makeSettingsState({ mode: "disabled" });
    const claimFederationPairing = vi.fn().mockResolvedValue({
      ok: true,
      result: "connected",
      gatewayInstanceId: "pwr_11111111-1111-4111-8111-111111111111",
      gatewayLabel: "Mac Studio",
      permissionRole: "contained",
      endpoint: "ws://mac-studio.tail4f2a.ts.net:47830",
      helloReachedHost: true,
    });
    const desktopApi: Partial<DesktopApi> = {
      listFederationPairCandidates: vi.fn().mockResolvedValue({
        candidates: [
          {
            id: "ts-peer-0",
            hostName: "mac-studio",
            dnsName: "mac-studio.tail4f2a.ts.net",
            ipv4: "100.64.0.9",
            os: "macOS",
            showingCode: true,
          },
        ],
        offlineCount: 0,
        tailnetName: "example.ts.net",
      }),
      readFederationHealth: vi.fn().mockResolvedValue({
        health: { mode: "disabled", role: "disabled", peers: [] },
      }),
      claimFederationPairing,
      onFederationPairClaimProgress: vi.fn(() => () => undefined),
    };

    render(
      <FederationPairJoinFlow
        settings={settings}
        desktopApi={desktopApi as DesktopApi}
        initialPrefill={{
          host: "mac-studio.tail4f2a.ts.net",
          code: "K7M4-R9T2",
        }}
        onClose={vi.fn()}
      />,
    );

    expect(
      await screen.findByText(/Prefilled from a pairing link/i),
    ).toBeTruthy();
    const codeInput = screen.getByLabelText("Pairing code") as HTMLInputElement;
    expect(codeInput.value).toBe("K7M4-R9T2");
    // Must NEVER auto-submit without explicit user confirmation.
    expect(claimFederationPairing).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => {
      expect(claimFederationPairing).toHaveBeenCalledTimes(1);
    });
    expect(
      await screen.findByRole("heading", { name: "Connected to Mac Studio" }),
    ).toBeTruthy();
  });

  it("does not revert Host flow back to Step 1 if initial mount IPC resolves after the user clicks Start pairing", async () => {
    const settings = makeSettingsState({ mode: "disabled", listenHost: "127.0.0.1" });
    let resolveInitialTailscale!: (value: { status: FederationTailscaleStatus }) => void;
    const initialTailscalePromise = new Promise<{ status: FederationTailscaleStatus }>(
      (resolve) => {
        resolveInitialTailscale = resolve;
      },
    );
    const readFederationTailscaleStatus = vi
      .fn()
      .mockReturnValueOnce(initialTailscalePromise)
      .mockResolvedValue({
        status: makeRunningTailscale({ serve: { state: "off", funnel: false } }),
      });

    const session: FederationPairingSessionSnapshot = {
      id: "pair-race-1",
      code: "K7M9P4X2",
      formattedCode: "K7M9-P4X2",
      permissionRole: "contained",
      state: "open",
      createdAt: Date.now(),
      expiresAt: Date.now() + 300_000,
      attemptsLeft: 5,
    };

    const desktopApi: Partial<DesktopApi> = {
      readFederationTailscaleStatus,
      readFederationHealth: vi.fn().mockResolvedValue({
        health: {
          mode: "gateway",
          listenUrl: "ws://0.0.0.0:47830",
          peers: [],
        },
      }),
      readFederationPairing: vi.fn().mockResolvedValue({ session: null }),
      configureFederationCloudflare: vi.fn().mockResolvedValue({
        connected: false,
        connectorRunning: false,
        connectorInstalled: false,
        clients: [],
      }),
      startFederationPairing: vi.fn().mockResolvedValue({
        session,
        fullInvite: "pwragent-invite://v1/race",
      }),
      checkFederationRoutes: vi.fn().mockResolvedValue({
        checkedAt: new Date().toISOString(),
        results: [],
      }),
      onFederationPairingEvent: vi.fn(() => () => undefined),
    };

    render(
      <FederationPairHostFlow
        settings={settings}
        desktopApi={desktopApi as DesktopApi}
        onClose={vi.fn()}
      />,
    );

    // Click Start pairing immediately while the initial mount tailscale read is still pending.
    fireEvent.click(screen.getByRole("button", { name: "Start pairing" }));
    expect(
      await screen.findByRole("heading", { name: "Type this code on the other computer" }),
    ).toBeTruthy();

    // Now the slow initial mount probe finally resolves.
    act(() => {
      resolveInitialTailscale({
        status: makeRunningTailscale({ serve: { state: "off", funnel: false } }),
      });
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Must remain on Step 2 ("Type this code on the other computer"), never reverted to Step 1.
    expect(
      screen.getByRole("heading", { name: "Type this code on the other computer" }),
    ).toBeTruthy();
  });

  it("preserves user focus and selection when Refresh resolves after the user selects a device", async () => {
    const settings = makeSettingsState({ mode: "disabled" });
    let resolveRefresh!: (value: unknown) => void;
    const listFederationPairCandidates = vi
      .fn()
      .mockResolvedValueOnce({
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
            hostName: "work-mini",
            dnsName: "work-mini.tail4f2a.ts.net",
            ipv4: "100.64.0.10",
            os: "macOS",
            showingCode: false,
          },
        ],
        offlineCount: 0,
        tailnetName: "example.ts.net",
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRefresh = resolve;
          }),
      );

    const desktopApi: Partial<DesktopApi> = {
      listFederationPairCandidates,
      readFederationHealth: vi.fn().mockResolvedValue({
        health: { mode: "disabled", role: "disabled", peers: [] },
      }),
      onFederationPairClaimProgress: vi.fn(() => () => undefined),
    };

    render(
      <FederationPairJoinFlow
        settings={settings}
        desktopApi={desktopApi as DesktopApi}
        onClose={vi.fn()}
      />,
    );

    const workMiniRadio = await screen.findByRole("radio", { name: /work-mini/i });
    fireEvent.click(workMiniRadio);
    expect(workMiniRadio.getAttribute("aria-checked")).toBe("true");

    // Trigger Refresh, then move focus to Cancel (stays mounted/enabled during
    // loading) so any erroneous post-refresh rAF focus steal to codeInput or the
    // first radio is caught.
    const refreshBtn = screen.getByRole("button", { name: "Refresh" });
    fireEvent.click(refreshBtn);
    const cancelBtn = screen.getByRole("button", { name: "Cancel" });
    cancelBtn.focus();
    expect(document.activeElement).toBe(cancelBtn);

    await act(async () => {
      resolveRefresh({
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
            hostName: "work-mini",
            dnsName: "work-mini.tail4f2a.ts.net",
            ipv4: "100.64.0.10",
            os: "macOS",
            showingCode: true,
          },
        ],
        offlineCount: 0,
        tailnetName: "example.ts.net",
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    // Wait a frame so any erroneous rAF focus steal (React 18 batched updater bug
    // or uncanceled initial-load rAF) would execute.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(document.activeElement).toBe(cancelBtn);
    expect(
      screen.getByRole("radio", { name: /work-mini/i }).getAttribute("aria-checked"),
    ).toBe("true");
  });
});
