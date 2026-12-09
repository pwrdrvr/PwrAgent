import { externalLinks as shell } from "../owner-host";
import { execFile } from "node:child_process";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  SANDBOXER_CLI_PATH,
  SANDBOXER_LINKS,
  SANDBOXER_MCP_LAUNCH_ARGS,
  SANDBOXER_ORIGIN,
  SANDBOXER_SETUP_COMMAND,
  type McpConnectionStatus,
  type OpenSandboxerLinkResponse,
  type SandboxerAccountSummary,
  type SandboxerCliState,
  type SandboxerLinkTarget,
} from "@pwragent/shared/contracts/mcp-connections";

export {
  SANDBOXER_CLI_PATH,
  SANDBOXER_LINKS,
  SANDBOXER_MCP_ARGS,
  SANDBOXER_SETUP_COMMAND,
} from "@pwragent/shared/contracts/mcp-connections";
import { mcpClientStdio } from "./mcp-sdk";

type CliStatus = Pick<
  McpConnectionStatus,
  "configured" | "state" | "detail" | "sandboxerCliState" | "sandboxerAccount"
>;
type RunCli = () => Promise<string>;

/** A status plus who it is for, so a refresh can tell an account switch. */
type Probe = { value: CliStatus; identity?: string };

type CliStatusJson = {
  signedIn?: boolean;
  apiReachable?: boolean;
  user?: { id?: unknown; email?: unknown };
  plan?: {
    canStart?: unknown;
    billingStatus?: unknown;
    creditBalanceHours?: unknown;
    dollars?: unknown;
  };
};

const ACCOUNT_DETAILS: Record<"no_plan" | "billing_issue" | "out_of_credit" | "cannot_start", string> = {
  no_plan: `Sandboxer needs a plan before it can start a machine. Run ${SANDBOXER_SETUP_COMMAND} in a terminal: it skips the sign-in and opens the plan checkout. New accounts start with a trial.`,
  billing_issue: "Sandboxer can't charge the card on file, so new sandboxes won't start. Update billing in the Sandboxer dashboard, then refresh status.",
  out_of_credit: "This Sandboxer account has no machine time left, so new sandboxes won't start. Add time in the Sandboxer dashboard, then refresh status.",
  cannot_start: "Sandboxer says this account can't start a sandbox right now. Check the Sandboxer dashboard, then refresh status.",
};

async function sandboxerEnvironment(): Promise<Record<string, string>> {
  const env = (await mcpClientStdio.load()).getDefaultEnvironment();
  for (const key of ["SANDBOXER_API_KEY", "SANDBOXER_API_URL", "SANDBOXER_ORG", "XDG_CONFIG_HOME"]) {
    if (process.env[key]) env[key] = process.env[key]!;
  }
  return env;
}

