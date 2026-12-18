import type {
  FederationConnectionVia,
  FederationEndpointStatus,
  FederationPairCandidate,
  FederationPairClaimErrorCode,
  FederationPairingSessionSnapshot,
  FederationPeerRole,
  FederationRouteProbeResult,
  FederationTailscaleStatus,
} from "@pwragent/shared/contracts/federation";
import { FEDERATION_PAIRING_DEFAULT_PORT } from "@pwragent/shared/federation-pairing";
import type { DesktopFederationMode } from "@pwragent/shared/contracts/settings";
import { isLoopbackListenHost } from "../federation-tailscale-view";
import type { GuidedRailStep } from "./GuidedSetupFrame";

export type FederationPairHostStep = "route" | "code" | "connected";
export type FederationPairHostRouteChoice = "direct" | "serve";
export type FederationPairJoinStep =
  | "input"
  | "connecting"
  | "connected"
  | "paired-not-connected";

export type ServeChoiceAvailability =
  | { ready: true; hint: string }
  | { ready: false; reason: string };

export type HostPairAddressRow = {
  id: string;
  address: string;
  routeLabel: string;
  probe?: FederationRouteProbeResult;
};

export type HostSessionStatusTone = "default" | "warn" | "err" | "ok";

export type HostSessionStatusView = {
  tone: HostSessionStatusTone;
  spinner: boolean;
  lead?: string;
  text: string;
  showNewCode: boolean;
  codeVoid: boolean;
};

export type JoinClaimErrorView = {
  field: "computer" | "code" | "footer" | "fallback";
  tone: "err" | "warn";
  message: string;
  focusTarget: "computer" | "code" | "connect" | "fallback";
  keepAndSelectCode: boolean;
  clearCode: boolean;
  openFallback: boolean;
};

export function hasConfiguredGatewayRoute(params: {
  mode: DesktopFederationMode;
  listenHost: string;
  serveState?: "off" | "on" | "stale-port";
}): boolean {
  if (params.mode !== "gateway" && params.mode !== "dual") {
    return false;
  }
  const directConfigured = !isLoopbackListenHost(params.listenHost);
  const serveConfigured =
    params.serveState === "on" || params.serveState === "stale-port";
  return directConfigured || serveConfigured;
}

export function initialHostPairingStep(params: {
  mode: DesktopFederationMode;
  listenHost: string;
  serveState?: "off" | "on" | "stale-port";
  startAt?: "route" | "code";
}): FederationPairHostStep {
  if (params.startAt === "route") return "route";
  if (
    params.startAt === "code"
    && (params.mode === "gateway" || params.mode === "dual")
  ) {
    return "code";
  }
  return hasConfiguredGatewayRoute(params) ? "code" : "route";
}

export function defaultHostRouteChoice(params: {
  listenHost: string;
  serveState?: "off" | "on" | "stale-port";
}): FederationPairHostRouteChoice {
  const serveConfigured =
    params.serveState === "on" || params.serveState === "stale-port";
  if (serveConfigured && isLoopbackListenHost(params.listenHost)) {
    return "serve";
  }
  return "direct";
}

export function evaluateServeChoiceAvailability(
  status: FederationTailscaleStatus | undefined,
): ServeChoiceAvailability {
  if (!status || status.deviceState === "not-installed" || status.deviceState === "stopped" || status.deviceState === "needs-login" || status.deviceState === "needs-approval" || status.deviceState === "starting") {
    return {
      ready: false,
      reason: "Tailscale isn't running on this computer.",
    };
  }
  if (status.deviceState === "cli-blocked") {
    if (status.platform === "darwin") {
      return {
        ready: false,
        reason:
          "Needs Tailscale's command line, which macOS is blocking. Direct needs none of this.",
      };
    }
    return {
      ready: false,
      reason:
        "Needs Tailscale's command line, which PwrAgent can't run right now. Direct needs none of this.",
    };
  }
  if (status.deviceState !== "running") {
    return {
      ready: false,
      reason: "Tailscale isn't running on this computer.",
    };
  }
  const tailnetLabel = status.tailnetName || "your tailnet";
  if (
    status.magicDnsEnabled === false
    || status.httpsCertificatesEnabled === false
    || !status.dnsName
  ) {
    return {
      ready: false,
      reason: `Turn on MagicDNS and HTTPS certificates for ${tailnetLabel} first. Direct needs neither.`,
    };
  }
  return {
    ready: true,
    hint: `MagicDNS and HTTPS certificates are on for ${tailnetLabel}.`,
  };
}

