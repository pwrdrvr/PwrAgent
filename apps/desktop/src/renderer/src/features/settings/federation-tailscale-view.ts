import type {
  FederationActiveConnection,
  FederationEndpointStatus,
  FederationPeerSummary,
  FederationRouteProbeResult,
  FederationTailscaleDiagnosticCode,
  FederationTailscaleDiagnosticCommand,
  FederationTailscaleLinkTarget,
  FederationTailscaleStatus,
} from "@pwragent/shared/contracts/federation";
import { parseFederationGatewayEndpoint } from "@pwragent/shared/contracts/federation";
import type { DesktopFederationMode } from "@pwragent/shared/contracts/settings";
import type { SettingsChipTone } from "./SettingsLayout";

export type TailscaleNoticeTone = "info" | "warn" | "err" | "ok";

export type TailscaleDeviceNotice = {
  tone: TailscaleNoticeTone;
  kind: string;
  title: string;
  body: string;
  steps?: string[];
  command?: string;
  primaryLink?: { label: string; target: FederationTailscaleLinkTarget };
  secondaryLink?: { label: string; target: FederationTailscaleLinkTarget };
  showCopyDetails?: boolean;
};

export type TailscaleDeviceSummary = {
  mark: "ok" | "warn" | "err" | "off";
  line: string;
  facts: string;
};

export type TailscaleUrlRow = {
  kind: string;
  url: string;
  preview?: boolean;
};

export type TailscalePrereqCheck = {
  label: string;
  passed: boolean;
  linkLabel?: string;
  linkTarget?: FederationTailscaleLinkTarget;
};

export type DirectRouteView = {
  chipLabel: string;
  chipTone: SettingsChipTone;
  stateText: string;
  active: boolean;
  urls: TailscaleUrlRow[];
  meta?: string;
  showUseDirectButton: boolean;
  showAddToAdvertisedButton: boolean;
  preferredDirectUrl?: string;
};

export type ServeRouteView = {
  chipLabel: string;
  chipTone: SettingsChipTone;
  stateText: string;
  active: boolean;
  stalePort: boolean;
  previewUrl?: string;
  activeUrl?: string;
  checks?: TailscalePrereqCheck[];
  showOperatorNotice: boolean;
  canSetup: boolean;
  canRepoint: boolean;
  canRemove: boolean;
  meta?: string;
};

export type FunnelRouteView = {
  disclosureMeta: string;
  lockedOpen: boolean;
  chipLabel: string;
  chipTone: SettingsChipTone;
  stateText: string;
  active: boolean;
  activeUrl?: string;
  checks?: TailscalePrereqCheck[];
  showOperatorNotice: boolean;
  canMakePublic: boolean;
  canMakePrivate: boolean;
  meta?: string;
};

export type GatewayEndpointKind =
  | "Tailnet"
  | "Local network"
  | "SSH"
  | "Cloudflare"
  | "Other";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);
const WILDCARD_HOSTS = new Set(["", "0.0.0.0", "::", "[::]", "*"]);

export function isWildcardListenHost(listenHost: string): boolean {
  return WILDCARD_HOSTS.has(listenHost.trim().toLowerCase());
}

export function isLoopbackListenHost(listenHost: string): boolean {
  return LOOPBACK_HOSTS.has(listenHost.trim().toLowerCase());
}

const DNS_SUFFIX_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i;

/**
 * Returns a syntactically valid DNS suffix (e.g. `tail1234.ts.net`) for example
 * gateway URLs. Never falls back to human display `tailnetName`, which can
 * contain spaces or `@` characters (e.g. `alice@gmail.com`).
 */
export function tailscaleExampleDnsSuffix(
  status: FederationTailscaleStatus | undefined,
): string {
  const fromSuffix = status?.magicDnsSuffix?.trim().replace(/^\.+|\.+$/g, "");
  if (fromSuffix && DNS_SUFFIX_PATTERN.test(fromSuffix)) {
    return fromSuffix;
  }
  const dnsName = status?.dnsName?.trim().replace(/^\.+|\.+$/g, "");
  if (dnsName) {
    const dotIndex = dnsName.indexOf(".");
    if (dotIndex > 0 && dotIndex < dnsName.length - 1) {
      const derived = dnsName.slice(dotIndex + 1);
      if (DNS_SUFFIX_PATTERN.test(derived)) {
        return derived;
      }
    }
  }
  return "tailnet.ts.net";
}

function hasTailnetAddress(status: FederationTailscaleStatus | undefined): boolean {
  if (!status) return false;
  if (status.deviceState !== "running" && status.deviceState !== "cli-blocked") {
    return false;
  }
  return Boolean(status.tailnetIPv4 || status.tailnetIPv6 || (status.connected && status.dnsName));
}

function isDirectActive(
  status: FederationTailscaleStatus | undefined,
  listenHost: string,
): boolean {
  if (!status || !hasTailnetAddress(status)) return false;
  const host = listenHost.trim().toLowerCase();
  if (isWildcardListenHost(host)) return true;
  return Boolean(status.tailnetIPv4 && host === status.tailnetIPv4.toLowerCase());
}

export type AttributedPeerRoute =
  | "serve"
  | "funnel"
  | "cloudflare"
  | "direct-tailnet"
  | "direct-lan"
  | "direct-other";

