import { useEffect, useRef, useState, type ReactNode } from "react";
import type { AcpAgentSettingsEntry } from "@pwragent/shared/contracts/backend";
import type {
  OpenCodeReleaseStatus,
  OpenCodeRuntimeStatus,
  OpenCodeSetupRequest,
  OpenCodeSetupResult,
} from "../../../../shared/opencode-setup";
import type { DesktopApi } from "../../lib/desktop-api";
import { acpRelativeTime } from "./acp-agent-copy";
import { opencodeRuntimeView, type OpenCodeRuntimeView } from "./opencode-runtime-view";
import { ManagedRuntimeProgressStrip, useManagedRuntimeProgress } from "./ManagedRuntimeProgress";
import { SettingsField } from "./SettingsLayout";

export const OPENCODE_RUNTIME_FIELD_ID = "settings-opencode-runtime";

export function OpenCodeSetup(props: {
  desktopApi?: DesktopApi;
  entry: AcpAgentSettingsEntry;
  children: ReactNode;
  onChanged: () => void;
}) {
  const { desktopApi, entry } = props;
  const request = desktopApi?.opencodeSetup;
  const [runtime, setRuntime] = useState<OpenCodeRuntimeStatus>();
  const [release, setRelease] = useState<OpenCodeReleaseStatus>();
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string>();
  const [installing, setInstalling] = useState(false);
  const [runtimeError, setRuntimeError] = useState<string>();
  const progress = useManagedRuntimeProgress(desktopApi, "opencode", { installing });
  const mountedRef = useRef(true);
  const checkSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  async function send(action: OpenCodeSetupRequest): Promise<OpenCodeSetupResult> {
    return await request?.(action).catch(() => ({
      ok: false, message: "OpenCode setup is unavailable. Try again.",
    })) ?? { ok: false, message: "OpenCode setup is unavailable in this build." };
  }

  async function checkForUpdates(force: boolean): Promise<void> {
    const seq = ++checkSeqRef.current;
    setChecking(true);
    setCheckError(undefined);
    const result = await send({ action: "check-update", force });
    if (!mountedRef.current || seq !== checkSeqRef.current) return;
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
    void request?.({ action: "read" }).then((result) => {
      if (!current) return;
      if (result.ok) {
        setRuntime(result.runtime);
        if (result.runtime && result.runtime.status !== "unsupported") {
          void checkForUpdatesRef.current(false);
        }
      } else setRuntimeError(result.message);
    }).catch(() => {
      if (current) setRuntimeError("Could not check the managed OpenCode installation.");
    });
    return () => { current = false; };
  }, [request]);

  const onChangedRef = useRef(props.onChanged);
  onChangedRef.current = props.onChanged;
  const ownInstallRef = useRef(false);

  const installedAt = progress?.phase === "ready" ? progress.updatedAt : undefined;
  useEffect(() => {
    if (installedAt === undefined) return;
    let current = true;
    const triggeredElsewhere = !ownInstallRef.current;
    void request?.({ action: "read" }).then((result) => {
      if (!current) return;
      if (result.ok && result.runtime) setRuntime(result.runtime);
      if (triggeredElsewhere) onChangedRef.current();
    }).catch(() => undefined);
    return () => { current = false; };
  }, [installedAt, request]);

  async function install() {
    ownInstallRef.current = true;
    setInstalling(true);
    setRuntimeError(undefined);
    try {
      const result = await send({ action: "install" });
      if (!mountedRef.current) return;
      setInstalling(false);
      if (!result.ok) {
        setRuntimeError(result.message);
        return;
      }
      setRuntime(result.runtime);
      props.onChanged();
    } finally {
      ownInstallRef.current = false;
    }
  }

  if (!request) return props.children;
  const view = opencodeRuntimeView({ runtime, release, entry });
  const openGuide = () => {
    void send({ action: "install-guide" }).then((result) => {
      if (!result.ok) setRuntimeError(result.message);
    });
  };

  return (
    <>
      <SettingsField
        layout="stacked"
        label="Runtime"
        fieldId={OPENCODE_RUNTIME_FIELD_ID}
        sub="PwrAgent downloads OpenCode's official native binary from npm, verifies its SHA-512 checksum and version, and passes configured OpenAI-compatible providers and API keys over Chat Completions without writing keys to disk."
        error={progress?.phase === "failed" ? undefined : runtimeError ?? checkError}
        control={
          <div className="settings-paths">
            {progress ? (
              <ManagedRuntimeProgressStrip progress={progress} onRetry={installing ? undefined : () => void install()} />
            ) : null}
            {!progress || progress.phase === "failed" ? (
              <OpenCodeRuntimeStatusLine
                view={view}
                busy={installing}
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
    </>
  );
}

export function OpenCodeRuntimeStatusLine(props: {
  view: OpenCodeRuntimeView;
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
          PwrAgent cannot install OpenCode on this computer’s architecture. Use the manual install guide.
        </span>
      );
      break;
    case "not-installed":
      line = (
        <>
          <span className="status-dot" aria-hidden="true" />
          <span className="acp-build__state">
            {view.detectedVersion
              ? `Not installed by PwrAgent · using your OpenCode ${view.detectedVersion}`
              : "OpenCode is not installed."}
            {view.latestVersion ? ` · OpenCode’s current release is ${view.latestVersion}` : ""}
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
            ? "installed · OpenCode is off"
            : view.notInUseReason === "other-install"
              ? "installed · not in use, another OpenCode install is active"
              : "installed",
        ...(view.updateAvailable
          ? [`${view.latestVersion} available`]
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
                : `Install OpenCode${latest ? ` ${latest}` : ""}`}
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
