import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { AcpAgentSettingsEntry } from "@pwragent/shared/contracts/backend";
import {
  antigravityPlanNeedsAction,
  antigravityPlanRefusal,
  antigravityShownPlan,
  type AntigravityPlanStatus,
} from "../../../../shared/antigravity-plan";
import type {
  AntigravityReleaseStatus,
  AntigravityRuntimeStatus,
  AntigravitySetupRequest,
  AntigravitySetupResult,
} from "../../../../shared/antigravity-setup";
import type { DesktopApi } from "../../lib/desktop-api";
import { acpRelativeTime, antigravityPlanCommand } from "./acp-agent-copy";
import { antigravityRuntimeView, type AntigravityRuntimeView } from "./antigravity-runtime-view";
import { ManagedRuntimeProgressStrip, useManagedRuntimeProgress } from "./ManagedRuntimeProgress";
import { SettingsCopyValue } from "./SettingsCopyValue";
import { SettingsField } from "./SettingsLayout";

export const ANTIGRAVITY_RUNTIME_FIELD_ID = "settings-antigravity-runtime";
export const ANTIGRAVITY_ACCOUNT_FIELD_ID = "settings-antigravity-account";
export const ANTIGRAVITY_PLAN_FIELD_ID = "settings-antigravity-plan";
type SignInStep = "opening" | "code" | "verifying";