export type AttributedConnection = {
  peerId: string;
  label: string;
  route: AttributedPeerRoute;
  address: string;
};

export type RouteCheckViewResult = {
  chipLabel: string;
  chipTone: SettingsChipTone;
  verifyText?: string;
  showCheckAgain: boolean;
  severity:
    | "in-use"
    | "stale-port"
    | "wrong-server"
    | "not-answering"
    | "verified"
    | "checking"
    | "configured";
};

export type ClientEndpointChipView = {
  label: string;
  tone: SettingsChipTone;
  errorMeta?: string;
};

export function tailscaleSectionChip(params: {
  status: FederationTailscaleStatus | undefined;
  mode: DesktopFederationMode;
  listenHost: string;
  loading: boolean;
  routeProbes?: readonly FederationRouteProbeResult[];
  attributedConnections?: readonly AttributedConnection[];
}): { label: string; tone: SettingsChipTone } {
  const {
    status,
    mode,
    listenHost,
    loading,
    routeProbes,
    attributedConnections,
  } = params;
  if (loading || !status) {
    return { label: "Checking…", tone: "muted" };
  }

  const isGateway = mode === "gateway" || mode === "dual";
  const hasAddress = hasTailnetAddress(status);

  if (!isGateway) {
    if (status.deviceState === "not-installed") {
      return { label: "Not installed", tone: "muted" };
    }
    if (
      status.deviceState === "running"
      || (status.deviceState === "cli-blocked" && hasAddress)
    ) {
      return { label: "On tailnet", tone: "ok" };
    }
    return { label: "Action needed", tone: "warn" };
  }

  const directOn = isDirectActive(status, listenHost);
  const serveOn = status.serve.state !== "off";
  if (directOn || serveOn) {
    const labels: string[] = [];
    if (directOn) labels.push("Direct");
    if (serveOn) labels.push(status.serve.funnel ? "Funnel" : "Serve");
    const routeNames = labels.join(" · ");

    const relevantConnections = (attributedConnections ?? []).filter(
      (entry) => entry.route !== "cloudflare",
    );
    if (relevantConnections.length > 0) {
      return {
        label: `${routeNames} · ${relevantConnections.length} connected`,
        tone: "ok",
      };
    }
    if (status.serve.state === "stale-port") {
      return { label: routeNames, tone: "warn" };
    }
    const probes = routeProbes ?? [];
    const wrongServer = probes.find((probe) => probe.status === "wrong-server");
    if (wrongServer) {
      const routeLabel = wrongServer.kind === "serve" ? "Serve" : "Direct";
      return { label: `${routeLabel} · wrong server`, tone: "err" };
    }
    const notAnswering = probes.find((probe) => probe.status === "not-answering");
    if (notAnswering) {
      const routeLabel = notAnswering.kind === "serve" ? "Serve" : "Direct";
      return { label: `${routeLabel} · not answering`, tone: "warn" };
    }
    const anyVerified = probes.some((probe) => probe.status === "verified");
    return {
      label: routeNames,
      tone: anyVerified ? "ok" : "muted",
    };
  }

  if (status.deviceState === "not-installed") {
    return { label: "Not installed", tone: "muted" };
  }
  if (status.deviceState !== "running") {
    return { label: "Action needed", tone: "warn" };
  }
  return { label: "No route yet", tone: "muted" };
}

