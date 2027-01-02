import { execFile as execFileCallback } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access } from "node:fs/promises";
import path from "node:path";
import type {
  ConfigureFederationTailscaleRequest,
  ConfigureFederationTailscaleResponse,
  FederationTailscaleAction,
  FederationTailscaleAppVariant,
  FederationTailscaleDeviceState,
  FederationTailscaleDiagnosticCode,
  FederationTailscaleDiagnosticCommand,
  FederationTailscaleLinkTarget,
  FederationTailscalePlatform,
  FederationTailscaleServeHandler,
  FederationTailscaleServeState,
  FederationTailscaleStatus,
} from "@pwragent/shared/contracts/federation";
import { isFederationTailscaleAction } from "@pwragent/shared/contracts/federation";
import { parseCanonicalPort } from "@pwragent/shared/contracts/phone-route";
import { buildPwrAgentChildProcessEnv } from "../child-process-env";
import { discoverCommands } from "../settings/command-discovery";
import { getDesktopSettingsService } from "../settings/desktop-settings-singleton";
import {
  collectFederationInterfaceAddresses,
  collectTailscaleInterfaceAddresses,
  isCarrierGradeNat,
  isTailscaleUlaIpv6,
  type FederationInterfaceAddress,
} from "./federation-advertised-endpoints";
import { getGatewayOwner } from "./owner-access";

export const PWRAGENT_TAILSCALE_PATH = "/pwragent-federation";
const COMMAND_TIMEOUT_MS = 15_000;
const COMMAND_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const MACOS_TAILSCALE_APP = "/Applications/Tailscale.app";
const MACOS_TAILSCALE_MAS_RECEIPT = "/Applications/Tailscale.app/Contents/_MASReceipt";

export const FEDERATION_TAILSCALE_LINK_URLS: Readonly<
  Record<FederationTailscaleLinkTarget, string>
> = {
  download: "https://tailscale.com/download",
  "admin-machines": "https://login.tailscale.com/admin/machines",
  "admin-dns": "https://login.tailscale.com/admin/dns",
  "admin-acls": "https://login.tailscale.com/admin/acls/file",
  "macos-variants": "https://tailscale.com/kb/1065/macos-variants",
  "macos-privacy": "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles",
  "macos-users": "x-apple.systempreferences:com.apple.Users-Groups-Settings.extension",
};

type TailscaleCommandSource = "path" | "system" | "homebrew" | "application";

export type TailscaleCommand = {
  command: string;
  version?: string;
};

export type TailscaleCommandResult = {
  stdout: string;
  stderr: string;
};

type TailscaleExecFailure = {
  stdout: string;
  stderr: string;
  message: string;
  timedOut: boolean;
};

export type FederationTailscaleServiceOptions = {
  discoverCommand?: () => Promise<TailscaleCommand | undefined>;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  runCommand?: (
    command: string,
    args: string[],
  ) => Promise<TailscaleCommandResult>;
  verifyListener?: (listenPort: number) => Promise<void>;
  readExpectedListenPort?: () => Promise<number | undefined>;
  collectInterfaceAddresses?: () => readonly FederationInterfaceAddress[];
  detectAppVariant?: () => Promise<FederationTailscaleAppVariant | undefined>;
  clearPublicUrlIfMatching?: (serveUrl: string) => Promise<void>;
  now?: () => Date;
};

/**
 * Child-process environment for every Tailscale CLI invocation (discovery,
 * status, serve, and funnel).
 *
 * On macOS, a GUI-launched Electron app inherits neither `TERM` nor `SHLVL`.
 * Without `TAILSCALE_BE_CLI=1`, `/Applications/Tailscale.app/Contents/MacOS/Tailscale`
 * (and `/usr/local/bin/tailscale`, which delegates to it) attempts to launch
 * the GUI, prints `Tailscale.CLIError error 3`, and exits 0.
 */
export function buildTailscaleChildEnv(
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  return {
    ...buildPwrAgentChildProcessEnv(env),
    TAILSCALE_BE_CLI: "1",
  };
}

export function normalizeTailscalePlatform(
  platform: NodeJS.Platform,
): FederationTailscalePlatform {
  if (platform === "darwin" || platform === "linux" || platform === "win32") {
    return platform;
  }
  return "other";
}

export function tailscaleDiscoveryCandidates(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): Array<{ command: string; source: TailscaleCommandSource }> {
  switch (platform) {
    case "darwin":
      return [
        { command: "tailscale", source: "path" },
        { command: "/usr/local/bin/tailscale", source: "system" },
        { command: "/opt/homebrew/bin/tailscale", source: "homebrew" },
        {
          command: "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
          source: "application",
        },
      ];
    case "linux":
      return [
        { command: "tailscale", source: "path" },
        { command: "/usr/bin/tailscale", source: "system" },
        { command: "/usr/sbin/tailscale", source: "system" },
      ];
    case "win32": {
      const programFiles = env.ProgramFiles?.trim() || "C:\\Program Files";
      return [
        { command: "tailscale.exe", source: "path" },
        {
          command: path.win32.join(programFiles, "Tailscale", "tailscale.exe"),
          source: "application",
        },
      ];
    }
    default:
      return [{ command: "tailscale", source: "path" }];
  }
}

/**
 * Classify raw Tailscale CLI output into a bounded diagnostic code.
 *
 * Raw output is inspected here and discarded immediately — it never reaches
 * the renderer, status snapshots, or user-visible error strings.
 */
