import { useEffect, useRef, useState, type ReactNode } from "react";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { ClaudeGatewaySignInProgress } from "@pwragent/shared/contracts/claude-gateway";
import type { DesktopApi } from "../../lib/desktop-api";
import { ClaudeGatewaySignInDialog, ClaudeGatewayStopDialog, claudeGatewayErrorMessage } from "./ClaudeGatewaySignInDialog";
import { SegmentedControl } from "./SettingsLayout";
import { SettingsCopyValue } from "./SettingsCopyValue";

export const CLAUDE_SIGN_IN_FIELD_ID = "settings-claude-sign-in";

const CLAUDE_SIGN_IN_COMMAND = "claude auth login";
const CLAUDE_PROVIDERS_GUIDE_URL = "https://code.claude.com/docs/en/third-party-integrations";

export type ClaudeSignInMode = "account" | "gateway";

/**
 * Every way Claude Code can sign in, in one place: a Claude account in the
 * browser, or an LLM gateway (Claude Desktop's "third-party inference" with
 * interactive sign-in). The Setup checklist's Account step shows `controls`
 * while the account needs a sign-in, and again when the operator picks
 * Change. `dialogs` stay mounted outside the step, so a sign-in that
 * finishes, and turns the step done, keeps its dialog until it closes.
 */