export function tailscaleDeviceNotice(
  status: FederationTailscaleStatus | undefined,
  mode: DesktopFederationMode,
): TailscaleDeviceNotice | undefined {
  if (!status || status.deviceState === "running") return undefined;

  const isClient = mode === "client";
  const ip = status.tailnetIPv4;
  const code = status.diagnostic?.code;

  switch (status.deviceState) {
    case "not-installed":
      return {
        tone: "info",
        kind: "Setup",
        title: "Tailscale isn’t installed on this computer",
        body: isClient
          ? "Install Tailscale and sign in, then check again. This computer and your gateway need to be on the same tailnet."
          : "Install Tailscale and sign in, then check again. Every computer that connects here needs to be on the same tailnet.",
        primaryLink: { label: "Download Tailscale", target: "download" },
      };

    case "cli-blocked": {
      if (code === "macos-app-data-blocked") {
        const addressSentence = ip
          ? isClient
            ? ` This computer is on the tailnet at ${ip}, so it can still reach a gateway’s Direct address.`
            : ` You can use Direct over tailnet with this computer’s address (${ip}). Change this only if you need Serve or Funnel.`
          : isClient
            ? ""
            : " Serve and Funnel need the CLI.";
        return {
          tone: "warn",
          kind: "macOS",
          title: "macOS is blocking PwrAgent from reading Tailscale",
          body: `The App Store version of Tailscale keeps its status in a protected app container.${addressSentence}`,
          steps: [
            "When macOS asks whether PwrAgent may access data from other apps, choose Allow.",
            "If you chose Don’t Allow, turn on PwrAgent under Privacy & Security → Full Disk Access.",
            "Or install the Standalone Tailscale app, which doesn’t need this permission.",
          ],
          primaryLink: { label: "Open Privacy & Security", target: "macos-privacy" },
          secondaryLink: { label: "Compare Tailscale apps", target: "macos-variants" },
        };
      }

      if (code === "macos-admin-required") {
        const addressSentence = ip
          ? ` You can use Direct over tailnet with this computer’s address (${ip}).`
          : "";
        return {
          tone: "warn",
          kind: "macOS",
          title: "Tailscale answers only administrator accounts",
          body: `The Standalone Tailscale app lets only macOS administrators use its command line, and this account isn’t one.${addressSentence} To set up Serve or Funnel, use PwrAgent from an administrator account.`,
          primaryLink: { label: "Open Users & Groups", target: "macos-users" },
        };
      }

      return unexpectedOutputNotice(code, ip, isClient);
    }

    case "stopped":
      return {
        tone: "warn",
        kind: "Tailscale",
        title: "Tailscale is turned off",
        body:
          status.platform === "darwin"
            ? "Open Tailscale from the menu bar and turn it on, then check again."
            : status.platform === "win32"
              ? "Open Tailscale from the system tray and turn it on, then check again."
              : "Start it in a terminal, then check again.",
        ...(status.platform === "linux" ? { command: "sudo tailscale up" } : {}),
      };

    case "starting":
      return {
        tone: "info",
        kind: "Tailscale",
        title: "Tailscale is starting",
        body: "Check again in a few seconds.",
      };

    case "needs-login":
      return {
        tone: "warn",
        kind: "Sign in",
        title: "Sign in to Tailscale",
        body:
          status.platform === "linux"
            ? "Tailscale is running, but this computer isn’t signed in to a tailnet. Sign in from a terminal, then check again."
            : "Tailscale is running, but this computer isn’t signed in to a tailnet. Open Tailscale and sign in, then check again.",
        ...(status.platform === "linux" ? { command: "sudo tailscale up" } : {}),
      };

    case "needs-approval": {
      const tailnet = status.tailnetName ?? "your tailnet";
      const host = status.hostName ?? "this computer";
      return {
        tone: "warn",
        kind: "Approval",
        title: "Waiting for approval in your tailnet",
        body: `An admin of ${tailnet} needs to approve this computer before it can join. If that’s you, approve ${host} on the Machines page.`,
        primaryLink: { label: "Open Machines", target: "admin-machines" },
      };
    }

    case "unknown":
      return unexpectedOutputNotice(code, ip, isClient);
  }
}

function unexpectedOutputNotice(
  code: FederationTailscaleDiagnosticCode | undefined,
  ip: string | undefined,
  isClient: boolean,
): TailscaleDeviceNotice {
  const firstSentence =
    code === "timeout"
      ? "Tailscale’s command line didn’t answer within 15 seconds."
      : code === "cli-launched-gui"
        ? "The Tailscale command opened its app instead of returning status. Confirm that Tailscale is connected in the app."
        : "Tailscale’s command line answered with something PwrAgent didn’t expect.";
  const directSentence = ip
    ? isClient
      ? ` This computer is on the tailnet at ${ip}, so it can still reach a gateway’s Direct address.`
      : ` You can use Direct over tailnet with this computer’s address (${ip}).`
    : " Direct over tailnet can work when this computer is on the tailnet.";
  return {
    tone: "warn",
    kind: "Tailscale",
    title: "PwrAgent couldn’t read Tailscale’s status",
    body: `${firstSentence}${directSentence} Check again, or copy the details for a bug report.`,
    showCopyDetails: true,
  };
}

export function tailscaleDeviceSummary(
  status: FederationTailscaleStatus | undefined,
  loading: boolean,
): TailscaleDeviceSummary {
  if (loading || !status) {
    return {
      mark: "off",
      line: "Checking Tailscale…",
      facts: "Looking for the local Tailscale installation",
    };
  }

  const versionText = status.version ? `Tailscale ${status.version}` : "Tailscale";

  switch (status.deviceState) {
    case "running": {
      const facts = [
        status.dnsName,
        status.tailnetIPv4,
        status.version ? `Tailscale ${status.version}` : undefined,
      ]
        .filter(Boolean)
        .join(" · ");
      return {
        mark: "ok",
        line: status.tailnetName
          ? `Connected to ${status.tailnetName}`
          : "Connected to tailnet",
        facts: facts || versionText,
      };
    }

    case "cli-blocked":
      if (status.tailnetIPv4) {
        return {
          mark: "ok",
          line: "On the tailnet",
          facts: `${status.tailnetIPv4} · found on this computer’s network interfaces · name unavailable`,
        };
      }
      return {
        mark: "warn",
        line: "Tailscale didn’t answer",
        facts: status.version ? versionText : status.cliPath ?? "Tailscale CLI",
      };

    case "not-installed":
      return {
        mark: "off",
        line: "Tailscale not found",
        facts:
          status.platform === "darwin"
            ? "Looked on PATH and in /Applications/Tailscale.app"
            : "Looked on PATH",
      };

    case "stopped":
      return { mark: "off", line: "Turned off", facts: versionText };

    case "starting":
      return { mark: "off", line: "Starting", facts: versionText };

    case "needs-login":
      return {
        mark: "warn",
        line: "Signed out",
        facts: `${versionText} is running`,
      };

    case "needs-approval": {
      const facts = [status.hostName, status.tailnetName]
        .filter(Boolean)
        .join(" · ");
      return {
        mark: "warn",
        line: "Waiting for approval",
        facts: facts || versionText,
      };
    }

    case "unknown":
      return { mark: "warn", line: "Status unavailable", facts: versionText };
  }
}