async function runCli(args: string[]): Promise<string> {
  const env = await sandboxerEnvironment();
  return await new Promise((resolve, reject) => {
    execFile(SANDBOXER_CLI_PATH, [...args, "--json", "--no-update"], {
      timeout: 8_000,
      maxBuffer: 256 * 1024,
      windowsHide: true,
      env,
    }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

const runStatus: RunCli = () => runCli(["status"]);
// Prints a one-time signed-in link (15 minutes, no API access) and opens
// nothing itself.
const runDashboard: RunCli = () => runCli(["dashboard", "--no-open"]);

function isSandboxerUrl(url: unknown): url is string {
  if (typeof url !== "string") return false;
  try {
    return new URL(url).origin === SANDBOXER_ORIGIN;
  } catch {
    return false;
  }
}

/**
 * Signed in is not the same as able to start a machine. A status without a
 * `plan` comes from an older CLI; treat it as able, rather than block a
 * working setup on a field it never printed.
 */
function accountState(plan: CliStatusJson["plan"]): SandboxerCliState {
  if (!plan || plan.canStart !== false) return "signed_in";
  if (!(typeof plan.dollars === "number" && plan.dollars > 0)) return "no_plan";
  // Only `active` was observed on a working account. A trial may report
  // `trialing`; anything else is a card or plan Sandboxer can't charge.
  if (
    typeof plan.billingStatus === "string"
    && plan.billingStatus !== "active"
    && plan.billingStatus !== "trialing"
  ) {
    return "billing_issue";
  }
  if (typeof plan.creditBalanceHours === "number" && plan.creditBalanceHours <= 0) {
    return "out_of_credit";
  }
  return "cannot_start";
}

function accountSummary(status: CliStatusJson): SandboxerAccountSummary | undefined {
  const account: SandboxerAccountSummary = {};
  if (typeof status.user?.email === "string" && status.user.email) {
    account.email = status.user.email;
  }
  const dollars = status.plan?.dollars;
  if (typeof dollars === "number" && Number.isFinite(dollars) && dollars > 0) {
    account.planDollars = dollars;
  }
  const hours = status.plan?.creditBalanceHours;
  if (typeof hours === "number" && Number.isFinite(hours)) {
    account.creditBalanceHours = Math.max(0, hours);
  }
  return Object.keys(account).length > 0 ? account : undefined;
}

/** How long a status answer serves ordinary reads before `sbx status` runs again. */
const STATUS_CACHE_MS = 15_000;

export type SandboxerConnectionOptions = {
  dashboardCommand?: RunCli;
  openExternal?: (url: string) => Promise<void>;
};

/** Owns local CLI discovery only. Credentials remain owned by Sandboxer. */
export class SandboxerConnection {
  private cached?: { at: number } & Probe;
  private pending?: Promise<Probe>;
  private readonly statusListeners = new Set<() => void>();

  private readonly dashboardCommand: RunCli;
  private readonly openExternal: (url: string) => Promise<void>;

  constructor(
    private readonly statusCommand: RunCli = runStatus,
    options: SandboxerConnectionOptions = {},
  ) {
    this.dashboardCommand = options.dashboardCommand ?? runDashboard;
    this.openExternal = options.openExternal ?? ((url) => shell.openExternal(url));
  }

  /** Snapshot for latency-sensitive defaults reads; never starts or awaits a CLI. */
  cachedStatus(): CliStatus {
    return this.cached?.value ?? {
      configured: false,
      state: "connecting",
      detail: "Sandboxer CLI status has not been checked yet. Refresh status in Settings → Plugins & MCPs.",
    };
  }

  /**
   * `true` always runs `sbx status`. `maxAgeMs` accepts a cached answer only
   * that recent: a window coming back from a terminal where the operator
   * just ran `sbx onboard` should not be told about the login it replaced.
   * Concurrent reads share one run either way.
   */
  async readStatus(refresh: boolean | { maxAgeMs: number } = false): Promise<CliStatus> {
    const maxAgeMs = refresh === true
      ? 0
      : refresh === false ? STATUS_CACHE_MS : Math.min(refresh.maxAgeMs, STATUS_CACHE_MS);
    return (await this.read(maxAgeMs)).value;
  }

  /** Called when a run of `sbx status` answers differently from the last one. */
  onStatusChanged(listener: () => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  /**
   * Re-reads status for Refresh status. `accountChanged` is true when the
   * CLI is now signed in to a different account, or no longer usable, which
   * is the only time live sessions holding the old login must be retired.
   * Retiring them otherwise kills each thread's `sbx mcp` process and the
   * sandbox it was implicitly using.
   */
  async refreshStatus(): Promise<{ status: CliStatus; accountChanged: boolean }> {
    const before = this.cached;
    const after = await this.read(0);
    const accountChanged =
      !before?.value.configured
      || !after.value.configured
      || before.identity === undefined
      || before.identity !== after.identity;
    return { status: after.value, accountChanged };
  }

  private async read(maxAgeMs: number): Promise<Probe> {
    if (this.cached && Date.now() - this.cached.at < maxAgeMs) {
      return this.cached;
    }
    if (this.pending) return await this.pending;
    const pending = this.probe().then((probe) => {
      const changed = JSON.stringify(this.cached?.value) !== JSON.stringify(probe.value);
      this.cached = { at: Date.now(), ...probe };
      if (changed) {
        for (const listener of this.statusListeners) listener();
      }
      return probe;
    }).finally(() => {
      if (this.pending === pending) this.pending = undefined;
    });
    this.pending = pending;
    return await pending;
  }

  /**
   * Opens one of Sandboxer's pages. Only fixed `https://sandboxer.com` URLs
   * open; the dashboard link the CLI prints is checked against that origin.
   */
  async openLink(target: SandboxerLinkTarget): Promise<OpenSandboxerLinkResponse> {
    try {
      let url: string;
      if (target === "dashboard") {
        const printed = (JSON.parse(await this.dashboardCommand()) as { url?: unknown }).url;
        if (!isSandboxerUrl(printed)) {
          return { opened: false, error: "The Sandboxer CLI did not return a dashboard link." };
        }
        url = printed;
      } else {
        url = SANDBOXER_LINKS[target];
      }
      await this.openExternal(url);
      return { opened: true };
    } catch (error) {
      const missing = (error as NodeJS.ErrnoException)?.code === "ENOENT";
      return {
        opened: false,
        error: missing
          ? `Sandboxer CLI missing at ${SANDBOXER_CLI_PATH}.`
          : target === "dashboard"
            ? `Could not open the Sandboxer dashboard. Run ${SANDBOXER_CLI_PATH} dashboard in a terminal instead.`
            : "Could not open the Sandboxer page.",
      };
    }
  }

  async createTransport(): Promise<Transport> {
    // Only the official built-in command is allowed. The SDK's default env
    // preserves HOME/PATH for the CLI login. Share only Sandboxer's overrides
    // with status, rather than the desktop's entire secret-bearing environment.
    const { StdioClientTransport } = await mcpClientStdio.load();
    return new StdioClientTransport({
      command: SANDBOXER_CLI_PATH,
      args: [...SANDBOXER_MCP_LAUNCH_ARGS],
      env: await sandboxerEnvironment(),
      stderr: "ignore",
    });
  }

  private async probe(): Promise<Probe> {
    try {
      const status = JSON.parse(await this.statusCommand()) as CliStatusJson;
      if (typeof status.signedIn !== "boolean") throw new Error("Invalid CLI status");
      if (!status.signedIn) {
        return { value: {
          configured: false, state: "disconnected", sandboxerCliState: "not_signed_in",
          detail: `Not signed in. Run ${SANDBOXER_SETUP_COMMAND} in a terminal. It signs in an existing account, or creates one and starts the trial, and skips any step already done. PwrAgent uses that login and stores no Sandboxer credentials.`,
        } };
      }
      if (status.apiReachable === false) throw new Error("API unavailable");
      const sandboxerCliState = accountState(status.plan);
      const sandboxerAccount = accountSummary(status);
      const userId = status.user?.id;
      const identity = typeof userId === "string" && userId ? userId : sandboxerAccount?.email;
      if (sandboxerCliState === "no_plan") {
        // Without a plan no sandbox exists, so there is nothing to offer yet.
        return { identity, value: {
          configured: false, state: "disconnected", sandboxerCliState,
          detail: ACCOUNT_DETAILS.no_plan,
          ...(sandboxerAccount ? { sandboxerAccount } : {}),
        } };
      }
      if (sandboxerCliState !== "signed_in") {
        // New creates fail, but sandboxes started before the billing problem
        // keep running and billing. Threads must still reach list and stop.
        return { identity, value: {
          configured: true, state: "ready", sandboxerCliState,
          detail: ACCOUNT_DETAILS[sandboxerCliState as keyof typeof ACCOUNT_DETAILS],
          ...(sandboxerAccount ? { sandboxerAccount } : {}),
        } };
      }
      return { identity, value: {
        configured: true, state: "ready", sandboxerCliState,
        detail: "Signed in through the Sandboxer CLI. Sandboxes bill per second while they run.",
        ...(sandboxerAccount ? { sandboxerAccount } : {}),
      } };
    } catch (error) {
      const missing = (error as NodeJS.ErrnoException)?.code === "ENOENT";
      return { value: {
        configured: false, state: "temporarily_unavailable",
        sandboxerCliState: missing ? "cli_missing" : "unavailable",
        detail: missing
          ? `Sandboxer CLI missing. Install the official CLI at ${SANDBOXER_CLI_PATH}, then refresh status in Settings → Plugins & MCPs.`
          : `Could not check Sandboxer. Run ${SANDBOXER_CLI_PATH} status in a terminal, check access and connectivity, then refresh status.`,
      } };
    }
  }
}
