import type { AntigravityBillingDetectionStatus } from "@pwragent/shared/antigravity-billing";
import type { AntigravityPlanStatus } from "../../../shared/antigravity-plan";
import { BrowserWindow, clipboard, ipcMain, type WebContents } from "electron";
import { openExternal } from "../open-external";
import { supersedePendingCopy } from "./clipboard";
import { ANTIGRAVITY_SETUP_CHANNEL } from "../../../shared/ipc";
import type { AntigravitySetupRequest, AntigravitySetupResult } from "../../../shared/antigravity-setup";
import type { AcpLaunchDescriptor } from "../../acp/acp-launch-descriptor";
import {
  checkLatestAntigravityRelease,
  installManagedAntigravityRuntime,
  readManagedAntigravityStatus,
} from "../../acp/antigravity-managed-runtime";
import { checkAntigravityPlan } from "../../acp/antigravity-plan";
import { resolveAntigravityCommandPath } from "../../acp/antigravity-runtime-retention";
import { AntigravitySignIn, ANTIGRAVITY_SIGN_IN_TIMEOUT_MS, type AntigravitySignInAttempt } from "../../acp/antigravity-sign-in";
import { createManagedRuntimeProgressReporter } from "../../managed-runtime-progress";
import type { ResolvedProviderEnvOverlay } from "../../settings/provider-env-overlay-resolver";
import { isFederationWindowWebContents } from "../federation-window-registry";

/** Opening Settings, or a window starting, reuses a check this recent. */
export const ANTIGRAVITY_RELEASE_CHECK_MAX_AGE_MS = 15 * 60_000;
/** Opening Settings reuses a plan reading this recent instead of starting
 *  Antigravity again; Check plan always asks. */
export const ANTIGRAVITY_PLAN_CHECK_MAX_AGE_MS = 15 * 60_000;

type SignIn = {
  id: string;
  owner: WebContents;
  expiresAt: number;
  attempt?: AntigravitySignInAttempt;
  cancel: () => void;
};

const accepted: AntigravitySetupResult = { ok: true };
const failed = (message: string): AntigravitySetupResult => ({ ok: false, message });