export function directRouteView(params: {
  status: FederationTailscaleStatus | undefined;
  listenHost: string;
  listenPort: number;
  advertisedEndpointsPinned: boolean;
}): DirectRouteView {
  const { status, listenHost, listenPort, advertisedEndpointsPinned } = params;
  const host = listenHost.trim();
  const hasAddress = hasTailnetAddress(status);

  if (!status || !hasAddress) {
    return {
      chipLabel: "Unavailable",
      chipTone: "muted",
      stateText: "Connect this computer to Tailscale first.",
      active: false,
      urls: [],
      showUseDirectButton: false,
      showAddToAdvertisedButton: false,
    };
  }

  const nameUrl =
    status.dnsName && status.magicDnsEnabled !== false
      ? `ws://${status.dnsName}:${listenPort}`
      : undefined;
  const ipUrl = status.tailnetIPv4
    ? `ws://${status.tailnetIPv4}:${listenPort}`
    : undefined;
  const preferredDirectUrl = nameUrl ?? ipUrl;

  if (isWildcardListenHost(host)) {
    const urls: TailscaleUrlRow[] = [];
    if (nameUrl) urls.push({ kind: "Name", url: nameUrl });
    if (ipUrl) urls.push({ kind: "Address", url: ipUrl });

    const suffixParts: string[] = [];
    if (status.deviceState === "cli-blocked") {
      suffixParts.push("The name appears once PwrAgent can read Tailscale.");
    } else if (status.magicDnsEnabled === false) {
      suffixParts.push("MagicDNS is off, so peers use the address.");
    }
    const suffix = suffixParts.length > 0 ? ` ${suffixParts.join(" ")}` : "";

    const meta = advertisedEndpointsPinned
      ? `Not in new invites: Advertised endpoints is set by hand.${suffix}`
      : `In new invites automatically. For a client already enrolled, add one of these to its Gateway endpoints.${suffix}`;

    return {
      chipLabel: "Configured",
      chipTone: "muted",
      stateText: `Listener address: 0.0.0.0:${listenPort}`,
      active: true,
      urls,
      meta,
      showUseDirectButton: false,
      showAddToAdvertisedButton: advertisedEndpointsPinned && Boolean(preferredDirectUrl),
      preferredDirectUrl,
    };
  }

  if (status.tailnetIPv4 && host.toLowerCase() === status.tailnetIPv4.toLowerCase()) {
    return {
      chipLabel: "Configured",
      chipTone: "muted",
      stateText: `Listener address: ${status.tailnetIPv4}:${listenPort}`,
      active: true,
      urls: ipUrl ? [{ kind: "Address", url: ipUrl }] : [],
      meta: advertisedEndpointsPinned
        ? "Not in new invites: Advertised endpoints is set by hand."
        : "In new invites automatically. For a client already enrolled, add this to its Gateway endpoints.",
      showUseDirectButton: false,
      showAddToAdvertisedButton: advertisedEndpointsPinned && Boolean(ipUrl),
      preferredDirectUrl: ipUrl,
    };
  }

  const serveRunningNote =
    status.serve.state !== "off" ? " Serve keeps working." : "";
  const directExposure = `Allows connections from your tailnet and local network. Each peer still needs an invite.${serveRunningNote}`;

  if (isLoopbackListenHost(host)) {
    return {
      chipLabel: "Off",
      chipTone: "muted",
      stateText: `The gateway accepts connections from this computer only (${host}).`,
      active: false,
      urls: [],
      meta: directExposure,
      showUseDirectButton: true,
      showAddToAdvertisedButton: false,
      preferredDirectUrl,
    };
  }

  return {
    chipLabel: "Off",
    chipTone: "muted",
    stateText: `The gateway listens on ${host} only, which tailnet peers can’t reach.`,
    active: false,
    urls: [],
    meta: directExposure,
    showUseDirectButton: true,
    showAddToAdvertisedButton: false,
    preferredDirectUrl,
  };
}

export function serveUnavailableText(
  status: FederationTailscaleStatus | undefined,
): string {
  if (!status) return "Checking Tailscale…";
  switch (status.deviceState) {
    case "cli-blocked":
      return status.platform === "darwin"
        ? "Needs Tailscale’s command line, which macOS is blocking."
        : "Needs Tailscale’s command line, which PwrAgent couldn’t run.";
    case "not-installed":
      return "Needs Tailscale.";
    case "needs-login":
      return "Sign in to Tailscale first.";
    case "needs-approval":
      return "Available once this computer is approved.";
    case "stopped":
    case "starting":
      return "Turn on Tailscale first.";
    case "unknown":
      return "Needs Tailscale’s status, which PwrAgent couldn’t read.";
    case "running":
      return "";
  }
}