export function buildHostRailSteps(params: {
  step: FederationPairHostStep;
  skippedRouteStep: boolean;
  routeChoice: FederationPairHostRouteChoice;
}): GuidedRailStep[] {
  const routeLabel =
    params.routeChoice === "serve" ? "Tailscale Serve" : "Direct over tailnet";
  const step1Label =
    params.skippedRouteStep || params.step !== "route"
      ? routeLabel
      : "This computer";
  return [
    { label: step1Label },
    { label: "Pairing code" },
    { label: "Connected" },
  ];
}

export function hostStepIndex(step: FederationPairHostStep): number {
  if (step === "route") return 0;
  if (step === "code") return 1;
  return 2;
}

export function formatCountdownMmSs(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1_000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

/**
 * Returns an accessible countdown milestone announcement only when crossing
 * the 1-minute or 30-second mark (never every second).
 */
export function countdownAnnouncementMilestone(
  previousRemainingMs: number | undefined,
  currentRemainingMs: number,
): string | undefined {
  if (previousRemainingMs === undefined) return undefined;
  if (previousRemainingMs > 60_000 && currentRemainingMs <= 60_000 && currentRemainingMs > 30_000) {
    return "1 minute left";
  }
  if (previousRemainingMs > 30_000 && currentRemainingMs <= 30_000 && currentRemainingMs > 0) {
    return "30 seconds left";
  }
  return undefined;
}

export function hostSessionStatusView(params: {
  session: FederationPairingSessionSnapshot | null;
  claimedElapsedMs?: number;
}): HostSessionStatusView {
  const session = params.session;
  if (!session) {
    return {
      tone: "default",
      spinner: true,
      text: "Waiting for the other computer…",
      showNewCode: false,
      codeVoid: false,
    };
  }
  if (session.state === "locked") {
    return {
      tone: "err",
      spinner: false,
      lead: "This code stopped working",
      text: "after 5 wrong tries. Make a new code to try again.",
      showNewCode: true,
      codeVoid: true,
    };
  }
  if (session.state === "expired") {
    return {
      tone: "err",
      spinner: false,
      lead: "This code expired.",
      text: "Codes last 5 minutes.",
      showNewCode: true,
      codeVoid: true,
    };
  }
  if (session.state === "cancelled") {
    return {
      tone: "err",
      spinner: false,
      lead: "Pairing stopped",
      text: "on this computer.",
      showNewCode: true,
      codeVoid: true,
    };
  }
  if (session.state === "claimed") {
    const elapsed = params.claimedElapsedMs ?? 0;
    if (elapsed >= 15_000) {
      return {
        tone: "warn",
        spinner: true,
        text: "A computer entered the code. Waiting for it to connect…",
        showNewCode: false,
        codeVoid: false,
      };
    }
    const ip = session.claimedBy?.remoteAddress;
    return {
      tone: "default",
      spinner: true,
      lead: ip
        ? `A computer at ${ip} entered the code.`
        : "A computer entered the code.",
      text: "Connecting…",
      showNewCode: false,
      codeVoid: false,
    };
  }
  if (session.lastWrongAttempt && session.attemptsLeft < 5) {
    const ip = session.lastWrongAttempt.remoteAddress;
    const triesWord = session.attemptsLeft === 1 ? "try" : "tries";
    return {
      tone: "warn",
      spinner: false,
      lead: "A wrong code was entered",
      text: `${ip ? `from ${ip}. ` : ""}${session.attemptsLeft} ${triesWord} left before this code stops working.`,
      showNewCode: false,
      codeVoid: false,
    };
  }
  return {
    tone: "default",
    spinner: true,
    text: "Waiting for the other computer…",
    showNewCode: false,
    codeVoid: false,
  };
}

function isLanIpv4(host: string): boolean {
  const parts = host.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts as [number, number, number, number];
  return (
    a === 10
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 169 && b === 254)
  );
}