export function AntigravitySetup(props: {
  desktopApi?: DesktopApi;
  entry: AcpAgentSettingsEntry;
  children: ReactNode;
  onChanged: () => void;
}) {
  const { desktopApi, entry } = props;
  const request = desktopApi?.antigravitySetup;
  const [runtime, setRuntime] = useState<AntigravityRuntimeStatus>();
  const [release, setRelease] = useState<AntigravityReleaseStatus>();
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string>();
  const [installing, setInstalling] = useState(false);
  const [runtimeError, setRuntimeError] = useState<string>();
  const [accountError, setAccountError] = useState<string>();
  const [linkCopied, setLinkCopied] = useState(false);
  const [step, setStep] = useState<SignInStep>();
  const [verifiedCommand, setVerifiedCommand] = useState<string>();
  const [expiresAt, setExpiresAt] = useState(0);
  const [seconds, setSeconds] = useState(0);
  const attempt = useRef<string | undefined>(undefined);
  const [plan, setPlan] = useState<AntigravityPlanStatus>();
  const [planChecking, setPlanChecking] = useState(false);
  const [planError, setPlanError] = useState<string>();
  const [readDone, setReadDone] = useState(false);
  const progress = useManagedRuntimeProgress(desktopApi, "antigravity", { installing });
  async function send(action: AntigravitySetupRequest): Promise<AntigravitySetupResult> {
    return await request?.(action).catch(() => ({
      ok: false, message: "Antigravity setup is unavailable. Try again.",
    })) ?? { ok: false, message: "Antigravity setup is unavailable in this build." };
  }

  async function checkForUpdates(force: boolean): Promise<void> {
    setChecking(true);
    setCheckError(undefined);
    const result = await send({ action: "check-update", force });
    setChecking(false);
    if (!result.ok) {
      setCheckError(result.message);
      return;
    }
    if (result.runtime) setRuntime(result.runtime);
    if (result.release) setRelease(result.release);
  }
  const checkForUpdatesRef = useRef(checkForUpdates);
  checkForUpdatesRef.current = checkForUpdates;

  useEffect(() => {
    let current = true;
    // Read the installed runtime first: it is local and fast. Opening this
    // page is also when an operator expects to learn about a newer release,
    // so the manifest check follows (reusing a check from the last minutes).
    void request?.({ action: "read" }).then((result) => {
      if (!current) return;
      if (result.ok) {
        setRuntime(result.runtime);
        if (result.plan) setPlan(result.plan);
        setReadDone(true);
        if (result.runtime && result.runtime.status !== "unsupported") {
          void checkForUpdatesRef.current(false);
        }
      } else setRuntimeError(result.message);
    }).catch(() => {
      if (current) setRuntimeError("Could not check the managed Antigravity installation.");
    });
    return () => {
      current = false;
      const id = attempt.current;
      attempt.current = undefined;
      if (id) void request?.({ action: "cancel", attemptId: id }).catch(() => undefined);
    };
  }, [request]);

  // An install another surface started (the startup notice, another window)
  // finished: the runtime this page read still names the old release.
  const installedAt = progress?.phase === "ready" ? progress.updatedAt : undefined;
  useEffect(() => {
    if (installedAt === undefined) return;
    let current = true;
    void request?.({ action: "read" }).then((result) => {
      if (current && result.ok && result.runtime) setRuntime(result.runtime);
    }).catch(() => undefined);
    return () => { current = false; };
  }, [installedAt, request]);

  useEffect(() => {
    if (step !== "code") return;
    const update = () => setSeconds(Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000)));
    update();
    const timer = window.setInterval(update, 1_000);
    return () => window.clearInterval(timer);
  }, [expiresAt, step]);

  async function checkPlan(force: boolean, notBefore?: number): Promise<void> {
    setPlanChecking(true);
    setPlanError(undefined);
    const result = await send({ action: "check-plan", force, ...(notBefore !== undefined ? { notBefore } : {}) });
    setPlanChecking(false);
    if (!result.ok) {
      setPlanError(result.message);
      return;
    }
    if (result.plan) setPlan(result.plan);
    // A forced check of a usable plan also re-ran discovery, which may have
    // cleared a "plan required" diagnostic on the entry.
    if (force) props.onChanged();
  }
  const checkPlanRef = useRef(checkPlan);
  checkPlanRef.current = checkPlan;

  async function install() {
    setInstalling(true);
    setRuntimeError(undefined);
    const result = await send({ action: "install" });
    setInstalling(false);
    if (!result.ok) {
      setRuntimeError(result.message);
      return;
    }
    setRuntime(result.runtime);
    props.onChanged();
  }

  async function start() {
    const id = crypto.randomUUID();
    attempt.current = id;
    setAccountError(undefined);
    setLinkCopied(false);
    setStep("opening");
    const ready = await send({ action: "start", attemptId: id });
    if (attempt.current !== id) return;
    if (!ready.ok) {
      attempt.current = undefined;
      setStep(undefined);
      setAccountError(ready.message);
      return;
    }
    setExpiresAt(ready.expiresAt ?? 0);
    setStep("code");
    const completed = await send({ action: "wait", attemptId: id });
    if (attempt.current !== id) return;
    attempt.current = undefined;
    setStep(undefined);
    if (!completed.ok) {
      setAccountError(completed.message);
      return;
    }
    setVerifiedCommand(completed.verifiedCommand);
    if (completed.plan) setPlan(completed.plan);
    props.onChanged();
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const field = event.currentTarget.elements.namedItem("authorization-code");
    const id = attempt.current;
    if (!(field instanceof HTMLInputElement) || !id) return;
    const code = field.value.trim();
    field.value = "";
    setAccountError(undefined);
    setStep("verifying");
    const result = await send({ action: "submit", attemptId: id, code });
    if (!result.ok && attempt.current === id) {
      setStep("code");
      setAccountError(result.message);
    }
  }

  async function browserAction(action: "reopen" | "copy-link") {
    const id = attempt.current;
    if (!id) return;
    const result = await send({ action, attemptId: id });
    if (attempt.current !== id) return;
    if (!result.ok) setAccountError(result.message);
    else if (action === "copy-link") setLinkCopied(true);
  }

  function cancel() {
    const id = attempt.current;
    attempt.current = undefined;
    setStep(undefined);
    setAccountError(undefined);
    if (id) void send({ action: "cancel", attemptId: id });
  }

  const verified = Boolean(verifiedCommand && verifiedCommand === entry.activeCommand);
  const accessConfirmed = Boolean(entry.lastDiscoveredAt && !entry.lastDiscoveryError);
  // Discovery's own session can report a plan refusal before Settings checks,
  // and an operator can fix the plan in `agy login` then check again from
  // Setup. Whichever of the reading and discovery is newer wins.
  const discoveryRefusal = antigravityPlanRefusal(entry.lastDiscoveryError);
  const { plan: shownPlan, recheck: planStale } = antigravityShownPlan({
    reading: plan,
    discoveryError: entry.lastDiscoveryError,
    updatedAt: entry.updatedAt,
    lastDiscoveredAt: entry.lastDiscoveredAt,
  });
  const planNeeded = antigravityPlanNeedsAction(shownPlan);
  const needsSignIn = entry.installed && Boolean(entry.unavailableReason) && !planNeeded;

  // Opening the page reads the plan once, when the account is already usable
  // and the owner has no recent reading. The owner reuses a fresh one; a
  // stale refusal is read again past the owner's cache.
  const autoCheck = Boolean(request) && readDone && entry.installed && (accessConfirmed || verified)
    && (!plan || planStale) && !discoveryRefusal;
  // A stale reading needs knowledge from after the discovery that outdated
  // it, not a new probe per window: the owner may already hold one.
  const staleSince = planStale ? entry.lastDiscoveredAt : undefined;
  useEffect(() => {
    if (autoCheck) void checkPlanRef.current(staleSince !== undefined, staleSince);
  }, [autoCheck, staleSince]);

  if (!request) return props.children;
  const view = antigravityRuntimeView({ runtime, release, entry });
  const openGuide = () => {
    void send({ action: "install-guide" }).then((result) => { if (!result.ok) setRuntimeError(result.message); });
  };

  return (
    <>
      <SettingsField
        layout="stacked"
        label="Runtime"
        fieldId={ANTIGRAVITY_RUNTIME_FIELD_ID}
        sub="PwrAgent downloads Antigravity from Google, verifies its checksum and ACP startup, and checks for a newer release when you open this page."
        error={progress?.phase === "failed" ? undefined : runtimeError ?? checkError}
        control={
          <div className="settings-paths">
            {progress ? (
              <ManagedRuntimeProgressStrip progress={progress} onRetry={installing || step ? undefined : () => void install()} />
            ) : null}
            {/* A failed strip stays until the next attempt, so the status line
                and the manual install guide stay beside it. */}
            {!progress || progress.phase === "failed" ? (
              <AntigravityRuntimeStatusLine
                view={view}
                busy={installing || Boolean(step)}
                checking={checking}
                onInstall={() => void install()}
                onCheckForUpdates={() => void checkForUpdates(true)}
                onOpenGuide={openGuide}
              />
            ) : null}
          </div>
        }
      />
      {props.children}
      <SettingsField
        layout="stacked"
        label="Google account"
        fieldId={ANTIGRAVITY_ACCOUNT_FIELD_ID}
        sub="Sign in with Google to use Antigravity and discover the models available to your account."
        error={accountError}
        control={
          <div className="settings-paths">
            {step === "code" ? (
              <form className="settings-paths" autoComplete="off" onSubmit={(event) => void submit(event)}>
                <p>Finish signing in with Google, then paste the code from the browser. This link expires in {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}.</p>
                <label>
                  Authorization code
                  <input name="authorization-code" type="password" className="settings-input" autoComplete="off" spellCheck={false} required maxLength={2048} />
                </label>
                <div className="settings-inline-actions">
                  <button type="submit" className="button button--primary">Verify code</button>
                  <button type="button" className="button button--secondary" onClick={() => void browserAction("reopen")}>Reopen browser</button>
                  <button type="button" className="button button--ghost" onClick={() => void browserAction("copy-link")}>{linkCopied ? "Copied" : "Copy sign-in link"}</button>
                </div>
              </form>
            ) : (
              <p className="settings-empty" role="status">
                {step === "opening" ? "Opening Google sign-in…"
                  : step === "verifying" ? "Verifying Google sign-in and checking available models…"
                  : planNeeded ? "Signed in with Google. Choose a plan under Plan to finish."
                  : verified ? "Google sign-in verified."
                  : accessConfirmed ? "Antigravity access verified."
                  : needsSignIn ? "Google sign-in required."
                  : entry.installed ? "Account access has not been verified."
                  : "Install Antigravity to sign in."}
              </p>
            )}
            <div className="settings-inline-actions">
              {step ? <button type="button" className="button button--ghost" onClick={cancel}>Cancel sign-in</button>
                : entry.installed && !planNeeded && (!verified && !accessConfirmed || accountError)
                  ? <button type="button" className="button button--secondary" disabled={installing} onClick={() => void start()}>Sign in with Google</button>
                  : null}
            </div>
          </div>
        }
      />
      <SettingsField
        layout="stacked"
        label="Plan"
        fieldId={ANTIGRAVITY_PLAN_FIELD_ID}
        sub="The plan Antigravity bills this computer's sign-in to: a Google AI plan, a Workspace team plan, Gemini Enterprise, or a Google Cloud project."
        error={planError}
        control={
          <AntigravityPlanControl
            installed={entry.installed}
            plan={shownPlan}
            checking={planChecking}
            busy={installing || Boolean(step)}
            signedIn={verified || accessConfirmed || planNeeded || shownPlan !== undefined}
            command={(signOutFirst) => antigravityPlanCommand(
              entry.activeCommand,
              desktopApi?.platform === "win32",
              signOutFirst,
              entry.pwrAgentManagedRuntime === true,
            )}
            desktopApi={desktopApi}
            onCheck={() => void checkPlan(true)}
          />
        }
      />
      <SettingsField
        layout="stacked"
        label="Terms & privacy"
        sub="Google permits the unmodified Antigravity harness through supported ACP, headless CLI, and cross-harness interfaces."
        control={
          <div className="settings-paths">
            <p>Google's Antigravity Terms and Privacy Policy apply. Interactions may be reviewed and used to improve Google's products, depending on your data settings. Avoid confidential data unless your applicable terms permit it.</p>
            <p>Enterprise and Workspace access may be governed by administrator-accepted terms. Third-party models have additional terms. Account access, usage limits, and charges still apply.</p>
            <p>PwrAgent uses the official runtime. Reusing its credentials outside that runtime, bypassing it, using it as a raw model proxy, or pooling individual entitlements is prohibited.</p>
          </div>
        }
      />
    </>
  );
}