export function serveRouteView(params: {
  status: FederationTailscaleStatus | undefined;
  listenPort: number;
}): ServeRouteView {
  const { status, listenPort } = params;

  if (!status || status.deviceState !== "running") {
    return {
      chipLabel: "Unavailable",
      chipTone: "muted",
      stateText: serveUnavailableText(status),
      active: false,
      stalePort: false,
      showOperatorNotice: false,
      canSetup: false,
      canRepoint: false,
      canRemove: false,
    };
  }

  const magicDnsOff = status.magicDnsEnabled === false || !status.dnsName;
  const httpsOff = status.httpsCertificatesEnabled === false;

  if (status.serve.state === "on") {
    const funnelNote = status.serve.funnel ? " · also public through Funnel" : "";
    return {
      chipLabel: "Configured",
      chipTone: "muted",
      stateText: `Forwards to 127.0.0.1:${listenPort}${funnelNote}`,
      active: true,
      stalePort: false,
      activeUrl: status.gatewayUrl,
      showOperatorNotice: Boolean(status.operatorRequired),
      canSetup: false,
      canRepoint: false,
      canRemove: true,
      meta: "In new invites automatically, ahead of Direct.",
    };
  }

  if (status.serve.state === "stale-port") {
    const proxyLabel = status.serve.proxyPort !== undefined
      ? `port ${status.serve.proxyPort}`
      : "another port";
    return {
      chipLabel: "Out of date",
      chipTone: "warn",
      stateText: `Tailscale forwards to ${proxyLabel}, but PwrAgent listens on ${listenPort}. Peers using this address can’t connect.`,
      active: true,
      stalePort: true,
      activeUrl: status.gatewayUrl,
      showOperatorNotice: Boolean(status.operatorRequired),
      canSetup: false,
      canRepoint: true,
      canRemove: true,
    };
  }

  if (magicDnsOff || httpsOff) {
    return {
      chipLabel: "Needs setup",
      chipTone: "warn",
      stateText: "Turn these on in your tailnet’s DNS settings, then check again.",
      active: false,
      stalePort: false,
      checks: [
        {
          label: "MagicDNS",
          passed: !magicDnsOff,
          linkLabel: "Open DNS settings",
          linkTarget: "admin-dns",
        },
        {
          label: "HTTPS certificates",
          passed: !httpsOff,
          linkLabel: "Open DNS settings",
          linkTarget: "admin-dns",
        },
      ],
      showOperatorNotice: false,
      canSetup: false,
      canRepoint: false,
      canRemove: false,
      meta: "Direct over tailnet doesn’t need either.",
    };
  }

  if (status.operatorRequired) {
    return {
      chipLabel: "Needs permission",
      chipTone: "warn",
      stateText: "Tailscale refused the change.",
      active: false,
      stalePort: false,
      previewUrl: status.gatewayUrl,
      showOperatorNotice: true,
      canSetup: false,
      canRepoint: false,
      canRemove: false,
    };
  }

  return {
    chipLabel: "Off",
    chipTone: "muted",
    stateText: "Not set up.",
    active: false,
    stalePort: false,
    previewUrl: status.gatewayUrl,
    showOperatorNotice: false,
    canSetup: true,
    canRepoint: false,
    canRemove: false,
    meta: `Tailscale forwards /pwragent-federation on port 443 to this gateway on 127.0.0.1:${listenPort}. Other Serve paths stay as they are.`,
  };
}

export function funnelRouteView(params: {
  status: FederationTailscaleStatus | undefined;
}): FunnelRouteView {
  const { status } = params;

  if (!status || status.deviceState !== "running") {
    return {
      disclosureMeta: "Funnel · Unavailable",
      lockedOpen: false,
      chipLabel: "Unavailable",
      chipTone: "muted",
      stateText: serveUnavailableText(status),
      active: false,
      showOperatorNotice: false,
      canMakePublic: false,
      canMakePrivate: false,
    };
  }

  if (status.serve.state !== "off" && status.serve.funnel) {
    return {
      disclosureMeta: "Funnel · On · public",
      lockedOpen: true,
      chipLabel: "Public",
      chipTone: "warn",
      stateText: "Reachable from the internet.",
      active: true,
      activeUrl: status.gatewayUrl,
      showOperatorNotice: Boolean(status.operatorRequired),
      canMakePublic: false,
      canMakePrivate: true,
      meta: "Same address as Serve, now also reachable off the tailnet. Give it to devices that can’t join your tailnet; peers without an invite are refused.",
    };
  }

  const magicDnsOff = status.magicDnsEnabled === false || !status.dnsName;
  const httpsOff = status.httpsCertificatesEnabled === false;
  const funnelDisallowed = status.funnelAllowed === false;

  if (magicDnsOff || httpsOff || funnelDisallowed) {
    const onlyAclBlocked = !magicDnsOff && !httpsOff && funnelDisallowed;
    return {
      disclosureMeta: onlyAclBlocked ? "Funnel · Not allowed" : "Funnel · Needs setup",
      lockedOpen: false,
      chipLabel: onlyAclBlocked ? "Not allowed" : "Needs setup",
      chipTone: "warn",
      stateText: "Funnel needs these in your tailnet.",
      active: false,
      checks: [
        {
          label: "MagicDNS",
          passed: !magicDnsOff,
          linkLabel: "Open DNS settings",
          linkTarget: "admin-dns",
        },
        {
          label: "HTTPS certificates",
          passed: !httpsOff,
          linkLabel: "Open DNS settings",
          linkTarget: "admin-dns",
        },
        {
          label: "Funnel allowed by tailnet policy",
          passed: !funnelDisallowed,
          linkLabel: "Open access controls",
          linkTarget: "admin-acls",
        },
      ],
      showOperatorNotice: false,
      canMakePublic: false,
      canMakePrivate: false,
    };
  }

  if (status.operatorRequired) {
    return {
      disclosureMeta: "Funnel · Needs permission",
      lockedOpen: false,
      chipLabel: "Needs permission",
      chipTone: "warn",
      stateText: "Tailscale refused the change.",
      active: false,
      showOperatorNotice: true,
      canMakePublic: false,
      canMakePrivate: false,
    };
  }

  return {
    disclosureMeta: "Funnel · Off",
    lockedOpen: false,
    chipLabel: "Off",
    chipTone: "muted",
    stateText: "Public internet access through Funnel is off.",
    active: false,
    showOperatorNotice: false,
    canMakePublic: true,
    canMakePrivate: false,
    meta: "For devices that can’t join your tailnet. Sets up Serve too, if it isn’t already.",
  };
}