export function classifyTailscaleOutput(params: {
  output: string;
  platform: FederationTailscalePlatform;
  command: FederationTailscaleDiagnosticCommand;
  timedOut?: boolean;
  exitCodeZeroUnparseable?: boolean;
}): FederationTailscaleDiagnosticCode {
  if (params.timedOut) return "timeout";
  const text = params.output;
  if (/GUI failed to start|Tailscale\.CLIError/i.test(text)) {
    return "cli-launched-gui";
  }
  if (params.platform === "darwin") {
    if (/Group Containers/i.test(text) && /tailscale/i.test(text)) {
      return "macos-app-data-blocked";
    }
    if (
      /sameuserproof/i.test(text)
      && /permission denied|not permitted|EACCES/i.test(text)
    ) {
      return "macos-admin-required";
    }
    if (/Operation not permitted/i.test(text)) {
      return "macos-app-data-blocked";
    }
  }
  if (
    /failed to connect to local Tailscale|is Tailscale running|tailscaled\.sock|connection refused|doesn't appear to be running|tailscaled\.service not running|tailscale is stopped|cannot find the file specified/i.test(
      text,
    )
  ) {
    return "daemon-unreachable";
  }
  if (
    params.platform === "linux"
    && (params.command === "serve"
      || params.command === "funnel"
      || params.command === "serve-status")
    && /access denied|requires root|--operator|prefs write access denied/i.test(
      text,
    )
  ) {
    return "linux-operator-required";
  }
  if (
    /Funnel not available|funnel[^\n]*(?:not enabled|not allowed)|nodeAttrs/i.test(
      text,
    )
  ) {
    return "funnel-not-allowed";
  }
  if (/HTTPS[^\n]*(?:not enabled|disabled)/i.test(text)) {
    return "https-disabled";
  }
  if (params.exitCodeZeroUnparseable) {
    return "unparseable-output";
  }
  return "command-failed";
}

function parseServeHostPort(hostPort: string): { host: string; port: number } | undefined {
  const colon = hostPort.lastIndexOf(":");
  if (colon <= 0 || colon === hostPort.length - 1) return undefined;
  const host = hostPort.slice(0, colon).trim().replace(/\.$/, "").toLowerCase();
  const port = parseCanonicalPort(hostPort.slice(colon + 1).trim());
  if (!host || port === undefined) return undefined;
  return { host, port };
}

function parseServeProxyTarget(proxy: string): { proxyPort?: number; loopbackTarget: boolean } {
  const trimmed = proxy.trim();
  if (/^\d+$/.test(trimmed)) {
    const port = parseCanonicalPort(trimmed);
    return port !== undefined ? { proxyPort: port, loopbackTarget: true } : { loopbackTarget: false };
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" || parsed.username || parsed.password || parsed.search || parsed.hash) {
      return { proxyPort: parseProxyPort(trimmed), loopbackTarget: false };
    }
    const host = parsed.hostname.toLowerCase();
    const isLoopback = host === "127.0.0.1" || host === "localhost";
    const port = parsed.port ? parseCanonicalPort(parsed.port) : undefined;
    const noExtraPath = parsed.pathname === "" || parsed.pathname === "/";
    return {
      ...(port !== undefined ? { proxyPort: port } : {}),
      loopbackTarget: isLoopback && port !== undefined && noExtraPath,
    };
  } catch {
    return { proxyPort: parseProxyPort(trimmed), loopbackTarget: false };
  }
}

/**
 * Parse the `/pwragent-federation` Serve/Funnel handler state from
 * `tailscale serve status --json`. Unrelated handlers on other paths are
 * ignored and never reported.
 */
export function parseTailscaleServeState(
  serveConfig: Record<string, unknown>,
  expectedPort?: number,
): FederationTailscaleServeState {
  const web = readObject(serveConfig.Web);
  if (!web) {
    return { state: "off", funnel: false };
  }
  const tcp = readObject(serveConfig.TCP);
  const allowFunnel = readObject(serveConfig.AllowFunnel);
  const matched: Array<{ hostPort: string; handler: FederationTailscaleServeHandler }> = [];
  for (const [hostPort, value] of Object.entries(web)) {
    const handlers = readObject(readObject(value)?.Handlers);
    const handler = readObject(handlers?.[PWRAGENT_TAILSCALE_PATH]);
    if (!handler) continue;
    const parsedHostPort = parseServeHostPort(hostPort);
    const proxy = readString(handler.Proxy);
    const target = proxy ? parseServeProxyTarget(proxy) : { loopbackTarget: false };
    const port = parsedHostPort?.port ?? 0;
    const tcpEntry = parsedHostPort ? readObject(tcp?.[String(port)]) : undefined;
    const https = tcpEntry?.HTTPS === true;
    const funnel = allowFunnel?.[hostPort] === true;
    matched.push({
      hostPort,
      handler: {
        host: parsedHostPort?.host ?? hostPort.toLowerCase(),
        port,
        https,
        funnel,
        ...(target.proxyPort !== undefined ? { proxyPort: target.proxyPort } : {}),
        loopbackTarget: target.loopbackTarget,
      },
    });
  }
  if (matched.length === 0) {
    return { state: "off", funnel: false };
  }
  const funnel = matched.some(({ handler }) => handler.funnel);
  const exactPort = Number.isInteger(expectedPort) && expectedPort! >= 1 && expectedPort! <= 65_535
    ? expectedPort
    : undefined;
  const preferred = matched.find(({ hostPort }) => hostPort.endsWith(":443")) ?? matched[0];
  const proxyPort = preferred.handler.proxyPort;
  const isStale = exactPort !== undefined && proxyPort !== exactPort;
  return {
    state: isStale ? "stale-port" : "on",
    ...(proxyPort !== undefined ? { proxyPort } : {}),
    funnel,
    handlers: matched.map(({ handler }) => handler),
  };
}

/**
 * Tailscale Serve always proxies to `http://127.0.0.1:<port>`, which reaches
 * IPv4 loopback (`127.0.0.1`) and IPv4 all-interface (`0.0.0.0`) listeners.
 * IPv6-only (`[::1]`) and single LAN binds cannot answer IPv4 loopback proxy
 * traffic, matching `FederationRuntime.loopbackListenPort()`.
 */
export function isListenerReachableByTailscaleServe(
  listenUrl: string | undefined,
  listenPort: number,
): boolean {
  if (!listenUrl || !Number.isInteger(listenPort) || listenPort < 1 || listenPort > 65_535) {
    return false;
  }
  const match = /^ws:\/\/(\[[^\]]+\]|[^/:]+):(\d+)$/i.exec(listenUrl.trim());
  if (!match) return false;
  const host = match[1].toLowerCase();
  const port = Number(match[2]);
  if (port !== listenPort) return false;
  return host === "127.0.0.1" || host === "0.0.0.0";
}

export type TailscaleOnlinePeer = {
  hostName: string;
  dnsName?: string;
  ipv4?: string;
  os?: string;
};