/**
 * What Antigravity reported about the plan, and the steps to choose or change
 * it. Only Antigravity's own `agy login` screen can choose a plan (and a
 * Google Cloud project for Gemini Enterprise), so PwrAgent hands over the
 * exact command for the Antigravity it runs and reads the result back.
 */
export function AntigravityPlanControl(props: {
  installed: boolean;
  plan: AntigravityPlanStatus | undefined;
  checking: boolean;
  busy: boolean;
  signedIn: boolean;
  command: (signOutFirst: boolean) => string;
  desktopApi?: DesktopApi;
  onCheck: () => void;
}) {
  const { plan } = props;
  const needsAction = antigravityPlanNeedsAction(plan);
  if (!props.installed) {
    return <p className="settings-empty" role="status">Install Antigravity to see your plan.</p>;
  }
  if (!props.signedIn) {
    return <p className="settings-empty" role="status">Sign in with Google to see your plan.</p>;
  }
  const checked = plan && plan.checkedAt > 0 ? ` · checked ${acpRelativeTime(plan.checkedAt)}` : "";
  let line: ReactNode;
  if (props.checking && !plan) {
    line = <span className="acp-build__state">Checking your plan…</span>;
  } else if (plan?.state === "active") {
    line = (
      <>
        <span className="status-dot status-dot--ok" aria-hidden="true" />
        <span className="antigravity-plan__name">{plan.name}</span>
        {plan.checkedAt > 0 ? <span className="acp-build__state">checked {acpRelativeTime(plan.checkedAt)}</span> : null}
      </>
    );
  } else if (plan?.state === "selection-required") {
    line = (
      <span className="settings-warning antigravity-plan__notice">
        Choose a plan before Antigravity can start threads. Your account has more than one plan, such as a Team plan or Gemini Enterprise.
      </span>
    );
  } else if (plan?.state === "personal-not-allowed") {
    line = (
      <span className="settings-warning antigravity-plan__notice">
        Your organization doesn't allow personal plans for this account. Choose your organization's plan, or ask your administrator which one to use.
      </span>
    );
  } else if (plan?.state === "project-not-permitted") {
    line = (
      <span className="settings-warning antigravity-plan__notice">
        {plan.requiredProject ? (
          <>Your administrator requires the Google Cloud project <code>{plan.requiredProject}</code>. Change the plan and enter that project ID.</>
        ) : (
          <>Your administrator doesn't allow this Google Cloud project. Change the plan and enter the project your administrator gave you.</>
        )}
      </span>
    );
  } else if (plan?.state === "unreported") {
    line = <span className="acp-build__state">Signed in. This Antigravity doesn't report its plan{checked}.</span>;
  } else if (plan?.state === "unavailable") {
    line = <span className="acp-build__state">Couldn't check the plan{checked}.</span>;
  } else {
    line = <span className="acp-build__state">The plan hasn't been checked yet.</span>;
  }
  // The first choice needs only `agy login`; a change signs out first.
  const signOutFirst = plan?.state !== "selection-required";
  return (
    <div className="acp-build">
      <p className="acp-build__line" role="status">{line}</p>
      {plan?.state === "active" ? (
        <p className="settings-field__help">
          Antigravity doesn't share the Google Cloud project with other apps. Start the active Antigravity from Detected paths in a terminal to see it under your account.
        </p>
      ) : null}
      <div className="settings-inline-actions">
        <button
          type="button"
          className={`button ${needsAction ? "button--primary" : "button--secondary"}`}
          disabled={props.checking || props.busy}
          onClick={props.onCheck}
        >
          {props.checking ? "Checking…" : "Check plan"}
        </button>
      </div>
      <details className="antigravity-plan__guide" open={needsAction || undefined}>
        <summary>{needsAction ? "Choose a plan" : "Change plan or account"}</summary>
        <ol className="antigravity-plan__steps">
          <li>
            <div className="antigravity-plan__step">
              <span>
                <strong>{signOutFirst ? "Sign out and back in from a terminal." : "Open Google's plan screen from a terminal."}</strong>
                {signOutFirst ? " This runs the Antigravity PwrAgent uses. Signing out stops Antigravity turns running on this computer." : null}
              </span>
              <SettingsCopyValue
                value={props.command(signOutFirst)}
                desktopApi={props.desktopApi}
                label="Antigravity plan command"
              />
            </div>
          </li>
          <li>
            <div className="antigravity-plan__step">
              <span>
                <strong>Choose the plan on Google's Select plan screen.</strong> For Gemini Enterprise or a Google Cloud project billed by usage, choose Other plan options, then Gemini Enterprise or Gemini platform API. Enter the Google Cloud project ID from your administrator and pick Global, United States, or Europe.
              </span>
            </div>
          </li>
          <li>
            <div className="antigravity-plan__step">
              <span><strong>Come back and select Check plan.</strong> Threads you start next use the new plan.</span>
            </div>
          </li>
        </ol>
      </details>
    </div>
  );
}

