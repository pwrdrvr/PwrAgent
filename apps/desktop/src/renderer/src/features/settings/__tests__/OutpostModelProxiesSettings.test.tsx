// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopSettingsSnapshot } from "@pwragent/shared/contracts/settings";
import type { FederationPeerSummary } from "@pwragent/shared/contracts/federation";
import { chooseSelectOption } from "../../../test/select";
import { OutpostModelProxiesSettings } from "../OutpostModelProxiesSettings";

afterEach(() => {
  cleanup();
});

const PEER_ID = "4f9b407d-2bb9-4893-9b98-28b88952a3de";

function makeSnapshot(overrides?: Partial<DesktopSettingsSnapshot["federation"]>): DesktopSettingsSnapshot {
  return {
    secretStorage: { available: true, backend: "safeStorage", encrypted: true },
    apiKeys: {
      keys: [
        {
          id: "ak_refuseless_1234",
          provider: "custom",
          name: "Refuseless Key",
          fingerprint: "sk-r…9999",
          valueSha256Prefix: "01234567",
          baseUrl: "https://api.refuseless.invalid/v1",
          allowedFeatures: ["outpost_model_proxy"],
          createdAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-01T00:00:00.000Z",
          secretStored: true,
          boundFeatures: [],
        },
      ],
      legacySlots: {
        audioTranscription: false,
        openaiDecisions: false,
        decisionJev: false,
        decisionLocal: false,
        researchMathos: false,
        codexModelProviderIds: [],
      },
    },
    federation: {
      mode: { value: "gateway", source: "config" },
      protocolMode: { value: "legacy", source: "default" },
      memberRole: { value: "full", source: "default" },
      instanceLabel: { value: "Host Mac", source: "config" },
      instanceNotes: { value: "", source: "default" },
      listenHost: { value: "127.0.0.1", source: "default" },
      listenPort: { value: 47830, source: "default" },
      compressionEnabled: { value: true, source: "default" },
      resourceCheckoutsEnabled: { value: true, source: "default" },
      allowRemoteShells: { value: true, source: "default" },
      sharePhoneCapacity: { value: false, source: "default" },
      sharePhoneConnection: { value: false, source: "default" },
      allowPortForwarding: { value: false, source: "default" },
      allowFilePush: { value: false, source: "default" },
      allowFilePull: { value: false, source: "default" },
      allowFilePullOutsideThreadDirectories: { value: false, source: "default" },
      filePushDirectory: { value: "", source: "default" },
      publicUrl: { value: "", source: "default" },
      gatewayUrl: { value: "", source: "default" },
      gatewayEndpoints: { value: [], source: "default" },
      advertisedEndpoints: { value: [], source: "default" },
      cloudflareEndpoint: { value: "", source: "default" },
      cloudflareMtlsEnabled: { value: false, source: "default" },
      cloudflareAccessServiceAuthEnabled: { value: false, source: "default" },
      cloudflareAccessOAuthEnabled: { value: false, source: "default" },
      instancePrivateKey: { configured: true, source: "keychain", writable: true },
      noiseStaticPrivateKey: { configured: true, source: "keychain", writable: true },
      cloudflareClientCertificate: { configured: false, source: "unset", writable: true },
      cloudflareClientPrivateKey: { configured: false, source: "unset", writable: true },
      cloudflareAccessClientId: { configured: false, source: "unset", writable: true },
      cloudflareAccessClientSecret: { configured: false, source: "unset", writable: true },
      ...overrides,
    },
  } as unknown as DesktopSettingsSnapshot;
}

const PEERS: FederationPeerSummary[] = [
  {
    id: PEER_ID,
    label: "Docker Research Outpost",
    role: "client",
    permissionRole: "contained",
    status: "connected",
    capabilities: ["thread_navigation", "thread_detail", "turn_control"],
    host: {
      outpost: {
        kind: "outpost",
        role: "remote_agent",
        persistence: "disk_only",
        retainUntil: null,
        threadStorage: "owner",
      },
    },
    canRevoke: true,
  },
];