export type TailscaleOnlinePeersResult =
  | {
      ok: true;
      tailnetName?: string;
      magicDnsSuffix?: string;
      peers: TailscaleOnlinePeer[];
      offlineCount: number;
    }
  | {
      ok: false;
      deviceState: FederationTailscaleDeviceState;
      diagnosticCode?: FederationTailscaleDiagnosticCode;
      appVariant?: FederationTailscaleAppVariant;
    };

export class FederationTailscaleService {
  private readonly env: NodeJS.ProcessEnv;
  private readonly rawPlatform: NodeJS.Platform;
  private readonly platform: FederationTailscalePlatform;
  private readonly discoverCommandOverride?: FederationTailscaleServiceOptions["discoverCommand"];
  private readonly runCommandOverride?: FederationTailscaleServiceOptions["runCommand"];
  private readonly verifyListener: (listenPort: number) => Promise<void>;
  private readonly readExpectedListenPort: () => Promise<number | undefined>;
  private readonly collectInterfaceAddresses: () => readonly FederationInterfaceAddress[];
  private readonly detectAppVariantOverride?: FederationTailscaleServiceOptions["detectAppVariant"];
  private readonly clearPublicUrlIfMatching?: FederationTailscaleServiceOptions["clearPublicUrlIfMatching"];
  private readonly now: () => Date;
  private readonly inFlightStatusReads = new Map<string, Promise<FederationTailscaleStatus>>();
  private inFlightPeersRead?: Promise<TailscaleOnlinePeersResult>;

  constructor(options: FederationTailscaleServiceOptions = {}) {
    this.env = options.env ?? process.env;
    this.rawPlatform = options.platform ?? process.platform;
    this.platform = normalizeTailscalePlatform(this.rawPlatform);
    this.discoverCommandOverride = options.discoverCommand;
    this.runCommandOverride = options.runCommand;
    this.verifyListener = options.verifyListener ?? verifyPwrAgentListener;
    this.readExpectedListenPort = options.readExpectedListenPort ?? readDefaultExpectedListenPort;
    this.collectInterfaceAddresses =
      options.collectInterfaceAddresses ?? collectFederationInterfaceAddresses;
    this.detectAppVariantOverride = options.detectAppVariant;
    this.clearPublicUrlIfMatching =
      options.clearPublicUrlIfMatching ?? clearPublicUrlIfMatchingDefault;
    this.now = options.now ?? (() => new Date());
  }

  async readStatus(options?: {
    expectedListenPort?: number;
  }): Promise<FederationTailscaleStatus> {
    const key = options?.expectedListenPort !== undefined
      ? `port:${options.expectedListenPort}`
      : "default";
    const existing = this.inFlightStatusReads.get(key);
    if (existing) {
      return await existing;
    }
    const pending = this.readStatusUncached(options).finally(() => {
      if (this.inFlightStatusReads.get(key) === pending) {
        this.inFlightStatusReads.delete(key);
      }
    });
    this.inFlightStatusReads.set(key, pending);
    return await pending;
  }