export function classifyGatewayEndpoint(
  url: string,
  cloudflareEndpoint?: string,
): GatewayEndpointKind {
  const parsed = parseFederationGatewayEndpoint(url);
  if (!parsed) return "Other";
  if (parsed.scheme === "ssh") return "SSH";

  if (cloudflareEndpoint?.trim()) {
    const cf = parseFederationGatewayEndpoint(cloudflareEndpoint);
    if (cf && cf.hostPort === parsed.hostPort) {
      return "Cloudflare";
    }
  }

  const bareHost = parsed.host.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    bareHost.endsWith(".ts.net")
    || isTailnetIpv4(bareHost)
    || bareHost.startsWith("fd7a:115c:a1e0:")
  ) {
    return "Tailnet";
  }

  if (
    bareHost.endsWith(".local")
    || bareHost === "localhost"
    || bareHost === "127.0.0.1"
    || bareHost === "::1"
    || isRfc1918OrLinkLocalIpv4(bareHost)
    || bareHost.startsWith("fe80:")
  ) {
    return "Local network";
  }

  return "Other";
}

function isTailnetIpv4(host: string): boolean {
  const octets = host.split(".");
  if (octets.length !== 4 || octets[0] !== "100") return false;
  const second = Number(octets[1]);
  return Number.isInteger(second) && second >= 64 && second <= 127;
}

function isRfc1918OrLinkLocalIpv4(host: string): boolean {
  const octets = host.split(".");
  if (octets.length !== 4) return false;
  const nums = octets.map((part) => (/^\d+$/.test(part) ? Number(part) : -1));
  if (nums.some((n) => n < 0 || n > 255)) return false;
  const [a, b] = nums;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  return false;
}

export function tailscaleDiagnosticCommandLine(
  command: FederationTailscaleDiagnosticCommand,
): string {
  switch (command) {
    case "version":
      return "tailscale --version";
    case "status":
      return "tailscale status --json --peers=false";
    case "serve-status":
      return "tailscale serve status --json";
    case "serve":
      return "tailscale serve --bg --yes --set-path=/pwragent-federation";
    case "funnel":
      return "tailscale funnel --bg --yes --set-path=/pwragent-federation";
  }
}

export function tailscaleAppVariantLabel(
  status: FederationTailscaleStatus,
): string {
  const variant =
    status.appVariant === "app-store"
      ? "App Store"
      : status.appVariant === "standalone"
        ? "Standalone"
        : "Unknown";
  return status.cliPath ? `${variant} · ${status.cliPath}` : variant;
}

export function tailscaleInterfaceSummary(
  status: FederationTailscaleStatus,
): string {
  if (status.tailnetIPv4 && status.tailnetIPv6) return "found · IPv4 and IPv6";
  if (status.tailnetIPv4) return "found · IPv4";
  if (status.tailnetIPv6) return "found · IPv6";
  return "not found";
}

export function formatTailscaleDiagnosticText(
  status: FederationTailscaleStatus,
): string {
  const diag = status.diagnostic;
  return [
    `result=${diag?.code ?? status.deviceState}`,
    `platform=${status.platform}`,
    `app=${status.appVariant ?? "unknown"}`,
    `cli=${status.cliPath ?? "not-found"}`,
    `command=${diag ? tailscaleDiagnosticCommandLine(diag.command) : "none"}`,
    `interface=${tailscaleInterfaceSummary(status)}`,
    `version=${status.version ?? "unknown"}`,
    `checked=${diag?.checkedAt ?? ""}`,
  ].join("\n");
}

/**
 * Strips port and `::ffff:` IPv4-mapped IPv6 prefix from an observed socket
 * address (e.g. `[::ffff:100.64.0.9]:51234` → `100.64.0.9`).
 */