describe("OutpostModelProxiesSettings", () => {
  it("saves both grants and a provider reference without copying credentials or requesting a snippet", async () => {
    const snapshot = makeSnapshot();
    snapshot.models = { codex: { providers: [
      { id: "shared", name: "Shared", baseUrl: "https://example.org/v1", hasApiKey: true },
    ] } } as DesktopSettingsSnapshot["models"];
    const save = vi.fn().mockResolvedValue(true);
    const generate = vi.fn();
    render(<OutpostModelProxiesSettings
      snapshot={snapshot}
      peers={[
        { ...PEERS[0]!, id: "relay", label: "Sibling Outpost", canRevoke: false },
        ...PEERS,
        { ...PEERS[0]!, id: "second", label: "Other Outpost", status: "disconnected" },
      ]}
      desktopApi={{ setOutpostModelProxyPlaceholder: generate }}
      saving={false}
      onWriteConfig={save}
      onSettingsChanged={vi.fn()}
    />);
    fireEvent.click(screen.getByRole("button", { name: "Add Outpost proxy" }));
    chooseSelectOption(screen.getByRole("combobox", { name: "Codex provider" }), /Shared/);
    expect(screen.queryByRole("switch", { name: /Sibling Outpost/ })).toBeNull();
    fireEvent.click(screen.getByRole("switch", { name: /Other Outpost/ }));
    fireEvent.click(screen.getByRole("button", { name: "Save proxy" }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]![0].federation.outpostModelProxies).toMatchObject([
      { authorizedPeerId: PEER_ID, additionalPeerIds: ["second"], codexProviderId: "shared" },
    ]);
    expect(JSON.stringify(save.mock.calls)).not.toContain("example.org");
    expect(generate).not.toHaveBeenCalled();
  });

  it("surfaces actionable degraded errors and triggers Retry listeners", async () => {
    const reconcile = vi.fn().mockResolvedValue({
      proxies: [
        {
          id: "refuseless",
          name: "Refuseless",
          authorizedPeerId: PEER_ID,
          authorizedPeerLabel: "Docker Research Outpost",
          authorizedPeerRole: "contained",
          upstreamOrigin: "https://api.refuseless.invalid",
          listenHost: "127.0.0.1",
          listenPort: 8787,
          boundPort: 8787,
          state: "listening",
          code: "listening",
          actionableMessage: "Listening on 127.0.0.1:8787 for Docker Research Outpost.",
          requestCount: 0,
          rejectedCount: 0,
        },
      ],
    });

    render(
      <OutpostModelProxiesSettings
        desktopApi={{ reconcileOutpostModelProxies: reconcile }}
        snapshot={makeSnapshot({
          outpostModelProxies: [
            {
              id: "refuseless",
              name: "Refuseless",
              enabled: true,
              authorizedPeerId: PEER_ID,
              upstreamUrl: "https://api.refuseless.invalid/v1",
              listenHost: "127.0.0.1",
              listenPort: 8787,
              apiKeyId: "ak_refuseless_1234",
              hasApiKey: true,
              hasPlaceholder: true,
            },
          ],
        })}
        peers={PEERS}
        initialRuntime={{
          proxies: [
            {
              id: "refuseless",
              name: "Refuseless",
              authorizedPeerId: PEER_ID,
              authorizedPeerLabel: "Docker Research Outpost",
              authorizedPeerRole: "contained",
              upstreamOrigin: "https://api.refuseless.invalid",
              listenHost: "127.0.0.1",
              listenPort: 8787,
              state: "degraded",
              code: "bind_failed",
              actionableMessage: "Port 127.0.0.1:8787 is already in use (EADDRINUSE). Stop any leftover manual proxy (such as model-key-proxy.mjs) or choose another port, then retry.",
              requestCount: 0,
              rejectedCount: 0,
            },
          ],
        }}
        saving={false}
        onWriteConfig={vi.fn().mockResolvedValue(true)}
        onSettingsChanged={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    expect(screen.getByRole("alert").textContent).toMatch(/EADDRINUSE/);
    fireEvent.click(screen.getByRole("button", { name: "Retry listeners" }));
    await waitFor(() => expect(reconcile).toHaveBeenCalledWith({ retry: true }));
    await waitFor(() => expect(screen.getByText(/Listening on 127\.0\.0\.1:8787/)).toBeTruthy());
  });

  it.each([false, true])("preserves imported placeholders only via Secure Storage IPC (link=%s)", async (link) => {
    const snapshot = makeSnapshot();
    if (link) snapshot.models = { codex: { providers: [{
      id: "saved", name: "Saved", baseUrl: "https://api.refuseless.invalid/v1", apiKeyId: "ak_refuseless_1234", hasApiKey: true,
    }] } } as DesktopSettingsSnapshot["models"];
    const onWriteConfig = vi.fn().mockResolvedValue(true);
    const setPlaceholder = vi.fn().mockResolvedValue({
      runtime: { proxies: [] },
      fingerprint: "ph_l…cdef",
    });

    render(
      <OutpostModelProxiesSettings
        desktopApi={{ setOutpostModelProxyPlaceholder: setPlaceholder }}
        snapshot={snapshot}
        peers={PEERS}
        saving={false}
        onWriteConfig={onWriteConfig}
        onSettingsChanged={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Migrate existing proxy" }));
    fireEvent.change(screen.getByLabelText("Legacy proxy configuration"), {
      target: {
        value: [
          "MODEL_PROXY_UPSTREAM=https://api.refuseless.invalid/v1",
          "MODEL_PROXY_PLACEHOLDER=ph_legacy0123456789abcdef",
          "MODEL_PROXY_LISTEN=127.0.0.1:8787",
          "MODEL_PROXY_API_KEY=sk-plaintext-ignored",
        ].join("\n"),
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "Parse legacy config" }));
    expect(screen.getByRole("status").textContent).toMatch(/Ignored MODEL_PROXY_API_KEY/);
    if (link) {
      chooseSelectOption(screen.getByRole("combobox", { name: "Upstream API key" }), /Refuseless Key/);
      fireEvent.click(screen.getByRole("button", { name: /Link to provider/ }));
    }

    fireEvent.change(screen.getByPlaceholderText("Refuseless"), { target: { value: "Refuseless" } });
    fireEvent.click(screen.getByRole("button", { name: "Save proxy" }));

    await waitFor(() => expect(onWriteConfig).toHaveBeenCalledTimes(1));
    expect(JSON.stringify(onWriteConfig.mock.calls)).not.toContain("ph_legacy0123456789abcdef");
    expect(JSON.stringify(onWriteConfig.mock.calls)).not.toContain("sk-plaintext-ignored");
    expect(setPlaceholder).toHaveBeenCalledWith({
      proxyId: "refuseless",
      mode: "set",
      placeholder: "ph_legacy0123456789abcdef",
    });
  });

  it("switches a newly created proxy draft into edit mode after config save so retrying a failed placeholder save does not hit duplicate-ID", async () => {
    const savedProxies: NonNullable<DesktopSettingsSnapshot["federation"]["outpostModelProxies"]> = [];
    const setPlaceholder = vi.fn()
      .mockRejectedValueOnce(new Error("Keychain locked"))
      .mockResolvedValueOnce({
        runtime: { proxies: [] },
        generatedPlaceholder: "ph_retry0123456789abcdef",
        fingerprint: "ph_r…cdef",
      });

    const rerenderRef: { current?: (ui: React.ReactElement) => void } = {};
    const onWriteConfig = vi.fn(async (patch: { federation?: { outpostModelProxies?: Array<{ id: string; name: string; authorizedPeerId: string; upstreamUrl: string; listenHost?: string; listenPort?: number; apiKeyId?: string }> } }) => {
      savedProxies.length = 0;
      for (const entry of patch.federation?.outpostModelProxies ?? []) {
        savedProxies.push({
          ...entry,
          enabled: true,
          listenHost: entry.listenHost ?? "127.0.0.1",
          listenPort: entry.listenPort ?? 8787,
          hasApiKey: Boolean(entry.apiKeyId),
          hasPlaceholder: false,
        });
      }
      rerenderRef.current?.(
        <OutpostModelProxiesSettings
          desktopApi={{ setOutpostModelProxyPlaceholder: setPlaceholder }}
          snapshot={makeSnapshot({ outpostModelProxies: [...savedProxies] })}
          peers={PEERS}
          saving={false}
          onWriteConfig={onWriteConfig}
          onSettingsChanged={vi.fn().mockResolvedValue(undefined)}
        />,
      );
      return true;
    });

    const rendered = render(
      <OutpostModelProxiesSettings
        desktopApi={{ setOutpostModelProxyPlaceholder: setPlaceholder }}
        snapshot={makeSnapshot()}
        peers={PEERS}
        saving={false}
        onWriteConfig={onWriteConfig}
        onSettingsChanged={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    rerenderRef.current = rendered.rerender;

    fireEvent.click(screen.getByRole("button", { name: "Add Outpost proxy" }));
    fireEvent.click(screen.getByText("Generate new"));
    fireEvent.change(screen.getByPlaceholderText("Refuseless"), { target: { value: "Refuseless" } });
    fireEvent.change(screen.getByPlaceholderText("https://api.example.com/v1"), {
      target: { value: "https://api.refuseless.invalid/v1" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save proxy" }));

    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/Keychain locked/));
    expect(screen.queryByText("New Outpost model proxy")).toBeNull();

    // Retry Save proxy: must NOT fail with `Proxy ID "refuseless" is already used.`
    fireEvent.click(screen.getByRole("button", { name: "Save proxy" }));
    await waitFor(() => expect(setPlaceholder).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("alerts on Client-mode topology, outdated gateway/Outpost, and HTTP 403 rejections and offers Switch to Dual mode", async () => {
    const onWriteConfig = vi.fn().mockResolvedValue(true);
    const onSettingsChanged = vi.fn().mockResolvedValue(undefined);
    const reconcile = vi.fn().mockResolvedValue({ proxies: [] });
    const snapshot = makeSnapshot({
      mode: { value: "client", source: "config" },
      outpostModelProxies: [{
        id: "refuseless",
        name: "Refuseless",
        enabled: true,
        allOutposts: true,
        authorizedPeerId: "",
        codexProviderId: "refuseless",
        upstreamUrl: "",
        listenHost: "127.0.0.1",
        listenPort: 8787,
        hasApiKey: true,
        hasPlaceholder: true,
      }],
    });
    render(
      <OutpostModelProxiesSettings
        desktopApi={{
          reconcileOutpostModelProxies: reconcile,
          readAppMetadata: vi.fn().mockResolvedValue({ applicationVersion: "1.6.21" }),
        }}
        snapshot={snapshot}
        gatewayId="pwr_gateway_1"
        peers={[
          {
            id: "pwr_gateway_1",
            label: "Harold-Mac-Mini-M4",
            role: "gateway",
            status: "connected",
            capabilities: ["thread_navigation"],
            canRevoke: false,
          },
          {
            id: PEER_ID,
            label: "Docker smoke outpost",
            role: "client",
            permissionRole: "contained",
            status: "connected",
            capabilities: ["thread_navigation"],
            canRevoke: false,
          },
        ]}
        initialRuntime={{
          proxies: [],
          listenerRejections: [{
            listenHost: "127.0.0.1",
            listenPort: 8787,
            rejectedCount: 3,
            lastReason: "bad_placeholder_or_path",
            lastRejectedAt: 1_700_000_000_000,
          }],
        }}
        saving={false}
        onWriteConfig={onWriteConfig}
        onSettingsChanged={onSettingsChanged}
      />,
    );

    expect(screen.getByText(/Client mode can't configure Outposts/i)).toBeTruthy();
    expect(screen.getByText(/rejected 3 requests \(HTTP 403\)/i)).toBeTruthy();
    expect(screen.getByText(/Update Harold-Mac-Mini-M4 to sync Outposts/i)).toBeTruthy();
    expect(screen.getByText(/Docker smoke outpost can't sync models/i)).toBeTruthy();
    // Errors lead the list; advice follows.
    const order = [...document.querySelectorAll("[data-outpost-diagnostic]")]
      .map((element) => element.classList.contains("outpost-proxy-diagnostic--error"));
    expect(order).toEqual([...order].sort((left, right) => Number(right) - Number(left)));

    // Switching modes restarts Federation and opens a listener, so it asks
    // first; Cancel writes nothing and returns focus to the button.
    fireEvent.click(screen.getByRole("button", { name: "Switch to Dual mode" }));
    const cancel = screen.getByRole("button", { name: "Cancel" });
    expect(document.activeElement).toBe(cancel);
    fireEvent.click(cancel);
    expect(onWriteConfig).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Switch to Dual mode" }));

    fireEvent.click(screen.getByRole("button", { name: "Switch to Dual mode" }));
    fireEvent.click(screen.getByRole("button", { name: "Switch and restart" }));
    await waitFor(() => expect(onWriteConfig).toHaveBeenCalledWith({ federation: { mode: "dual" } }));
    expect(onSettingsChanged).toHaveBeenCalled();
  });

  it("offers Update Outpost for directly enrolled writable npm Outposts with outpost_self_update_v1", async () => {
    const triggerOutpostUpdate = vi.fn().mockResolvedValue({
      status: "updated",
      currentVersion: "1.6.20",
      targetVersion: "1.6.21",
      restarting: true,
      message: "Installed pwragent@1.6.21. Outpost is restarting now.",
    });
    render(
      <OutpostModelProxiesSettings
        desktopApi={{
          readAppMetadata: vi.fn().mockResolvedValue({ applicationVersion: "1.6.21" }),
          triggerOutpostUpdate,
        }}
        snapshot={makeSnapshot({ mode: { value: "dual", source: "config" } })}
        peers={[
          {
            id: PEER_ID,
            label: "Linux VM Outpost",
            role: "client",
            permissionRole: "contained",
            status: "connected",
            capabilities: ["outpost_model_sync_v1", "outpost_self_update_v1"],
            canRevoke: true,
            host: {
              appVersion: "1.6.20",
              outpost: {
                kind: "outpost",
                role: "remote_agent",
                persistence: "disk_only",
                retainUntil: null,
                threadStorage: "owner",
                installKind: "npm",
                selfUpdateSupported: true,
              },
            },
          },
        ]}
        saving={false}
        onWriteConfig={vi.fn().mockResolvedValue(true)}
        onSettingsChanged={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    const updateButton = await screen.findByRole("button", { name: "Update Outpost" });
    fireEvent.click(updateButton);
    await waitFor(() =>
      expect(triggerOutpostUpdate).toHaveBeenCalledWith({ peerId: PEER_ID, targetVersion: "1.6.21" }),
    );
    expect(await screen.findByText(/Installed pwragent@1.6.21/i)).toBeTruthy();
  });

  it("keeps a failed Outpost update recoverable: the error, Try again, and the command to run by hand", async () => {
    const triggerOutpostUpdate = vi.fn()
      .mockResolvedValueOnce({ status: "failed", message: "npm could not write /usr/local/lib/node_modules." })
      .mockResolvedValueOnce({ status: "updated", restarting: true, message: "Installed pwragent@1.6.21." });
    const reconcile = vi.fn().mockResolvedValue({ proxies: [] });
    render(
      <OutpostModelProxiesSettings
        desktopApi={{
          readAppMetadata: vi.fn().mockResolvedValue({ applicationVersion: "1.6.21" }),
          triggerOutpostUpdate,
          reconcileOutpostModelProxies: reconcile,
        }}
        snapshot={makeSnapshot({ mode: { value: "dual", source: "config" } })}
        peers={[{
          id: PEER_ID,
          label: "Linux VM Outpost",
          role: "client",
          permissionRole: "contained",
          status: "connected",
          capabilities: ["outpost_model_sync_v1", "outpost_self_update_v1"],
          canRevoke: true,
          host: {
            appVersion: "1.6.20",
            outpost: {
              kind: "outpost",
              role: "remote_agent",
              persistence: "disk_only",
              retainUntil: null,
              threadStorage: "owner",
              installKind: "npm",
              selfUpdateSupported: true,
            },
          },
        }]}
        initialRuntime={{
          proxies: [{
            id: "refuseless",
            name: "Refuseless",
            authorizedPeerId: PEER_ID,
            authorizedPeerLabel: "Linux VM Outpost",
            upstreamOrigin: "https://api.refuseless.invalid",
            listenHost: "127.0.0.1",
            listenPort: 8787,
            boundPort: 8787,
            state: "listening",
            code: "listening",
            provisioning: "conflict",
            actionableMessage: "Conflict",
            requestCount: 0,
            rejectedCount: 0,
          }],
        }}
        saving={false}
        onWriteConfig={vi.fn().mockResolvedValue(true)}
        onSettingsChanged={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    const outdated = () => document.querySelector<HTMLElement>('[data-outpost-diagnostic="outpost_outdated"]')!;
    // While remote update is available, the hand-run command stays out of the way.
    await screen.findByRole("button", { name: "Update Outpost" });
    expect(outdated().querySelector("pre")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Update Outpost" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/npm could not write/);
    expect(outdated().querySelector("pre")?.textContent).toBe("npm install -g pwragent@1.6.21");
    expect(screen.getByRole("button", { name: /Copy command for Linux VM Outpost/ })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Installed pwragent@1.6.21.")).toBeTruthy();
    // A running update restarts the Outpost; nothing offers a second one.
    expect(screen.queryByRole("button", { name: /Update Outpost|Try again/ })).toBeNull();

    // A provider-ID conflict offers Sync now once the manual entry is gone.
    fireEvent.click(screen.getByRole("button", { name: "Sync now" }));
    await waitFor(() => expect(reconcile).toHaveBeenCalledWith({ retry: true }));
  });

  it("renders Switch to Dual mode errors when no draft editor is open", async () => {
    const onWriteConfig = vi.fn().mockResolvedValue(false);
    render(
      <OutpostModelProxiesSettings
        desktopApi={{ readAppMetadata: vi.fn().mockResolvedValue({ applicationVersion: "1.6.21" }) }}
        snapshot={makeSnapshot({
          mode: { value: "client", source: "config" },
          outpostModelProxies: [{
            id: "refuseless",
            name: "Refuseless",
            enabled: true,
            allOutposts: true,
            authorizedPeerId: "",
            codexProviderId: "refuseless",
            upstreamUrl: "",
            listenHost: "127.0.0.1",
            listenPort: 8787,
            hasApiKey: true,
            hasPlaceholder: true,
          }],
        })}
        peers={[
          {
            id: "pwr_gateway-mac-mini",
            label: "Gateway Mac",
            role: "gateway",
            status: "connected",
            capabilities: ["outpost_model_sync_v1"],
            canRevoke: false,
          },
        ]}
        saving={false}
        onWriteConfig={onWriteConfig}
        onSettingsChanged={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Switch to Dual mode" }));
    fireEvent.click(screen.getByRole("button", { name: "Switch and restart" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/Could not switch Federation to Dual mode/i);
  });

  it("scopes Update Outpost feedback to the outdated diagnostic card when the same peer also has a conflict diagnostic", async () => {
    const triggerOutpostUpdate = vi.fn().mockResolvedValue({
      status: "updated",
      currentVersion: "1.6.20",
      targetVersion: "1.6.21",
      restarting: true,
      message: "Installed pwragent@1.6.21. Outpost is restarting now.",
    });
    render(
      <OutpostModelProxiesSettings
        desktopApi={{
          readAppMetadata: vi.fn().mockResolvedValue({ applicationVersion: "1.6.21" }),
          triggerOutpostUpdate,
        }}
        snapshot={makeSnapshot({ mode: { value: "dual", source: "config" } })}
        peers={[
          {
            id: PEER_ID,
            label: "Linux VM Outpost",
            role: "client",
            permissionRole: "contained",
            status: "connected",
            capabilities: ["outpost_model_sync_v1", "outpost_self_update_v1"],
            canRevoke: true,
            host: {
              appVersion: "1.6.20",
              outpost: {
                kind: "outpost",
                role: "remote_agent",
                persistence: "disk_only",
                retainUntil: null,
                threadStorage: "owner",
                installKind: "npm",
                selfUpdateSupported: true,
              },
            },
          },
        ]}
        initialRuntime={{
          proxies: [{
            id: "refuseless",
            name: "Refuseless",
            authorizedPeerId: PEER_ID,
            authorizedPeerLabel: "Linux VM Outpost",
            upstreamOrigin: "https://api.refuseless.invalid",
            listenHost: "127.0.0.1",
            listenPort: 8787,
            boundPort: 8787,
            state: "listening",
            code: "listening",
            provisioning: "conflict",
            actionableMessage: "Conflict",
            requestCount: 0,
            rejectedCount: 0,
          }],
        }}
        saving={false}
        onWriteConfig={vi.fn().mockResolvedValue(true)}
        onSettingsChanged={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    const updateButton = await screen.findByRole("button", { name: "Update Outpost" });
    fireEvent.click(updateButton);
    const messages = await screen.findAllByText(/Installed pwragent@1.6.21/i);
    expect(messages).toHaveLength(1);
    const conflictCard = document.querySelector('[data-outpost-diagnostic="provider_id_conflict"]');
    expect(conflictCard).not.toBeNull();
    expect(conflictCard?.textContent).not.toMatch(/Installed pwragent@1.6.21/i);
  });
});