  private async readStatusUncached(options?: {
    expectedListenPort?: number;
    discovered?: TailscaleCommand;
  }): Promise<FederationTailscaleStatus> {
    const checkedAt = this.now().toISOString();
    const interfaceAddresses = this.collectInterfaceAddresses();
    const interfaceFallback = collectTailscaleInterfaceAddresses(interfaceAddresses);
    const hasInterfaceAddress = Boolean(interfaceFallback.ipv4 || interfaceFallback.ipv6);
    const [discovered, appVariant, expectedPort] = await Promise.all([
      options?.discovered ? Promise.resolve(options.discovered) : this.discoverCommand(),
      this.detectAppVariant(),
      options?.expectedListenPort !== undefined
        ? Promise.resolve(options.expectedListenPort)
        : this.readExpectedListenPort().catch(() => undefined),
    ]);

    if (!discovered) {
      const deviceState: FederationTailscaleDeviceState = hasInterfaceAddress
        ? "cli-blocked"
        : "not-installed";
      return {
        installed: false,
        connected: false,
        serveConfigured: false,
        funnelConfigured: false,
        deviceState,
        platform: this.platform,
        ...(appVariant ? { appVariant } : {}),
        ...(interfaceFallback.ipv4 ? { tailnetIPv4: interfaceFallback.ipv4 } : {}),
        ...(interfaceFallback.ipv6 ? { tailnetIPv6: interfaceFallback.ipv6 } : {}),
        ...(hasInterfaceAddress ? { addressSource: "interface" as const } : {}),
        serve: { state: "off", funnel: false },
        diagnostic: {
          code: "cli-not-found",
          command: "version",
          checkedAt,
        },
        unavailableReason: unavailableReasonFor(deviceState, "cli-not-found"),
      };
    }

    let statusJson: Record<string, unknown>;
    try {
      const statusResult = await this.runCommand(discovered.command, [
        "status",
        "--json",
        "--peers=false",
      ]);
      const parsed = tryParseJsonObject(statusResult.stdout);
      if (!parsed) {
        const code = classifyTailscaleOutput({
          output: `${statusResult.stdout}\n${statusResult.stderr}`,
          platform: this.platform,
          command: "status",
          exitCodeZeroUnparseable: true,
        });
        return this.buildFailedStatus({
          discovered,
          appVariant,
          interfaceFallback,
          code,
          command: "status",
          checkedAt,
        });
      }
      statusJson = parsed;
    } catch (error) {
      const failure = extractExecFailure(error);
      const code = classifyTailscaleOutput({
        output: `${failure.stdout}\n${failure.stderr}\n${failure.message}`,
        platform: this.platform,
        command: "status",
        timedOut: failure.timedOut,
      });
      return this.buildFailedStatus({
        discovered,
        appVariant,
        interfaceFallback,
        code,
        command: "status",
        checkedAt,
      });
    }

    const self = readObject(statusJson.Self);
    const currentTailnet = readObject(statusJson.CurrentTailnet);
    const backendState = readString(statusJson.BackendState);
    const deviceState = mapBackendState(backendState, self?.Online === true);
    const connected = deviceState === "running";
    const version = discovered.version ?? readVersionPrefix(statusJson.Version);
    const dnsName = readString(self?.DNSName)?.replace(/\.$/, "");
    const hostName = readString(self?.HostName);
    const tailnetName =
      readString(currentTailnet?.Name)
      ?? readString(currentTailnet?.MagicDNSSuffix)
      ?? readString(statusJson.MagicDNSSuffix);
    const magicDnsSuffix =
      readMagicDnsSuffix(currentTailnet?.MagicDNSSuffix)
      ?? readMagicDnsSuffix(statusJson.MagicDNSSuffix)
      ?? deriveMagicDnsSuffixFromDnsName(dnsName);
    const magicDnsEnabled = typeof currentTailnet?.MagicDNSEnabled === "boolean"
      ? currentTailnet.MagicDNSEnabled
      : Boolean(dnsName);
    const httpsCertificatesEnabled = readHttpsCertificatesEnabled(statusJson, self);
    const funnelAllowed = readFunnelAllowed(self);

    const cliTailscaleIps = readStringArray(self?.TailscaleIPs);
    const cliIPv4 = connected
      ? cliTailscaleIps.find((entry) => isCarrierGradeNat(entry))
      : undefined;
    const cliIPv6 = connected
      ? cliTailscaleIps.find((entry) => isTailscaleUlaIpv6(entry))?.split("%")[0]
      : undefined;
    // Once `status --json` returned a parsed non-running BackendState
    // (`Stopped`, `NeedsLogin`, `NeedsMachineAuth`, `Starting`), never fall
    // back to OS tunnel interfaces: the adapter often keeps a stale CGNAT/ULA
    // IP while disconnected.
    const verifiedInterfaces = connected
      ? collectTailscaleInterfaceAddresses(interfaceAddresses, cliTailscaleIps)
      : {};
    const tailnetIPv4 = connected ? (cliIPv4 ?? verifiedInterfaces.ipv4) : undefined;
    const tailnetIPv6 = connected ? (cliIPv6 ?? verifiedInterfaces.ipv6) : undefined;
    const addressSource: "cli" | "interface" | undefined =
      cliIPv4 || cliIPv6
        ? "cli"
        : tailnetIPv4 || tailnetIPv6
          ? "interface"
          : undefined;

    let serve: FederationTailscaleServeState = { state: "off", funnel: false };
    let diagnostic: FederationTailscaleStatus["diagnostic"];
    let operatorRequired: boolean | undefined;

    if (connected) {
      try {
        const serveResult = await this.runCommand(discovered.command, [
          "serve",
          "status",
          "--json",
        ]);
        const serveJson = parseServeStatusJson(serveResult.stdout);
        if (serveJson) {
          serve = parseTailscaleServeState(serveJson, expectedPort);
        } else {
          const code = classifyTailscaleOutput({
            output: `${serveResult.stdout}\n${serveResult.stderr}`,
            platform: this.platform,
            command: "serve-status",
            exitCodeZeroUnparseable: true,
          });
          diagnostic = { code, command: "serve-status", checkedAt };
          if (code === "linux-operator-required") {
            operatorRequired = true;
          }
        }
      } catch (error) {
        const failure = extractExecFailure(error);
        const code = classifyTailscaleOutput({
          output: `${failure.stdout}\n${failure.stderr}\n${failure.message}`,
          platform: this.platform,
          command: "serve-status",
          timedOut: failure.timedOut,
        });
        diagnostic = { code, command: "serve-status", checkedAt };
        if (code === "linux-operator-required") {
          operatorRequired = true;
        }
      }
    }

    const serveConfigured = serve.state !== "off";
    const funnelConfigured = serve.state !== "off" && serve.funnel;
    const preferredServePort =
      serve.handlers?.find((entry) => entry.port === 443)?.port
      ?? serve.handlers?.find((entry) => entry.https && entry.port > 0)?.port;

    return {
      installed: true,
      connected,
      ...(version ? { version } : {}),
      ...(backendState ? { backendState } : {}),
      ...(dnsName ? { dnsName } : {}),
      ...(hostName ? { hostName } : {}),
      ...(tailnetName ? { tailnetName } : {}),
      ...(magicDnsSuffix ? { magicDnsSuffix } : {}),
      serveConfigured,
      funnelConfigured,
      ...(dnsName ? { gatewayUrl: buildGatewayUrl(dnsName, preferredServePort) } : {}),
      unavailableReason: unavailableReasonFor(deviceState),
      deviceState,
      platform: this.platform,
      ...(appVariant ? { appVariant } : {}),
      cliPath: discovered.command,
      ...(tailnetIPv4 ? { tailnetIPv4 } : {}),
      ...(tailnetIPv6 ? { tailnetIPv6 } : {}),
      ...(addressSource ? { addressSource } : {}),
      magicDnsEnabled,
      ...(httpsCertificatesEnabled !== undefined ? { httpsCertificatesEnabled } : {}),
      ...(funnelAllowed !== undefined ? { funnelAllowed } : {}),
      serve,
      ...(operatorRequired ? { operatorRequired } : {}),
      ...(diagnostic ? { diagnostic } : {}),
    };
  }