export function normalizeObservedIpAddress(raw: string | undefined): string {
  if (!raw) return "";
  let value = raw.trim();
  if (!value) return "";
  if (value.startsWith("[")) {
    const closeBracket = value.indexOf("]");
    if (closeBracket !== -1) {
      value = value.slice(1, closeBracket);
    }
  } else {
    const firstColon = value.indexOf(":");
    const lastColon = value.lastIndexOf(":");
    if (firstColon !== -1 && firstColon === lastColon) {
      value = value.slice(0, firstColon);
    }
  }
  const zoneIdx = value.indexOf("%");
  if (zoneIdx !== -1) {
    value = value.slice(0, zoneIdx);
  }
  if (value.toLowerCase().startsWith("::ffff:")) {
    value = value.slice(7);
  }
  return value.toLowerCase();
}

function isIpv6Ula(ip: string): boolean {
  // fc00::/7 => first byte 0xfc or 0xfd
  return /^f[cd][0-9a-f]{2}:/i.test(ip);
}

function isIpv6LinkLocal(ip: string): boolean {
  // fe80::/10 => fe80..febf
  return /^fe[89ab][0-9a-f]:/i.test(ip);
}

function isLoopbackIp(ip: string): boolean {
  return ip === "::1" || ip === "localhost" || /^127\./.test(ip);
}

/**
 * Attributes incoming active gateway connections to their Tailscale/Direct
 * route. Outgoing connections and bare loopback connections without a proxy
 * `via` header are excluded.
 */
export function attributeActiveConnections(params: {
  activeConnections?: readonly FederationActiveConnection[];
  peers?: readonly FederationPeerSummary[];
}): AttributedConnection[] {
  const peerLabelById = new Map(
    (params.peers ?? []).map((peer) => [peer.id, peer.label?.trim() || peer.id]),
  );
  const attributed: AttributedConnection[] = [];
  for (const conn of params.activeConnections ?? []) {
    if (conn.direction !== "incoming") continue;
    const label = peerLabelById.get(conn.peerId) ?? conn.peerId;
    const address = normalizeObservedIpAddress(
      conn.reportedClientAddress || conn.remoteAddress,
    );
    if (conn.via === "tailscale-serve") {
      attributed.push({ peerId: conn.peerId, label, route: "serve", address });
      continue;
    }
    if (conn.via === "tailscale-funnel") {
      attributed.push({ peerId: conn.peerId, label, route: "funnel", address });
      continue;
    }
    if (conn.via === "cloudflare-tunnel") {
      attributed.push({ peerId: conn.peerId, label, route: "cloudflare", address });
      continue;
    }
    if (!address || isLoopbackIp(address)) {
      continue;
    }
    if (isTailnetIpv4(address) || address.startsWith("fd7a:115c:a1e0:")) {
      attributed.push({ peerId: conn.peerId, label, route: "direct-tailnet", address });
      continue;
    }
    if (
      isRfc1918OrLinkLocalIpv4(address)
      || isIpv6LinkLocal(address)
      || isIpv6Ula(address)
    ) {
      attributed.push({ peerId: conn.peerId, label, route: "direct-lan", address });
      continue;
    }
    attributed.push({ peerId: conn.peerId, label, route: "direct-other", address });
  }
  return attributed;
}

function formatCheckTime(iso: string | undefined): string {
  if (!iso) return "just now";
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return "just now";
  try {
    return new Date(parsed).toLocaleTimeString([], {
      hour: "numeric",
      minute: "2-digit",
    });
  } catch {
    return "just now";
  }
}

/**
 * Computes the route chip and verify line for a configured Direct or Serve
 * route using the exact precedence from the UX spec:
 * 1. Attributed live peer connections -> `In use · N connected` (`ok`)
 * 2. Stale Serve port -> `Out of date` (`warn`)
 * 3. `wrong-server` probe -> `Wrong server` (`err`)
 * 4. `not-answering` probe -> `Not answering` (`warn`)
 * 5. `verified` probe -> `Verified here` (`ok`)
 * 6. `checking` -> `Checking…` (`muted`)
 * 7. Unchecked configured route -> `Configured` (`muted`)
 */