/**
 * The managed runtime reported the way the Grok and Codex PwrAgent builds
 * are: which version is in use, whether Google has a newer one, when PwrAgent
 * last asked, and the one action that moves it forward. Reinstall stays
 * available, but only once there is nothing newer to install.
 */
export function AntigravityRuntimeStatusLine(props: {
  view: AntigravityRuntimeView;
  busy: boolean;
  checking: boolean;
  onInstall: () => void;
  onCheckForUpdates: () => void;
  onOpenGuide: () => void;
}) {
  const { view } = props;
  const checkedAt = view.kind === "installed" || view.kind === "not-installed" ? view.checkedAt : undefined;
  const checked = checkedAt !== undefined ? ` · checked ${acpRelativeTime(checkedAt)}` : "";
  let line: ReactNode;
  switch (view.kind) {
    case "loading":
      line = <span className="acp-build__state">Reading the managed installation…</span>;
      break;
    case "unsupported":
      line = (
        <span className="acp-build__state">
          PwrAgent can install Antigravity on Apple Silicon Macs. Use the manual install guide on this computer.
        </span>
      );
      break;
    case "not-installed":
      line = (
        <>
          <span className="status-dot" aria-hidden="true" />
          <span className="acp-build__state">
            {view.detectedVersion
              ? `Not installed by PwrAgent · using your Antigravity ${view.detectedVersion}`
              : "Antigravity is not installed."}
            {view.latestVersion ? ` · Google's current release is ${view.latestVersion}` : ""}
            {checked}
          </span>
        </>
      );
      break;
    case "installed": {
      const state = [
        view.inUse
          ? "in use"
          : view.notInUseReason === "disabled"
            ? "installed · Antigravity is off"
            : view.notInUseReason === "other-install"
              ? "installed · not in use, another Antigravity install is active"
              : "installed",
        ...(view.updateAvailable
          ? [`${view.latestVersion} available from Google`]
          : view.latestVersion ? ["up to date"] : []),
      ].join(" · ");
      line = (
        <>
          <span
            className={`status-dot${view.inUse && !view.updateAvailable ? " status-dot--ok" : " status-dot--warning"}`}
            aria-hidden="true"
          />
          <span className="acp-build__tag">{view.version}</span>
          <span className="acp-build__state">{state}{checked}</span>
        </>
      );
      break;
    }
  }
  const canInstall = view.kind === "installed" || view.kind === "not-installed";
  const latest = canInstall ? view.latestVersion : undefined;
  const offerInstall = view.kind === "not-installed" || (view.kind === "installed" && view.updateAvailable);
  return (
    <div className="acp-build">
      <p className="acp-build__line" role="status">{line}</p>
      <div className="settings-inline-actions">
        {offerInstall ? (
          <button type="button" className="button button--primary" disabled={props.busy} onClick={props.onInstall}>
            {props.busy
              ? "Installing…"
              : view.kind === "installed"
                ? `Update to ${latest}`
                : `Install Antigravity${latest ? ` ${latest}` : ""}`}
          </button>
        ) : null}
        {canInstall ? (
          <button
            type="button"
            className="button button--secondary"
            disabled={props.busy || props.checking}
            onClick={props.onCheckForUpdates}
          >
            {props.checking ? "Checking…" : "Check for updates"}
          </button>
        ) : null}
        {view.kind === "installed" && !view.updateAvailable ? (
          <button type="button" className="button button--ghost" disabled={props.busy} onClick={props.onInstall}>
            {props.busy ? "Installing…" : "Reinstall"}
          </button>
        ) : null}
        <button type="button" className="button button--ghost" onClick={props.onOpenGuide}>Manual install guide</button>
      </div>
    </div>
  );
}