/**
 * Builds the up-to-4 copyable host address rows for Step 2. Never includes
 * Funnel (same name as Serve). Includes Cloudflare Access when an explicit
 * public URL is configured and Cloudflare ingress is enabled.
 */
export function buildHostPairAddresses(params: {
  tailscaleStatus?: FederationTailscaleStatus;
  listenHost: string;
  listenPort: number;
  advertisedEndpointsPreview?: readonly string[];
  routeProbes?: readonly FederationRouteProbeResult[];
  cloudflarePublicUrl?: string;
}): HostPairAddressRow[] {
  const rows: HostPairAddressRow[] = [];
  const directActive = !isLoopbackListenHost(params.listenHost);
  const serveActive =
    params.tailscaleStatus?.serve.state === "on"
    || params.tailscaleStatus?.serve.state === "stale-port";
  const probesByKind = new Map(
    (params.routeProbes ?? []).map((probe) => [probe.kind, probe]),
  );
  const portSuffix =
    params.listenPort !== FEDERATION_PAIRING_DEFAULT_PORT
      ? `:${params.listenPort}`
      : "";

  if (directActive) {
    if (params.tailscaleStatus?.connected && params.tailscaleStatus.dnsName) {
      rows.push({
        id: "direct-dns",
        address: `${params.tailscaleStatus.dnsName}${portSuffix}`,
        routeLabel: "Direct",
        probe: probesByKind.get("direct-dns"),
      });
    }
    if (
      params.tailscaleStatus?.tailnetIPv4
      && (params.tailscaleStatus.connected
        || params.tailscaleStatus.addressSource === "interface")
    ) {
      rows.push({
        id: "direct-ipv4",
        address: `${params.tailscaleStatus.tailnetIPv4}${portSuffix}`,
        routeLabel: "Direct",
        probe: probesByKind.get("direct-ipv4"),
      });
    }
    const preview = params.advertisedEndpointsPreview ?? [];
    for (const endpoint of preview) {
      try {
        const parsed = new URL(endpoint);
        const host = parsed.hostname;
        if (
          host !== params.tailscaleStatus?.tailnetIPv4
          && isLanIpv4(host)
          && !rows.some((r) => r.id === "direct-lan")
        ) {
          rows.push({
            id: "direct-lan",
            address: `${host}${portSuffix}`,
            routeLabel: "Local network",
            probe: probesByKind.get("direct-lan"),
          });
          break;
        }
      } catch {
        // Ignore unparseable endpoints.
      }
    }
  }

  if (
    rows.length === 0
    && serveActive
    && params.tailscaleStatus?.connected
    && params.tailscaleStatus.dnsName
  ) {
    rows.push({
      id: "serve",
      address: params.tailscaleStatus.dnsName,
      routeLabel: "Serve",
      probe: probesByKind.get("serve"),
    });
  }

  const cfPublic = params.cloudflarePublicUrl?.trim();
  if (cfPublic && rows.length < 4) {
    try {
      const parsed = new URL(cfPublic.includes("://") ? cfPublic : `https://${cfPublic}`);
      if (parsed.protocol === "wss:" || parsed.protocol === "https:") {
        const cleanPath =
          parsed.pathname && parsed.pathname !== "/"
            ? parsed.pathname.replace(/\/+$/, "")
            : "";
        const httpsAddress = `https://${parsed.host}${cleanPath}`;
        const cfHostnameLower = parsed.hostname.toLowerCase();
        const alreadyListed = rows.some((row) => {
          if (row.address.toLowerCase() === httpsAddress.toLowerCase()) {
            return true;
          }
          try {
            const rowUrl = new URL(
              row.address.includes("://") ? row.address : `https://${row.address}`,
            );
            return rowUrl.hostname.toLowerCase() === cfHostnameLower;
          } catch {
            return false;
          }
        });
        if (!alreadyListed) {
          rows.push({
            id: "cloudflare-access",
            address: httpsAddress,
            routeLabel: "Cloudflare Access",
          });
        }
      }
    } catch {
      // Ignore malformed public URL.
    }
  }

  return rows.slice(0, 4);
}