export function routeCheckView(params: {
  routeKind: "direct" | "serve";
  listenPort: number;
  stalePort?: boolean;
  checking: boolean;
  probes: readonly FederationRouteProbeResult[];
  attributedConnections: readonly AttributedConnection[];
}): RouteCheckViewResult {
  const {
    routeKind,
    listenPort,
    stalePort,
    checking,
    probes,
    attributedConnections,
  } = params;

  const matchingConnections = attributedConnections.filter((conn) =>
    routeKind === "serve"
      ? conn.route === "serve"
      : conn.route === "direct-tailnet"
        || conn.route === "direct-lan"
        || conn.route === "direct-other",
  );

  const verifiedProbes = probes.filter((probe) => probe.status === "verified");
  const remoteVerifiedProbe = probes.find(
    (probe) => probe.remoteConfirmation?.status === "verified",
  );
  const remoteWrongServerProbe = probes.find(
    (probe) => probe.remoteConfirmation?.status === "wrong-server",
  );
  const remoteNotAnsweringProbe = probes.find(
    (probe) => probe.remoteConfirmation?.status === "not-answering",
  );
  const wrongServerProbe =
    probes.find((probe) => probe.status === "wrong-server")
    ?? remoteWrongServerProbe;
  const notAnsweringProbe = probes.find((probe) => probe.status === "not-answering");

  if (matchingConnections.length > 0) {
    const count = matchingConnections.length;
    let peerSummary: string;
    if (count === 1) {
      const only = matchingConnections[0]!;
      const networkSuffix =
        only.route === "direct-lan" ? " (local network)" : "";
      peerSummary = only.address
        ? `${only.label} is connected through this route from ${only.address}${networkSuffix}.`
        : `${only.label} is connected through this route.`;
    } else {
      const parts = matchingConnections.map((conn) => {
        const suffix = conn.route === "direct-lan" ? " (local network)" : "";
        return conn.address
          ? `${conn.label} from ${conn.address}${suffix}`
          : conn.label;
      });
      const joined =
        parts.length === 2
          ? `${parts[0]} and ${parts[1]}`
          : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
      peerSummary = `Connected through this route: ${joined}.`;
    }
    const remoteSuffix = remoteVerifiedProbe?.remoteConfirmation
      ? ` Also confirmed remotely from ${remoteVerifiedProbe.remoteConfirmation.peerLabel} at ${formatCheckTime(remoteVerifiedProbe.remoteConfirmation.checkedAt)}.`
      : "";
    const verifiedSuffix =
      verifiedProbes.length > 0 && !remoteSuffix
        ? ` ${
            verifiedProbes.length > 1
              ? "Both addresses also answered"
              : "This address also answered"
          } a check from this computer at ${formatCheckTime(verifiedProbes[0]!.checkedAt)}.`
        : "";
    return {
      chipLabel: `In use · ${count} connected`,
      chipTone: "ok",
      verifyText: `${peerSummary}${remoteSuffix}${verifiedSuffix}`,
      showCheckAgain: false,
      severity: "in-use",
    };
  }

  if (routeKind === "serve" && stalePort) {
    return {
      chipLabel: "Out of date",
      chipTone: "warn",
      showCheckAgain: false,
      severity: "stale-port",
    };
  }

  if (wrongServerProbe) {
    const remoteNote =
      wrongServerProbe.status !== "wrong-server"
      && wrongServerProbe.remoteConfirmation
        ? ` when checked from ${wrongServerProbe.remoteConfirmation.peerLabel}`
        : "";
    return {
      chipLabel: "Wrong server",
      chipTone: "err",
      verifyText: `Something answered at ${wrongServerProbe.url}${remoteNote}, but not this PwrAgent. Another app or PwrAgent profile may be using port ${listenPort}.`,
      showCheckAgain: true,
      severity: "wrong-server",
    };
  }

  if (notAnsweringProbe) {
    let detail =
      `Nothing answered at ${notAnsweringProbe.url} within 3 seconds. Federation may still be starting, or the port is blocked on this computer.`;
    if (notAnsweringProbe.reason === "tls") {
      detail = "Tailscale's HTTPS certificate wasn't accepted.";
    } else if (routeKind === "serve") {
      detail = "Tailscale Serve may point at an old port.";
    }
    return {
      chipLabel: "Not answering",
      chipTone: "warn",
      verifyText: detail,
      showCheckAgain: true,
      severity: "not-answering",
    };
  }

  if (remoteVerifiedProbe?.remoteConfirmation) {
    const { peerLabel, checkedAt } = remoteVerifiedProbe.remoteConfirmation;
    const localNote =
      verifiedProbes.length > 0 ? " (also verified from this computer)" : "";
    return {
      chipLabel: "Verified remotely",
      chipTone: "ok",
      verifyText: `Confirmed from ${peerLabel} at ${formatCheckTime(checkedAt)}${localNote}.`,
      showCheckAgain: false,
      severity: "verified",
    };
  }

  if (verifiedProbes.length > 0) {
    const scope =
      verifiedProbes.length > 1 ? "both addresses" : "this address";
    const remoteFailureNote = remoteNotAnsweringProbe?.remoteConfirmation
      ? ` ${remoteNotAnsweringProbe.remoteConfirmation.peerLabel} couldn't reach ${remoteNotAnsweringProbe.url} — a firewall may be blocking other computers.`
      : " A firewall can still block other computers; a connected peer is the final check.";
    return {
      chipLabel: "Verified here",
      chipTone: "ok",
      verifyText: `Answered as this PwrAgent at ${scope}, checked from this computer at ${formatCheckTime(verifiedProbes[0]!.checkedAt)}.${remoteFailureNote}`,
      showCheckAgain: Boolean(remoteNotAnsweringProbe),
      severity: "verified",
    };
  }

  if (checking) {
    return {
      chipLabel: "Checking…",
      chipTone: "muted",
      showCheckAgain: false,
      severity: "checking",
    };
  }

  return {
    chipLabel: "Configured",
    chipTone: "muted",
    verifyText: "Not checked yet.",
    showCheckAgain: false,
    severity: "configured",
  };
}

export function clientEndpointChipView(
  status: FederationEndpointStatus | undefined,
): ClientEndpointChipView | undefined {
  if (!status) return undefined;
  if (status.state === "active") {
    return { label: "In use", tone: "ok" };
  }
  if (status.state === "connecting") {
    return { label: "Connecting…", tone: "muted" };
  }
  if (status.state === "failed") {
    return {
      label: "Not answering",
      tone: "warn",
      ...(status.lastError ? { errorMeta: status.lastError } : {}),
    };
  }
  return undefined;
}