  async configure(
    request: ConfigureFederationTailscaleRequest,
  ): Promise<ConfigureFederationTailscaleResponse> {
    const action = resolveTailscaleAction(request);
    if (!action) {
      throw new Error("Unsupported Tailscale federation action.");
    }
    if (
      !Number.isInteger(request.listenPort)
      || request.listenPort < 1
      || request.listenPort > 65_535
    ) {
      throw new Error("Tailscale setup requires a valid federation listen port.");
    }

    const discovered = await this.discoverCommand();
    if (!discovered) {
      throw new Error("Tailscale CLI was not found.");
    }

    const before = await this.readStatusUncached({
      expectedListenPort: request.listenPort,
      discovered,
    });
    if (!before.connected) {
      throw new Error(
        before.unavailableReason ?? "Connect this device to Tailscale before setup.",
      );
    }

    if (action !== "remove") {
      await this.verifyListener(request.listenPort);
    }

    const targetUrl = `http://127.0.0.1:${request.listenPort}`;
    let activeCommand: FederationTailscaleDiagnosticCommand =
      action === "funnel-on"
      || action === "funnel-off"
      || ((action === "repoint" || action === "remove") && before.serve.funnel)
        ? "funnel"
        : "serve";

    const activeServePorts = Array.from(new Set(
      (before.serve.handlers ?? [])
        .filter((entry) => entry.port >= 1 && entry.port <= 65_535)
        .map((entry) => entry.port),
    ));
    const primaryServePort = activeServePorts.includes(443)
      ? 443
      : activeServePorts.sort((a, b) => a - b)[0] ?? 443;

    try {
      if (action === "serve-on") {
        activeCommand = "serve";
        await this.runCommand(discovered.command, [
          "serve",
          "--bg",
          "--yes",
          `--set-path=${PWRAGENT_TAILSCALE_PATH}`,
          targetUrl,
        ]);
      } else if (action === "repoint") {
        activeCommand = before.serve.funnel ? "funnel" : "serve";
        const repointArgs = [
          activeCommand,
          "--bg",
          "--yes",
          ...(primaryServePort !== 443 ? [`--https=${primaryServePort}`] : []),
          `--set-path=${PWRAGENT_TAILSCALE_PATH}`,
          targetUrl,
        ];
        await this.runCommand(discovered.command, repointArgs);
      } else if (action === "funnel-on") {
        activeCommand = "funnel";
        await this.runCommand(discovered.command, [
          "funnel",
          "--bg",
          "--yes",
          ...(primaryServePort !== 443 ? [`--https=${primaryServePort}`] : []),
          `--set-path=${PWRAGENT_TAILSCALE_PATH}`,
          targetUrl,
        ]);
      } else if (action === "funnel-off") {
        const funnelPorts = Array.from(new Set(
          (before.serve.handlers ?? [])
            .filter((entry) => entry.funnel && entry.port >= 1 && entry.port <= 65_535)
            .map((entry) => entry.port),
        ));
        const offPorts = funnelPorts.length > 0 ? funnelPorts : [primaryServePort];
        activeCommand = "funnel";
        for (const port of offPorts) {
          await this.runCommand(discovered.command, [
            "funnel",
            `--https=${port}`,
            `--set-path=${PWRAGENT_TAILSCALE_PATH}`,
            "off",
          ]);
        }
        activeCommand = "serve";
        await this.runCommand(discovered.command, [
          "serve",
          "--bg",
          "--yes",
          ...(primaryServePort !== 443 ? [`--https=${primaryServePort}`] : []),
          `--set-path=${PWRAGENT_TAILSCALE_PATH}`,
          targetUrl,
        ]);
      } else if (action === "remove") {
        const funnelPorts = Array.from(new Set(
          (before.serve.handlers ?? [])
            .filter((entry) => entry.funnel && entry.port >= 1 && entry.port <= 65_535)
            .map((entry) => entry.port),
        ));
        const funnelOffPorts = before.serve.funnel
          ? (funnelPorts.length > 0 ? funnelPorts : [primaryServePort])
          : [];
        if (funnelOffPorts.length > 0) {
          activeCommand = "funnel";
          for (const port of funnelOffPorts) {
            await this.runCommand(discovered.command, [
              "funnel",
              `--https=${port}`,
              `--set-path=${PWRAGENT_TAILSCALE_PATH}`,
              "off",
            ]);
          }
        }
        const serveTargets: Array<{ port: number; https: boolean }> = [];
        const seenServeTargets = new Set<string>();
        for (const entry of before.serve.handlers ?? []) {
          if (entry.port < 1 || entry.port > 65_535) continue;
          const key = `${entry.https ? "https" : "http"}:${entry.port}`;
          if (seenServeTargets.has(key)) continue;
          seenServeTargets.add(key);
          serveTargets.push({ port: entry.port, https: entry.https });
        }
        if (serveTargets.length === 0) {
          serveTargets.push({ port: 443, https: true });
        }
        for (const target of serveTargets) {
          try {
            activeCommand = "serve";
            await this.runCommand(discovered.command, [
              "serve",
              `${target.https ? "--https" : "--http"}=${target.port}`,
              `--set-path=${PWRAGENT_TAILSCALE_PATH}`,
              "off",
            ]);
          } catch (error) {
            const failure = extractExecFailure(error);
            // Turning Funnel off can already remove the path handler on newer CLIs.
            if (
              !(
                target.https
                && funnelOffPorts.includes(target.port)
                && /handler does not exist/i.test(`${failure.stdout}\n${failure.stderr}\n${failure.message}`)
              )
            ) {
              throw error;
            }
          }
        }
      }
    } catch (error) {
      const checkedAt = this.now().toISOString();
      const failure = extractExecFailure(error);
      const code = classifyTailscaleOutput({
        output: `${failure.stdout}\n${failure.stderr}\n${failure.message}`,
        platform: this.platform,
        command: activeCommand,
        timedOut: failure.timedOut,
      });
      const fresh = await this.readStatusUncached({
        expectedListenPort: request.listenPort,
        discovered,
      });
      const statusWithDiag: FederationTailscaleStatus = {
        ...fresh,
        ...(code === "linux-operator-required" ? { operatorRequired: true } : {}),
        diagnostic: {
          code,
          command: activeCommand,
          checkedAt,
        },
      };
      return {
        status: statusWithDiag,
        ...(statusWithDiag.gatewayUrl ? { gatewayUrl: statusWithDiag.gatewayUrl } : {}),
        diagnosticCode: code,
        error: actionFailureMessage(code, activeCommand),
      };
    }

    if (action === "remove" && before.gatewayUrl) {
      await this.clearPublicUrlIfMatching?.(before.gatewayUrl);
    }

    const status = await this.readStatusUncached({
      expectedListenPort: request.listenPort,
      discovered,
    });

    if (action === "remove") {
      if (status.serve.state !== "off") {
        throw new Error(
          "Tailscale still reports the PwrAgent Serve handler after removal.",
        );
      }
      return {
        status,
        ...(status.gatewayUrl ? { gatewayUrl: status.gatewayUrl } : {}),
      };
    }

    if (!status.gatewayUrl) {
      throw new Error("Tailscale did not report a MagicDNS name after setup.");
    }
    if (action === "serve-on" && (status.serve.state !== "on" || status.serve.funnel)) {
      throw new Error("Tailscale Serve did not report the PwrAgent handler after setup.");
    }
    if (action === "funnel-on" && (status.serve.state !== "on" || !status.serve.funnel)) {
      throw new Error("Tailscale Funnel did not report the PwrAgent handler after setup.");
    }
    if (action === "funnel-off" && (status.serve.state !== "on" || status.serve.funnel)) {
      throw new Error("Tailscale did not switch the PwrAgent handler back to private Serve.");
    }
    if (
      action === "repoint"
      && (status.serve.state !== "on" || status.serve.funnel !== before.serve.funnel)
    ) {
      throw new Error("Tailscale did not update the PwrAgent handler to the current port.");
    }

    return {
      status,
      gatewayUrl: status.gatewayUrl,
    };
  }