export function registerAntigravitySetupIpc(options: {
  refresh: (probeCapabilities: boolean, installedCommand?: string) => Promise<AcpLaunchDescriptor | undefined>;
  readBillingStatus?: () => AntigravityBillingDetectionStatus;
  refreshBillingStatus?: (signal: AbortSignal) => Promise<AntigravityBillingDetectionStatus>;
  /**
   * Invoked after Google OAuth sign-in succeeds to invalidate cached
   * API-billing probes and re-enable the automated-invocation restriction.
   */
  onSignInCompleted?: (verifiedCommand: string) => void | Promise<void>;
  onVerifiedSignIn?: () => void;
  /**
   * Antigravity's Settings environment rows, for sign-in and the plan check,
   * so they reach Google the way its turns do (through a proxy row, say).
   */
  resolveProviderEnvOverlay?: () => Promise<ResolvedProviderEnvOverlay | undefined>;
  /** Open one session through the selected Antigravity and read its plan. */
  checkPlan?: (launch: AcpLaunchDescriptor, signal: AbortSignal) => Promise<AntigravityPlanStatus>;
  now?: () => number;
  /**
   * Skip the release check. Unpackaged E2E runs set this so a capture never
   * depends on what Google happens to publish, the same rule as the Grok
   * vendor update check.
   */
  updateChecksDisabled?: boolean;
}): () => void {
  let signInCompletedHandledForAttempt: string | undefined;
  const notifySignInCompleted = async (attemptId: string | undefined, verifiedCommand: string): Promise<void> => {
    if (attemptId && signInCompletedHandledForAttempt === attemptId) return;
    if (attemptId) signInCompletedHandledForAttempt = attemptId;
    await options.onSignInCompleted?.(verifiedCommand);
  };
  const signIn = new AntigravitySignIn({
    openExternal: (url) => openExternal(url),
    ...(options.resolveProviderEnvOverlay ? { resolveProviderEnvOverlay: options.resolveProviderEnvOverlay } : {}),
    onSignInCompleted: async (verifiedCommand) => {
      await notifySignInCompleted(login?.id, verifiedCommand);
    },
  });
  const lifecycle = new AbortController();
  let login: SignIn | undefined;
  let installing = false;
  const now = options.now ?? Date.now;
  // The owner's last plan reading, shared by every Settings window, and when
  // that knowledge was taken: a probe's start, or a sign-in's finish. A probe
  // that began before the reading was taken cannot replace it.
  let plan: AntigravityPlanStatus | undefined;
  let planKnownAt = Number.NEGATIVE_INFINITY;
  const recordPlan = (reading: AntigravityPlanStatus, knownAt: number): AntigravityPlanStatus => {
    if (knownAt >= planKnownAt) {
      plan = reading;
      planKnownAt = knownAt;
    }
    return plan ?? reading;
  };
  let planCheck: { result: Promise<AntigravitySetupResult>; startedAt: number } | undefined;

  function release(current: SignIn): void {
    current.owner.removeListener("destroyed", current.cancel);
    current.owner.removeListener("did-start-navigation", current.cancel);
    if (login === current) login = undefined;
  }

  async function install(): Promise<AntigravitySetupResult> {
    if (installing || login) return failed("An Antigravity setup action is already running.");
    installing = true;
    const progress = createManagedRuntimeProgressReporter("antigravity");
    try {
      const runtime = await installManagedAntigravityRuntime({ progress, signal: lifecycle.signal });
      progress.ready(runtime.version);
      // The install and its checksum/ACP checks have already succeeded. A
      // later discovery error does not roll back the active verified runtime.
      await options.refresh(false, runtime.command).catch(() => undefined);
      return { ok: true, runtime: { status: "installed", runtime } };
    } catch {
      const error = "Could not finish setting up Antigravity. Try again or install it manually.";
      if (lifecycle.signal.aborted) progress.idle();
      else progress.failed(error);
      return failed(error);
    } finally {
      installing = false;
    }
  }

  async function start(owner: WebContents, id: string): Promise<AntigravitySetupResult> {
    if (installing || login) return failed("An Antigravity setup action is already running.");
    const current: SignIn = {
      id,
      owner,
      expiresAt: Date.now() + ANTIGRAVITY_SIGN_IN_TIMEOUT_MS,
      cancel: () => {
        release(current);
        void current.attempt?.cancel();
      },
    };
    login = current;
    owner.once("destroyed", current.cancel);
    owner.once("did-start-navigation", current.cancel);
    let launch: AcpLaunchDescriptor | undefined;
    try {
      launch = await options.refresh(false);
    } catch {
      release(current);
      return failed("Could not find Antigravity. Check the active installation and try again.");
    }
    if (login !== current) return failed("Antigravity sign-in was cancelled.");
    if (!launch) {
      release(current);
      return failed("Select an Antigravity installation before signing in.");
    }
    try {
      current.expiresAt = Date.now() + ANTIGRAVITY_SIGN_IN_TIMEOUT_MS;
      current.attempt = signIn.start(launch);
      void current.attempt.completed.then(() => options.onVerifiedSignIn?.()).catch(() => undefined);
      await current.attempt.ready;
      return { ok: true, expiresAt: current.expiresAt };
    } catch (error) {
      release(current);
      return failed(signInError(error));
    }
  }

  async function checkPlan(force: boolean, requestedAt = now()): Promise<AntigravitySetupResult> {
    if (!force && plan && now() - plan.checkedAt < ANTIGRAVITY_PLAN_CHECK_MAX_AGE_MS) {
      return { ok: true, plan };
    }
    // The owner already knows something newer than the caller needs.
    if (force && plan && planKnownAt >= requestedAt) return { ok: true, plan };
    const inFlight = planCheck;
    if (inFlight) {
      // A second window opening Settings joins the running check. Check plan
      // answers only from a probe that began after the click: a running one
      // may predate the change the operator just made in `agy login`, so it
      // runs its own once that one ends.
      if (!force || inFlight.startedAt >= requestedAt) return await inFlight.result;
      await inFlight.result;
      return await checkPlan(true, requestedAt);
    }
    if (installing || login) return failed("An Antigravity setup action is already running.");
    const startedAt = now();
    const run = async (): Promise<AntigravitySetupResult> => {
      const launch = await options.refresh(false).catch(() => undefined);
      if (!launch) return failed("Select an Antigravity installation before checking the plan.");
      try {
        const reading = options.checkPlan
          ? await options.checkPlan(launch, lifecycle.signal)
          : await checkAntigravityPlan(launch, lifecycle.signal, {
            ...(options.resolveProviderEnvOverlay ? { resolveProviderEnvOverlay: options.resolveProviderEnvOverlay } : {}),
          });
        const current = recordPlan(reading, startedAt);
        // An explicit check that found a usable plan also re-runs discovery,
        // so a stale "plan required" diagnostic clears without Check again.
        if (force && current === reading && (reading.state === "active" || reading.state === "unreported")) {
          await options.refresh(true).catch(() => undefined);
        }
        return { ok: true, plan: current };
      } catch {
        return failed("Could not check the Antigravity plan. Try again.");
      }
    };
    // One check at a time.
    const current = {
      startedAt,
      result: run().finally(() => {
        if (planCheck === current) planCheck = undefined;
      }),
    };
    planCheck = current;
    return await current.result;
  }

  async function checkUpdate(force: boolean): Promise<AntigravitySetupResult> {
    const runtime = await readManagedAntigravityStatus();
    if (runtime.status === "unsupported" || options.updateChecksDisabled) return { ok: true, runtime };
    try {
      const release = await checkLatestAntigravityRelease({
        maxAgeMs: force ? 0 : ANTIGRAVITY_RELEASE_CHECK_MAX_AGE_MS,
        signal: lifecycle.signal,
      });
      return { ok: true, runtime, release };
    } catch {
      return failed("Could not check Google for Antigravity updates. Try again later.");
    }
  }

  async function handle(owner: WebContents, request: AntigravitySetupRequest): Promise<AntigravitySetupResult> {
    if (request?.action === "read") {
      return {
        ok: true,
        runtime: await readManagedAntigravityStatus(),
        ...(options.readBillingStatus ? { billing: options.readBillingStatus() } : {}),
        ...(plan ? { plan } : {}),
      };
    }
    if (request?.action === "refresh-billing-mode") {
      if (!options.refreshBillingStatus) {
        return failed("Antigravity billing mode detection is unavailable.");
      }
      // Per docs/harness-and-provider-usage.md, only a gesture from a visible,
      // focused window may launch headless `agy --print /usage`.
      const window = BrowserWindow.fromWebContents(owner);
      if (!window?.isFocused() || !window.isVisible()) {
        if (options.readBillingStatus) {
          return { ok: true, billing: options.readBillingStatus() };
        }
        return failed("Focus the PwrAgent window to check Antigravity billing mode.");
      }
      try {
        const billing = await options.refreshBillingStatus(lifecycle.signal);
        return { ok: true, billing };
      } catch {
        return failed("Could not check Antigravity billing mode. Try again.");
      }
    }
    if (request?.action === "check-update") return await checkUpdate(request.force === true);
    if (request?.action === "check-plan") {
      const notBefore = request.notBefore;
      const validNotBefore = typeof notBefore === "number" && Number.isFinite(notBefore) && notBefore <= now()
        ? notBefore : undefined;
      return await checkPlan(request.force === true, validNotBefore);
    }
    if (request?.action === "install") return await install();
    if (request?.action === "install-guide") {
      await openExternal("https://antigravity.google/docs/cli/tutorial");
      return accepted;
    }
    if (!request || !("attemptId" in request) || typeof request.attemptId !== "string"
      || !/^[a-f0-9-]{36}$/i.test(request.attemptId)) {
      return failed("Invalid Antigravity setup request.");
    }
    if (request.action === "start") return await start(owner, request.attemptId);
    const current = login;
    if (!current || current.owner !== owner || current.id !== request.attemptId) {
      return failed("Antigravity sign-in is no longer active in this window.");
    }
    if (request.action === "cancel") {
      current.cancel();
      return accepted;
    }
    const attempt = current.attempt;
    if (!attempt) return failed("Antigravity is still preparing sign-in.");
    switch (request.action) {
      case "submit":
        attempt.submitCode(request.code);
        return accepted;
      case "reopen":
        await attempt.openPage();
        return accepted;
      case "copy-link":
        supersedePendingCopy();
        attempt.copyLink((url) => clipboard.writeText(url));
        return accepted;
      case "wait":
        try {
          const verifiedCommand = await attempt.completed;
          // The sign-in's own session took this reading when it ended; Settings
          // compares that same time with discovery, so the owner uses it too.
          const signedIn = attempt.plan();
          if (signedIn) recordPlan(signedIn, signedIn.checkedAt);
          await notifySignInCompleted(current.id, verifiedCommand);
          const selected = login === current ? await options.refresh(true).catch(() => undefined) : undefined;
          const selectedPath = selected && await resolveAntigravityCommandPath(selected.command, {
            cwd: selected.cwd,
            env: { ...process.env, ...selected.env },
          });
          return {
            ok: true,
            verifiedCommand: selectedPath === verifiedCommand && selected
              ? selected.command : verifiedCommand,
            ...(options.readBillingStatus ? { billing: options.readBillingStatus() } : {}),
            ...(plan ? { plan } : {}),
          };
        } finally {
          release(current);
        }
    }
    return failed("Invalid Antigravity setup request.");
  }

  ipcMain.removeHandler(ANTIGRAVITY_SETUP_CHANNEL);
  ipcMain.handle(ANTIGRAVITY_SETUP_CHANNEL, async (event, request: AntigravitySetupRequest) => {
    if (!event.senderFrame || event.senderFrame.parent) return failed("Antigravity setup requires the main window.");
    // Every Antigravity setup action reads or mutates this machine's install;
    // a Federation viewer window fronts a remote peer and must never touch it.
    if (isFederationWindowWebContents(event.sender)) {
      return failed("A remote window cannot update this machine's Antigravity.");
    }
    try {
      return await handle(event.sender, request);
    } catch (error) {
      return failed(signInError(error));
    }
  });
  return () => {
    lifecycle.abort();
    login?.cancel();
    ipcMain.removeHandler(ANTIGRAVITY_SETUP_CHANNEL);
  };
}

function signInError(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  if ([
    "Antigravity sign-in is already in progress.",
    "Antigravity sign-in timed out.",
    "Antigravity sign-in was cancelled.",
    "Enter the code shown on the Antigravity sign-in page.",
    "Could not open the Google sign-in page.",
    "Start Antigravity sign-in again for a new link.",
    "Antigravity could not verify sign-in by opening an ACP session.",
  ].includes(message)) return message;
  return "Could not finish Antigravity setup. Start sign-in again or use agy in your terminal.";
}