export function useClaudeSignInMethod(props: {
  backend?: BackendSummary;
  desktopApi?: DesktopApi;
  /** Starts the Claude account sign-in in the browser. */
  onSignIn?: () => void;
  signingIn?: boolean;
  /** Re-read Claude's summary after a gateway sign-in or sign-out. */
  onChecked: () => Promise<void>;
  /** The sign-in finished or was stopped; the step can close. */
  onFinished?: () => void;
}): { controls: ReactNode; dialogs: ReactNode; mode: ClaudeSignInMode } {
  const onCheckedRef = useRef(props.onChecked);
  const onFinishedRef = useRef(props.onFinished);
  useEffect(() => {
    onCheckedRef.current = props.onChecked;
    onFinishedRef.current = props.onFinished;
  }, [props.onChecked, props.onFinished]);
  const installation = props.backend?.claude;
  const executable = installation?.executable;
  const loginCommand = installation?.loginCommand ?? CLAUDE_SIGN_IN_COMMAND;
  const signedIn = installation?.authStatus === "signed-in";
  const apiKey = signedIn && installation?.authMethod === "api-key";
  const external = signedIn && installation?.authMethod === "external";
  const gatewaySignedIn = signedIn && installation?.authMethod === "gateway";
  const gatewayConfigured = gatewaySignedIn || Boolean(installation?.gatewayUrl);
  const canSignInToGateway = Boolean(props.desktopApi?.claudeGateway && installation?.gatewaySignIn);
  const offersGateway = canSignInToGateway || gatewayConfigured;
  // The switch follows what Claude Code reports until the operator picks.
  const [chosenMode, setChosenMode] = useState<ClaudeSignInMode>();
  const mode: ClaudeSignInMode = chosenMode ?? (gatewayConfigured ? "gateway" : "account");
  const [urlDraft, setUrlDraft] = useState<string>();
  const gatewayUrl = urlDraft ?? installation?.gatewayUrl ?? "";
  const [starting, setStarting] = useState(false);
  const [gatewayError, setGatewayError] = useState<string>();
  const [signIn, setSignIn] = useState<{ progress: ClaudeGatewaySignInProgress; url: string }>();
  const [stopping, setStopping] = useState<{ busy: boolean; error?: string }>();
  const [signingOut, setSigningOut] = useState(false);

  const refresh = () => { void onCheckedRef.current().catch(() => {}); };
  const startGatewaySignIn = async (): Promise<void> => {
    const api = props.desktopApi;
    if (!api?.claudeGateway) return;
    setStarting(true);
    setGatewayError(undefined);
    setSignIn(undefined);
    try {
      const result = await api.claudeGateway({ action: "start", url: gatewayUrl });
      if (result.progress) setSignIn({ progress: result.progress, url: gatewayUrl.trim() });
    } catch (caught) {
      setGatewayError(claudeGatewayErrorMessage(caught));
    } finally {
      setStarting(false);
    }
  };
  const signOut = async (forget: boolean): Promise<void> => {
    const api = props.desktopApi;
    if (!api?.claudeGateway) return;
    await api.claudeGateway({ action: "signOut", forget });
    // Read the summary before the switch stops being pinned to the choice.
    await onCheckedRef.current().catch(() => {});
  };
  const chooseMode = (next: ClaudeSignInMode) => {
    if (next === "account" && gatewayConfigured) {
      setStopping({ busy: false });
      return;
    }
    setGatewayError(undefined);
    setChosenMode(next);
  };

  let controls: ReactNode = null;
  if (executable && external) {
    controls = (
      <div className="settings-fields" id={CLAUDE_SIGN_IN_FIELD_ID}>
        <p className="settings-field__help">
          Claude Code is set up for another provider, such as Bedrock, Vertex AI, Foundry, or an API key. PwrAgent uses that setup as it is.
        </p>
        <div className="settings-inline-actions">
          <a className="button button--secondary" href={CLAUDE_PROVIDERS_GUIDE_URL} target="_blank" rel="noreferrer">
            Open provider guide
          </a>
        </div>
      </div>
    );
  } else if (executable) {
    const accountControls = (
      <>
        {props.onSignIn ? (
          <div className="settings-inline-actions">
            <button
              type="button"
              className={signedIn ? "button button--secondary" : "button button--primary"}
              disabled={props.signingIn}
              onClick={props.onSignIn}
            >
              {props.signingIn
                ? "Waiting for Claude sign-in…"
                : signedIn || installation?.authStatus === "session-expired" ? "Sign in again" : "Sign in with browser"}
            </button>
          </div>
        ) : null}
        <p className="settings-field__help">
          {props.onSignIn
            ? signedIn
              ? "To use another Claude account, sign in again or run this in your terminal."
              : "Opens Claude's sign-in page in your default browser. Prefer a terminal? Run this, then check again."
            : "Run this in your terminal, then check again."}
        </p>
        <SettingsCopyValue
          value={apiKey ? `${loginCommand} --claudeai` : loginCommand}
          desktopApi={props.desktopApi}
          label="Claude sign-in command"
        />
        {offersGateway ? null : (
          <p className="settings-field__help">
            Using an LLM gateway? Gateway sign-in needs Claude Code 2.1.330 or newer.
          </p>
        )}
      </>
    );
    const gatewayControls = gatewaySignedIn ? (
      <>
        <span className="settings-pathrow__path" title={installation?.gatewayUrl}>
          {installation?.gatewayUrl ?? "Signed in through a gateway"}
        </span>
        <p className="settings-field__help">
          Claude Code renews the gateway token itself, and lists the models the gateway offers. Billed by your gateway; Claude plan limits do not apply.
        </p>
        <div className="settings-inline-actions">
          <button
            type="button"
            className="button button--secondary"
            disabled={starting || signingOut || !canSignInToGateway || !installation?.gatewayUrl}
            onClick={() => { void startGatewaySignIn(); }}
          >
            {starting ? "Starting…" : "Sign in again"}
          </button>
          <button
            type="button"
            className="button button--ghost"
            disabled={starting || signingOut}
            onClick={() => {
              setSigningOut(true);
              setGatewayError(undefined);
              void signOut(false)
                .catch((caught: unknown) => setGatewayError(claudeGatewayErrorMessage(caught)))
                .finally(() => setSigningOut(false));
            }}
          >
            {signingOut ? "Signing out…" : "Sign out"}
          </button>
        </div>
      </>
    ) : (
      <>
        <input
          aria-label="Gateway URL"
          className="settings-input"
          type="url"
          inputMode="url"
          autoComplete="off"
          spellCheck={false}
          placeholder="https://gateway.example.com"
          value={gatewayUrl}
          onChange={(event) => setUrlDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && gatewayUrl.trim() && !starting && canSignInToGateway) void startGatewaySignIn();
          }}
        />
        <div className="settings-inline-actions">
          <button
            type="button"
            className="button button--primary"
            disabled={!canSignInToGateway || !gatewayUrl.trim() || starting}
            onClick={() => { void startGatewaySignIn(); }}
          >
            {starting ? "Starting…" : "Sign in to gateway"}
          </button>
        </div>
        <p className="settings-field__help">
          {canSignInToGateway
            ? <>Your LLM gateway’s address, such as a BiFrost server. Claude Code opens the gateway’s sign-in page in your browser, keeps the token, and lists the models the gateway offers. This also sets <code>forceLoginGatewayUrl</code> in Claude Code’s <code>settings.json</code>, so <code>claude</code> in a terminal signs in through this gateway too.</>
            : "Gateway sign-in needs Claude Code 2.1.330 or newer. Update Claude Code, then check again."}
        </p>
      </>
    );
    controls = (
      <div className="settings-fields">
        {offersGateway ? (
          <div id={CLAUDE_SIGN_IN_FIELD_ID}>
            <SegmentedControl<ClaudeSignInMode>
              label="Claude sign-in method"
              options={[
                { label: "Claude account", value: "account" },
                { label: "LLM gateway", value: "gateway" },
              ]}
              value={mode}
              onChange={chooseMode}
            />
          </div>
        ) : null}
        {mode === "gateway" && offersGateway ? gatewayControls : (
          <div className="settings-fields" id={offersGateway ? undefined : CLAUDE_SIGN_IN_FIELD_ID}>
            {accountControls}
          </div>
        )}
        {gatewayError ? <p className="settings-row__error" role="alert">{gatewayError}</p> : null}
      </div>
    );
  }

  const dialogs = (
    <>
      {signIn && props.desktopApi ? (
        <ClaudeGatewaySignInDialog
          key={signIn.progress.id}
          desktopApi={props.desktopApi}
          initial={signIn.progress}
          gatewayUrl={signIn.url}
          onDone={() => {
            setSignIn(undefined);
            setChosenMode(undefined);
            setUrlDraft(undefined);
            refresh();
            onFinishedRef.current?.();
          }}
          onRetry={() => { void startGatewaySignIn(); }}
          onClose={() => {
            setSignIn(undefined);
            // The URL is in Claude Code's settings now; show what it reports.
            refresh();
          }}
        />
      ) : null}
      {stopping ? (
        <ClaudeGatewayStopDialog
          gatewayUrl={installation?.gatewayUrl}
          signedIn={gatewaySignedIn}
          busy={stopping.busy}
          error={stopping.error}
          onCancel={() => setStopping(undefined)}
          onConfirm={() => {
            setStopping({ busy: true });
            void signOut(true).then(
              () => {
                setStopping(undefined);
                // The refreshed summary names no gateway, so the switch follows it again.
                setChosenMode(undefined);
                setUrlDraft(undefined);
              },
              (caught: unknown) => setStopping({ busy: false, error: claudeGatewayErrorMessage(caught) }),
            );
          }}
        />
      ) : null}
    </>
  );

  return { controls, dialogs, mode };
}