  /**
   * Reads online tailnet peers on demand (joining pairing flow only).
   * Never shares the `--peers=false` status read path, never persists or logs
   * peer records, and exposes only HostName, DNSName, CGNAT IPv4, and OS.
   */
  async listOnlinePeers(): Promise<TailscaleOnlinePeersResult> {
    if (this.inFlightPeersRead) {
      return await this.inFlightPeersRead;
    }
    const pending = this.listOnlinePeersUncached().finally(() => {
      if (this.inFlightPeersRead === pending) {
        this.inFlightPeersRead = undefined;
      }
    });
    this.inFlightPeersRead = pending;
    return await pending;
  }

  private async listOnlinePeersUncached(): Promise<TailscaleOnlinePeersResult> {
    const interfaceAddresses = this.collectInterfaceAddresses();
    const interfaceFallback = collectTailscaleInterfaceAddresses(interfaceAddresses);
    const hasInterfaceAddress = Boolean(interfaceFallback.ipv4 || interfaceFallback.ipv6);
    const [discovered, appVariant] = await Promise.all([
      this.discoverCommand(),
      this.detectAppVariant(),
    ]);
    if (!discovered) {
      return {
        ok: false,
        deviceState: hasInterfaceAddress ? "cli-blocked" : "not-installed",
        diagnosticCode: "cli-not-found",
        ...(appVariant ? { appVariant } : {}),
      };
    }

    let statusJson: Record<string, unknown>;
    try {
      const result = await this.runCommand(discovered.command, ["status", "--json"]);
      const parsed = tryParseJsonObject(result.stdout);
      if (!parsed) {
        const code = classifyTailscaleOutput({
          output: `${result.stdout}\n${result.stderr}`,
          platform: this.platform,
          command: "status",
          exitCodeZeroUnparseable: true,
        });
        return {
          ok: false,
          deviceState: deviceStateForDiagnostic(code, hasInterfaceAddress),
          diagnosticCode: code,
          ...(appVariant ? { appVariant } : {}),
        };
      }
      statusJson = parsed;
    } catch (error) {
      const failure = extractExecFailure(error);
      const code = classifyTailscaleOutput({
        output: `${failure.stdout}\n${failure.stderr}\n${failure.message}`,
        platform: this.platform,
        command: "status",
        timedOut: failure.timedOut,
      });
      return {
        ok: false,
        deviceState: deviceStateForDiagnostic(code, hasInterfaceAddress),
        diagnosticCode: code,
        ...(appVariant ? { appVariant } : {}),
      };
    }

    const self = readObject(statusJson.Self);
    const currentTailnet = readObject(statusJson.CurrentTailnet);
    const backendState = readString(statusJson.BackendState);
    const deviceState = mapBackendState(backendState, self?.Online === true);
    if (deviceState !== "running") {
      return {
        ok: false,
        deviceState,
        ...(appVariant ? { appVariant } : {}),
      };
    }

    const selfDns = readString(self?.DNSName)?.replace(/\.$/, "");
    const tailnetName =
      readString(currentTailnet?.Name)
      ?? readString(currentTailnet?.MagicDNSSuffix)
      ?? readString(statusJson.MagicDNSSuffix);
    const magicDnsSuffix =
      readMagicDnsSuffix(currentTailnet?.MagicDNSSuffix)
      ?? readMagicDnsSuffix(statusJson.MagicDNSSuffix)
      ?? deriveMagicDnsSuffixFromDnsName(selfDns);

    const peerMap = readObject(statusJson.Peer);
    const peers: TailscaleOnlinePeer[] = [];
    let offlineCount = 0;
    if (peerMap) {
      for (const rawPeer of Object.values(peerMap)) {
        const peer = readObject(rawPeer);
        if (!peer) continue;
        if (peer.Online !== true) {
          offlineCount += 1;
          continue;
        }
        const dnsName = readString(peer.DNSName)?.replace(/\.$/, "");
        const hostName =
          readString(peer.HostName)
          ?? (dnsName ? dnsName.split(".")[0] : undefined);
        const ips = readStringArray(peer.TailscaleIPs);
        const ipv4 = ips.find((entry) => isCarrierGradeNat(entry));
        if (!hostName && !dnsName && !ipv4) continue;
        const os = readString(peer.OS);
        peers.push({
          hostName: hostName ?? dnsName ?? ipv4!,
          ...(dnsName ? { dnsName } : {}),
          ...(ipv4 ? { ipv4 } : {}),
          ...(os ? { os } : {}),
        });
      }
    }

    return {
      ok: true,
      ...(tailnetName ? { tailnetName } : {}),
      ...(magicDnsSuffix ? { magicDnsSuffix } : {}),
      peers,
      offlineCount,
    };
  }