export function formatRoleLabel(role: FederationPeerRole | undefined): string {
  return role === "full" ? "Full access" : "Contained";
}

export function formatRouteLabelForConnection(params: {
  via?: FederationConnectionVia;
  remoteAddress?: string;
}): string {
  if (params.via === "tailscale-serve") return "Tailscale Serve";
  if (params.via === "tailscale-funnel") return "Tailscale Funnel";
  if (params.via === "cloudflare-tunnel") return "Cloudflare Access";
  const ip = (params.remoteAddress ?? "")
    .replace(/^::ffff:/i, "")
    .replace(/^\[([^\]]+)\](?::\d+)?$/, "$1")
    .replace(/:\d+$/, "");
  if (ip && isLanIpv4(ip)) {
    return "Direct (local network)";
  }
  return "Direct over tailnet";
}

export function buildJoinRailSteps(params: {
  step: FederationPairJoinStep;
  hostLabel?: string;
  formattedCode?: string;
  viaFullInvite?: boolean;
}): GuidedRailStep[] {
  if (params.viaFullInvite) {
    return [{ label: "Full invite" }, { label: params.step === "connected" ? "Connected" : "Connection" }];
  }
  const step1Label =
    params.step !== "input" && params.hostLabel && params.formattedCode
      ? `${params.hostLabel} · ${params.formattedCode}`
      : "Computer and code";
  return [{ label: step1Label }, { label: "Connected" }];
}

export function joinStepIndex(step: FederationPairJoinStep): number {
  return step === "input" ? 0 : 1;
}

/**
 * Auto-selects a tailnet device only when exactly one online device is
 * currently advertising an open pairing session.
 */
export function autoSelectJoinCandidate(
  candidates: readonly FederationPairCandidate[],
): string | undefined {
  const showing = candidates.filter((candidate) => candidate.showingCode);
  return showing.length === 1 ? showing[0]!.id : undefined;
}

