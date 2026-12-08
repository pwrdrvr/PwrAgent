import { createRoot, type Root } from "react-dom/client";
import type { DesktopSettingsSnapshot } from "@pwragent/shared/contracts/settings";
import type { FederationTailscaleStatus } from "@pwragent/shared/contracts/federation";
import { FederationSettings } from "../src/renderer/src/features/settings/FederationSettings";
import type { DesktopApi } from "../src/renderer/src/lib/desktop-api";
import {
  checkInteractiveHitTests,
  checkNoHorizontalOverflow,
  type InvariantViolation,
} from "./ui-invariants";
import "../src/renderer/src/styles/app.css";

export type TailscaleFixtureScenario =
  | "ready"
  | "stale-port"
  | "funnel-active"
  | "macos-tcc"
  | "linux-operator"
  | "client";

export type TailscaleFixtureConfig = {
  theme: "dark" | "light";
  scenario: TailscaleFixtureScenario;
};

declare global {
  interface Window {
    tailscaleAuditFixture?: {
      mount: (config: TailscaleFixtureConfig) => Promise<void>;
      checkInvariants: () => {
        violations: InvariantViolation[];
        checkedControls: number;
        hitTestedControls: number;
      };
    };
  }
}

const LONG_DNS = "engineering-workstation-01.tail9c1f8a2b.ts.net";
const LONG_SERVE_URL = `wss://${LONG_DNS}/pwragent-federation`;

function buildScenarioData(scenario: TailscaleFixtureScenario): {
  snapshot: DesktopSettingsSnapshot;
  status: FederationTailscaleStatus;
  advertisedEndpointsPreview?: string[];
  gatewayEndpoints?: string[];
} {
  const mode = scenario === "client" ? "client" : "gateway";
  const listenHost = scenario === "stale-port" ? "127.0.0.1" : "0.0.0.0";
  const listenPort = 47_830;

  const snapshot = {
    federation: {
      mode: { value: mode, source: "config" },
      memberRole: { value: "full", source: "default" },
      instanceLabel: { value: "Studio Mac", source: "config" },
      instanceNotes: { value: "", source: "default" },
      listenHost: { value: listenHost, source: "config" },
      listenPort: { value: listenPort, source: "config" },
      compressionEnabled: { value: true, source: "default" },
      allowRemoteShells: { value: true, source: "default" },
      allowPortForwarding: { value: false, source: "default" },
      allowFilePush: { value: false, source: "default" },
      allowFilePull: { value: false, source: "default" },
      allowFilePullOutsideThreadDirectories: { value: false, source: "default" },
      filePushDirectory: { value: "/Users/fixture/Downloads", source: "default" },
      publicUrl: { value: "", source: "default" },
      gatewayUrl: { value: "", source: "default" },
      gatewayEndpoints: {
        value:
          scenario === "client"
            ? [`ws://${LONG_DNS}:47830`, "ws://192.168.1.42:47830"]
            : [],
        source: scenario === "client" ? "config" : "default",
      },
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
    },
  } as unknown as DesktopSettingsSnapshot;

  if (scenario === "macos-tcc") {
    return {
      snapshot,
      status: {
        installed: true,
        connected: false,
        serveConfigured: false,
        funnelConfigured: false,
        deviceState: "cli-blocked",
        platform: "darwin",
        appVariant: "app-store",
        cliPath: "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
        tailnetIPv4: "100.64.24.18",
        addressSource: "interface",
        serve: { state: "off", funnel: false },
        diagnostic: {
          code: "macos-app-data-blocked",
          command: "status",
          checkedAt: "2026-12-08T15:00:00.000Z",
        },
        unavailableReason: "macOS is blocking PwrAgent from reading Tailscale",
      },
      advertisedEndpointsPreview: ["ws://100.64.24.18:47830"],
    };
  }

  if (scenario === "linux-operator") {
    return {
      snapshot,
      status: {
        installed: true,
        connected: true,
        version: "1.104.7",
        backendState: "Running",
        dnsName: LONG_DNS,
        magicDnsSuffix: "tail9c1f8a2b.ts.net",
        hostName: "engineering-workstation-01",
        tailnetName: "alice@example.com",
        tailnetIPv4: "100.64.24.18",
        addressSource: "cli",
        magicDnsEnabled: true,
        httpsCertificatesEnabled: true,
        funnelAllowed: true,
        serveConfigured: false,
        funnelConfigured: false,
        gatewayUrl: LONG_SERVE_URL,
        deviceState: "running",
        platform: "linux",
        cliPath: "/usr/bin/tailscale",
        serve: { state: "off", funnel: false },
        operatorRequired: true,
        diagnostic: {
          code: "linux-operator-required",
          command: "funnel",
          checkedAt: "2026-12-08T15:00:00.000Z",
        },
      },
      advertisedEndpointsPreview: [`ws://${LONG_DNS}:47830`, "ws://100.64.24.18:47830"],
    };
  }

  const serve =
    scenario === "stale-port"
      ? { state: "stale-port" as const, proxyPort: 47_831, funnel: false }
      : scenario === "funnel-active"
        ? { state: "on" as const, proxyPort: listenPort, funnel: true }
        : { state: "off" as const, funnel: false };

  return {
    snapshot,
    status: {
      installed: true,
      connected: true,
      version: "1.104.7",
      backendState: "Running",
      dnsName: LONG_DNS,
      magicDnsSuffix: "tail9c1f8a2b.ts.net",
      hostName: "engineering-workstation-01",
      tailnetName: "example-tailnet",
      tailnetIPv4: "100.64.24.18",
      addressSource: "cli",
      magicDnsEnabled: true,
      httpsCertificatesEnabled: true,
      funnelAllowed: true,
      serveConfigured: serve.state !== "off",
      funnelConfigured: serve.funnel,
      gatewayUrl: LONG_SERVE_URL,
      deviceState: "running",
      platform: "darwin",
      appVariant: "standalone",
      cliPath: "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
      serve,
    },
    advertisedEndpointsPreview:
      mode === "gateway"
        ? [
            ...(serve.state === "on" ? [LONG_SERVE_URL] : []),
            ...(listenHost === "0.0.0.0"
              ? [`ws://${LONG_DNS}:47830`, "ws://100.64.24.18:47830"]
              : []),
          ]
        : undefined,
  };
}