  private buildFailedStatus(params: {
    discovered: TailscaleCommand;
    appVariant?: FederationTailscaleAppVariant;
    interfaceFallback: { ipv4?: string; ipv6?: string };
    code: FederationTailscaleDiagnosticCode;
    command: FederationTailscaleDiagnosticCommand;
    checkedAt: string;
  }): FederationTailscaleStatus {
    const hasInterface = Boolean(
      params.interfaceFallback.ipv4 || params.interfaceFallback.ipv6,
    );
    const deviceState = deviceStateForDiagnostic(params.code, hasInterface);
    // Only expose OS interface fallback addresses when the CLI itself is
    // blocked; when Tailscale's daemon is stopped/unreachable or status failed
    // for an unknown reason, a lingering tunnel IP must not be reported as
    // active tailnet reachability.
    const exposeInterfaceFallback = deviceState === "cli-blocked" && hasInterface;
    return {
      installed: true,
      connected: false,
      ...(params.discovered.version ? { version: params.discovered.version } : {}),
      serveConfigured: false,
      funnelConfigured: false,
      deviceState,
      platform: this.platform,
      ...(params.appVariant ? { appVariant: params.appVariant } : {}),
      cliPath: params.discovered.command,
      ...(exposeInterfaceFallback && params.interfaceFallback.ipv4
        ? { tailnetIPv4: params.interfaceFallback.ipv4 }
        : {}),
      ...(exposeInterfaceFallback && params.interfaceFallback.ipv6
        ? { tailnetIPv6: params.interfaceFallback.ipv6 }
        : {}),
      ...(exposeInterfaceFallback ? { addressSource: "interface" as const } : {}),
      serve: { state: "off", funnel: false },
      ...(params.code === "linux-operator-required"
        ? { operatorRequired: true }
        : {}),
      diagnostic: {
        code: params.code,
        command: params.command,
        checkedAt: params.checkedAt,
      },
      unavailableReason: unavailableReasonFor(deviceState, params.code),
    };
  }

  private async discoverCommand(): Promise<TailscaleCommand | undefined> {
    if (this.discoverCommandOverride) {
      return await this.discoverCommandOverride();
    }
    const discovery = await discoverCommands<TailscaleCommandSource>({
      fixedCandidates: [],
      autoCandidates: tailscaleDiscoveryCandidates(this.rawPlatform, this.env),
      env: buildTailscaleChildEnv(this.env),
      platform: this.rawPlatform,
      parseVersion: (output) => output.match(/\b\d+\.\d+(?:\.\d+)?\b/)?.[0],
      includeFailedAutoCandidates: "if-none-executable",
    });
    const selected = discovery.candidates.find((candidate) => candidate.selected);
    return selected
      ? { command: selected.command, version: selected.version }
      : undefined;
  }

  private async detectAppVariant(): Promise<
    FederationTailscaleAppVariant | undefined
  > {
    if (this.detectAppVariantOverride) {
      return await this.detectAppVariantOverride();
    }
    if (this.platform !== "darwin") return undefined;
    if (await pathExists(MACOS_TAILSCALE_MAS_RECEIPT)) return "app-store";
    if (await pathExists(MACOS_TAILSCALE_APP)) return "standalone";
    return "unknown";
  }

  private async runCommand(
    command: string,
    args: string[],
  ): Promise<TailscaleCommandResult> {
    if (this.runCommandOverride) {
      return await this.runCommandOverride(command, args);
    }
    return await new Promise<TailscaleCommandResult>((resolve, reject) => {
      execFileCallback(
        command,
        args,
        {
          env: buildTailscaleChildEnv(this.env),
          timeout: COMMAND_TIMEOUT_MS,
          maxBuffer: COMMAND_MAX_BUFFER_BYTES,
        },
        (error, stdout, stderr) => {
          if (error) {
            const errWithStreams = error as NodeJS.ErrnoException & {
              stdout?: string | Buffer;
              stderr?: string | Buffer;
              killed?: boolean;
              signal?: string | null;
            };
            errWithStreams.stdout = String(stdout ?? "");
            errWithStreams.stderr = String(stderr ?? "");
            reject(errWithStreams);
            return;
          }
          resolve({ stdout: String(stdout), stderr: String(stderr) });
        },
      );
    });
  }
}

function resolveTailscaleAction(
  request: ConfigureFederationTailscaleRequest,
): FederationTailscaleAction | undefined {
  if (request.action !== undefined) {
    return isFederationTailscaleAction(request.action)
      ? request.action
      : undefined;
  }
  if (request.mode === "serve") return "serve-on";
  if (request.mode === "funnel") return "funnel-on";
  return undefined;
}

function mapBackendState(
  backendState: string | undefined,
  selfOnline: boolean,
): FederationTailscaleDeviceState {
  switch (backendState) {
    case "Running":
      return "running";
    case "NeedsLogin":
      return "needs-login";
    case "NeedsMachineAuth":
      return "needs-approval";
    case "Starting":
      return "starting";
    case "Stopped":
    case "NoState":
      return "stopped";
    default:
      return selfOnline ? "running" : "unknown";
  }
}

function deviceStateForDiagnostic(
  code: FederationTailscaleDiagnosticCode,
  hasInterfaceAddress: boolean,
): FederationTailscaleDeviceState {
  switch (code) {
    case "cli-not-found":
      return hasInterfaceAddress ? "cli-blocked" : "not-installed";
    case "cli-launched-gui":
    case "macos-app-data-blocked":
    case "macos-admin-required":
      return "cli-blocked";
    case "daemon-unreachable":
      return "stopped";
    default:
      return "unknown";
  }
}

function unavailableReasonFor(
  deviceState: FederationTailscaleDeviceState,
  code?: FederationTailscaleDiagnosticCode,
): string | undefined {
  switch (deviceState) {
    case "running":
      return undefined;
    case "not-installed":
      return "Tailscale isn't installed on this computer";
    case "cli-blocked":
      if (code === "macos-app-data-blocked") {
        return "macOS is blocking PwrAgent from reading Tailscale";
      }
      if (code === "macos-admin-required") {
        return "Tailscale answers only administrator accounts";
      }
      return "PwrAgent couldn't read Tailscale's status";
    case "stopped":
      return "Tailscale is turned off";
    case "starting":
      return "Tailscale is starting";
    case "needs-login":
      return "Sign in to Tailscale";
    case "needs-approval":
      return "Waiting for approval in your tailnet";
    case "unknown":
      return "PwrAgent couldn't read Tailscale's status";
  }
}