export function mapJoinClaimError(params: {
  errorCode: FederationPairClaimErrorCode;
  hostName: string;
  attemptsLeft?: number;
  triedUrls?: readonly string[];
  reason?: string;
}): JoinClaimErrorView {
  const name = params.hostName || "that computer";
  switch (params.errorCode) {
    case "unreachable": {
      const tried = (params.triedUrls ?? []).slice(0, 3);
      const triedClause =
        tried.length === 1
          ? ` Tried ${tried[0]} for 6 seconds.`
          : tried.length > 1
            ? ` Tried ${tried.slice(0, -1).join(", ")} and ${tried[tried.length - 1]} for 6 seconds.`
            : "";
      return {
        field: "computer",
        tone: "err",
        message: `Couldn't reach ${name}.${triedClause} Check that PwrAgent is open there and showing a code.`,
        focusTarget: "computer",
        keepAndSelectCode: false,
        clearCode: false,
        openFallback: false,
      };
    }
    case "wrong-server":
      return {
        field: "computer",
        tone: "err",
        message: `Something answered at ${name}, but not a PwrAgent showing a code. Check the address and port. If that computer runs a PwrAgent from before pairing codes, paste a full invite instead.`,
        focusTarget: "computer",
        keepAndSelectCode: false,
        clearCode: false,
        openFallback: false,
      };
    case "not-open":
      return {
        field: "computer",
        tone: "warn",
        message: `${name} isn't showing a pairing code. On that computer, choose Show a pairing code, then try again.`,
        focusTarget: "computer",
        keepAndSelectCode: false,
        clearCode: false,
        openFallback: false,
      };
    case "version":
      return {
        field: "fallback",
        tone: "warn",
        message: `${name} uses a different pairing version. Update PwrAgent on both computers, or paste a full invite instead.`,
        focusTarget: "fallback",
        keepAndSelectCode: false,
        clearCode: false,
        openFallback: true,
      };
    case "wrong-code": {
      const left = params.attemptsLeft;
      const tries =
        left !== undefined
          ? ` ${left} ${left === 1 ? "try" : "tries"} left.`
          : "";
      return {
        field: "code",
        tone: "err",
        message: `That code didn't match.${tries}`,
        focusTarget: "code",
        keepAndSelectCode: true,
        clearCode: false,
        openFallback: false,
      };
    }
    case "locked":
      return {
        field: "code",
        tone: "err",
        message: `Too many wrong codes, so this code stopped working. Make a new code on ${name}.`,
        focusTarget: "code",
        keepAndSelectCode: false,
        clearCode: true,
        openFallback: false,
      };
    case "expired":
      return {
        field: "code",
        tone: "err",
        message: `That code expired. Make a new code on ${name}.`,
        focusTarget: "code",
        keepAndSelectCode: false,
        clearCode: true,
        openFallback: false,
      };
    case "rate-limited":
      return {
        field: "footer",
        tone: "warn",
        message: `Too many pairing attempts right now on ${name}. Wait a moment and try again.`,
        focusTarget: "connect",
        keepAndSelectCode: false,
        clearCode: false,
        openFallback: false,
      };
    case "bad-format":
      return {
        field: "code",
        tone: "warn",
        message:
          "Codes don't use 0, 1, I or O. Check the code on the other computer.",
        focusTarget: "code",
        keepAndSelectCode: false,
        clearCode: false,
        openFallback: false,
      };
    case "auth-required":
      return {
        field: "footer",
        tone: "warn",
        message: `${name} requires Cloudflare Access sign-in or a service token before pairing.${params.reason ? ` ${params.reason}` : ""} Sign in under Settings → Federation → Cloudflare Access, or paste a full invite instead.`,
        focusTarget: "connect",
        keepAndSelectCode: false,
        clearCode: false,
        openFallback: true,
      };
    case "enroll-failed":
      return {
        field: "footer",
        tone: "err",
        message: `The code worked, but this computer couldn't finish enrolling${params.reason ? `: ${params.reason}` : "."} Try a new code, or paste a full invite.`,
        focusTarget: "connect",
        keepAndSelectCode: false,
        clearCode: false,
        openFallback: false,
      };
  }
}

/**
 * Coarse remaining-time label matching the Settings panel's minute / 30 s
 * refresh cadence so the chip never shows frozen MM:SS seconds.
 */
export function formatCoarsePairingRemaining(remainingMs: number): string {
  const clamped = Math.max(0, remainingMs);
  if (clamped === 0) return "Expired";
  if (clamped <= 30_000) return "< 30 s left";
  if (clamped <= 60_000) return "< 1 min left";
  const mins = Math.ceil(clamped / 60_000);
  return `~${mins} min left`;
}

export function formatClientEndpointRouteLabel(
  endpointUrl: string | undefined,
): string {
  if (!endpointUrl) return "Direct";
  try {
    const parsed = new URL(endpointUrl);
    if (
      parsed.protocol === "wss:"
      && parsed.pathname.startsWith("/pwragent-federation")
      && parsed.hostname.toLowerCase().endsWith(".ts.net")
    ) {
      return "Tailscale Serve";
    }
    if (parsed.hostname.toLowerCase().endsWith(".ts.net")) {
      return "Direct over tailnet";
    }
    if (isLanIpv4(parsed.hostname)) {
      return "Direct (local network)";
    }
    if (/^100\./.test(parsed.hostname)) {
      return "Direct over tailnet";
    }
    return parsed.protocol === "wss:" ? "HTTPS" : "Direct";
  } catch {
    return "Direct";
  }
}

export function describeFailedEndpoints(
  statuses: readonly FederationEndpointStatus[] | undefined,
): Array<{ url: string; detail: string }> {
  return (statuses ?? [])
    .filter((entry) => entry.state !== "active")
    .map((entry) => ({
      url: entry.url,
      detail: entry.lastError || "Not connected yet.",
    }));
}