let root: Root | undefined;

async function waitTwoFrames(): Promise<void> {
  await document.fonts.ready;
  await new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );
}

window.tailscaleAuditFixture = {
  async mount(config: TailscaleFixtureConfig) {
    if (config.theme === "light") {
      document.documentElement.setAttribute("data-theme", "light");
    } else {
      document.documentElement.removeAttribute("data-theme");
    }
    document.documentElement.setAttribute("data-platform", "darwin");

    const { snapshot, status, advertisedEndpointsPreview } = buildScenarioData(config.scenario);
    const health = {
      enabled: true,
      role: (config.scenario === "client" ? "client" : "gateway") as "client" | "gateway",
      status: (config.scenario === "client" ? "connected" : "listening") as "connected" | "listening",
      listenUrl:
        config.scenario === "stale-port" ? "ws://127.0.0.1:47830" : "ws://0.0.0.0:47830",
      peers: [],
      ...(config.scenario === "client"
        ? {
            gatewayEndpoints: [
              { url: `ws://${LONG_DNS}:47830`, state: "active" as const },
              { url: "ws://192.168.1.42:47830", state: "standby" as const },
            ],
          }
        : {}),
    };

    const desktopApi = {
      readFederationHealth: async () => ({ health }),
      readFederationDiagnostics: async () => ({ health, events: [] }),
      readFederationTailscaleStatus: async () => ({
        status,
        ...(advertisedEndpointsPreview ? { advertisedEndpointsPreview } : {}),
      }),
      configureFederationTailscale: async () => ({ status }),
      generateFederationInvite: async () => ({ invite: "fixture-invite" }),
      openFederationTailscaleLink: async () => ({ opened: true }),
      readFederationReceivingFolder: async () => ({
        directory: "/Users/fixture/Downloads",
        privacySettingsSupported: true,
        privacyPermission: "unknown",
      }),
    } as unknown as DesktopApi;

    const container = document.getElementById("root")!;
    if (root) {
      root.unmount();
    }
    root = createRoot(container);
    root.render(
      <div className="settings-screen" style={{ display: "flex", minHeight: "100vh", background: "var(--bg)" }}>
        <main className="settings-main" style={{ flex: 1, minWidth: 0 }}>
          <div className="settings-content" style={{ maxWidth: 880, margin: "0 auto", padding: "24px 20px" }}>
            <FederationSettings
              desktopApi={desktopApi}
              saving={false}
              snapshot={snapshot}
              onClearSecret={async () => true}
              onReplaceSecret={async () => true}
              onSettingsChanged={async () => undefined}
              onWriteConfig={async () => true}
            />
          </div>
        </main>
      </div>,
    );
    await waitTwoFrames();
  },

  checkInvariants() {
    const panel = document.querySelector("#settings-section-federation-tailscale-heading")
      ?.closest("section.settings-panel");
    if (!panel) {
      throw new Error("Tailscale settings panel not found");
    }
    const overflow = checkNoHorizontalOverflow(panel, {
      surface: "federation-tailscale",
    });
    const hitTests = checkInteractiveHitTests(panel, {
      surface: "federation-tailscale",
      clipElement: document.querySelector(".settings-content"),
      probeCorners: true,
    });
    return {
      violations: [...overflow.violations, ...hitTests.violations],
      checkedControls: overflow.checkedControls,
      hitTestedControls: hitTests.checked,
    };
  },
};

document.body.dataset.fixtureReady = "true";