function actionFailureMessage(
  code: FederationTailscaleDiagnosticCode,
  command: FederationTailscaleDiagnosticCommand,
): string {
  switch (code) {
    case "linux-operator-required":
      return "Tailscale refused the change. Grant operator permission on Linux, then try again.";
    case "funnel-not-allowed":
      return "Your tailnet's access policy doesn't let this computer use Funnel.";
    case "https-disabled":
      return "Tailscale says HTTPS certificates are off for this tailnet.";
    case "timeout":
      return "Tailscale's command line didn't answer within 15 seconds.";
    default:
      return command === "funnel"
        ? "Tailscale Funnel didn't accept the change. Nothing else in Tailscale was changed."
        : "Tailscale Serve didn't accept the change. Nothing else in Tailscale was changed.";
  }
}

function tryParseJsonObject(value: string): Record<string, unknown> | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return readObject(parsed);
  } catch {
    return undefined;
  }
}

function parseServeStatusJson(value: string): Record<string, unknown> | undefined {
  const trimmed = value.trim();
  if (!trimmed || trimmed === "null") return {};
  return tryParseJsonObject(trimmed);
}

function readObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function readVersionPrefix(value: unknown): string | undefined {
  const raw = readString(value);
  return raw?.split("-")[0]?.match(/^\d+\.\d+(?:\.\d+)?$/)?.[0];
}

function readHttpsCertificatesEnabled(
  statusJson: Record<string, unknown>,
  self: Record<string, unknown> | undefined,
): boolean | undefined {
  const certDomains = statusJson.CertDomains;
  const capMap = readObject(self?.CapMap);
  if (Array.isArray(certDomains)) {
    return certDomains.length > 0 || (capMap ? Object.hasOwn(capMap, "https") : false);
  }
  if (certDomains === null) {
    return capMap ? Object.hasOwn(capMap, "https") : false;
  }
  if (capMap) {
    return Object.hasOwn(capMap, "https");
  }
  return undefined;
}

function readFunnelAllowed(
  self: Record<string, unknown> | undefined,
): boolean | undefined {
  const capMap = readObject(self?.CapMap);
  if (capMap) {
    return (
      Object.hasOwn(capMap, "funnel")
      || Object.hasOwn(capMap, "https://tailscale.com/cap/funnel")
    );
  }
  if (Array.isArray(self?.Capabilities)) {
    const caps = readStringArray(self.Capabilities);
    return caps.some(
      (cap) => cap === "funnel" || cap === "https://tailscale.com/cap/funnel",
    );
  }
  return undefined;
}

const DNS_SUFFIX_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i;

function readMagicDnsSuffix(value: unknown): string | undefined {
  const raw = readString(value);
  if (!raw) return undefined;
  const normalized = raw.replace(/^\.+|\.+$/g, "");
  return DNS_SUFFIX_PATTERN.test(normalized) ? normalized : undefined;
}

function deriveMagicDnsSuffixFromDnsName(dnsName: string | undefined): string | undefined {
  if (!dnsName) return undefined;
  const dotIndex = dnsName.indexOf(".");
  if (dotIndex <= 0 || dotIndex >= dnsName.length - 1) return undefined;
  return readMagicDnsSuffix(dnsName.slice(dotIndex + 1));
}

function parseProxyPort(proxy: string): number | undefined {
  const trimmed = proxy.trim();
  if (/^\d+$/.test(trimmed)) {
    const port = Number(trimmed);
    return Number.isInteger(port) && port >= 1 && port <= 65_535 ? port : undefined;
  }
  const match = /:(\d+)(?:\/|$)/.exec(trimmed);
  if (!match) return undefined;
  const port = Number(match[1]);
  return Number.isInteger(port) && port >= 1 && port <= 65_535 ? port : undefined;
}

function buildGatewayUrl(dnsName: string, port?: number): string {
  const authority = port !== undefined && port !== 443 ? `${dnsName}:${port}` : dnsName;
  return `wss://${authority}${PWRAGENT_TAILSCALE_PATH}`;
}

function extractExecFailure(error: unknown): TailscaleExecFailure {
  if (error && typeof error === "object") {
    const record = error as {
      stdout?: unknown;
      stderr?: unknown;
      message?: unknown;
      killed?: unknown;
      signal?: unknown;
      code?: unknown;
    };
    return {
      stdout: typeof record.stdout === "string" ? record.stdout : "",
      stderr: typeof record.stderr === "string" ? record.stderr : "",
      message: typeof record.message === "string" ? record.message : "",
      timedOut: record.killed === true && (record.signal === "SIGTERM" || record.code === "ETIMEDOUT"),
    };
  }
  return {
    stdout: "",
    stderr: "",
    message: typeof error === "string" ? error : "",
    timedOut: false,
  };
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function verifyPwrAgentListener(listenPort: number): Promise<void> {
  const health = await getGatewayOwner().health();
  if (!isListenerReachableByTailscaleServe(health.listenUrl, listenPort)) {
    throw new Error(
      `Federation isn't listening on port ${listenPort} yet. Save federation settings, then try again.`,
    );
  }
}

async function readDefaultExpectedListenPort(): Promise<number | undefined> {
  try {
    const runtime = getGatewayOwner();
    const loopbackPort = runtime.loopbackListenPort();
    if (loopbackPort !== undefined) return loopbackPort;
    const health = await runtime.health();
    const match = /:(\d+)$/.exec(health.listenUrl ?? "");
    if (match) return Number(match[1]);
  } catch {
    // Fall back to saved configuration when runtime is not running.
  }
  try {
    const port = getDesktopSettingsService().readFederationConfig().listenPort;
    return typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65_535
      ? port
      : undefined;
  } catch {
    return undefined;
  }
}

async function clearPublicUrlIfMatchingDefault(serveUrl: string): Promise<void> {
  try {
    const settings = getDesktopSettingsService();
    if ((settings.readFederationConfig().publicUrl ?? "").trim() !== serveUrl) {
      return;
    }
    await settings.writeConfigPatchTargeted({
      federation: { publicUrl: "" },
    });
    await getGatewayOwner().restart();
  } catch {
    // Non-fatal migration cleanup: Serve removal already succeeded.
  }
}

let federationTailscaleService: FederationTailscaleService | undefined;

export function getFederationTailscaleService(): FederationTailscaleService {
  federationTailscaleService ??= new FederationTailscaleService();
  return federationTailscaleService;
}
