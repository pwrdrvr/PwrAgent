import { useCallback, useEffect, useMemo, useState } from "react";
import type { CodexUserUpdateState } from "../../../../shared/codex-user-update";
import { ProgressStrip } from "../../components/ProgressStrip";
import { CloseIcon } from "../../icons";
import { OPENAI_CODEX_RELEASES_URL } from "../../lib/codex-release-channel";
import { copyText } from "../../lib/copy-text";
import type { DesktopApi } from "../../lib/desktop-api";
import { isFederationViewerWindow } from "../../lib/federation-window";
import { buildCodexUpdatePillView, type CodexUpdatePillAction } from "./codex-update-pill";

type CodexUpdateApi = Pick<
  DesktopApi,
  "copyText" | "readCodexUserUpdate" | "startCodexUserUpdate" | "onCodexUserUpdate"
>;

/**
 * The sidebar's Codex update status: a newer stock Codex, the update PwrAgent
 * is running, or how it ended. Small and at the bottom of the rail, never a
 * dialog. An offer is a one-line pill; from the Update click on, the run is
 * the shared `ProgressStrip` every download card draws. Dismissals last for
 * this window's session; a release still not installed asks again at the next
 * launch.
 */
export function CodexUpdatePill(props: {
  desktopApi?: CodexUpdateApi;
  /**
   * Changes when the Codex PwrAgent launches changes (another executable, a
   * new version), so the offer is read again.
   */
  codexIdentity?: string;
}) {
  const { desktopApi, codexIdentity } = props;
  // Stock Codex updates act on this local machine only — never the peer a
  // federation viewer window fronts.
  const isViewerWindow = isFederationViewerWindow();
  const [state, setState] = useState<CodexUserUpdateState>();
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());
  const [startError, setStartError] = useState<string>();
  const [starting, setStarting] = useState(false);

  useEffect(() => {
    if (isViewerWindow) return;
    return desktopApi?.onCodexUserUpdate?.((next) => setState(next));
  }, [desktopApi, isViewerWindow]);

  // A start failure describes the state it was pressed in; a newer one from
  // main replaces it.
  useEffect(() => {
    setStartError(undefined);
  }, [state]);

  useEffect(() => {
    if (isViewerWindow) return;
    let current = true;
    void desktopApi?.readCodexUserUpdate?.()
      .then((next) => {
        if (current) setState(next);
      })
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, [desktopApi, codexIdentity, isViewerWindow]);

  const baseView = useMemo(
    () => buildCodexUpdatePillView(state, dismissed, { starting }),
    [state, dismissed, starting],
  );
  const view = useMemo(() => {
    if (!baseView || !startError) return baseView;
    if (baseView.kind === "offer") {
      return { ...baseView, tone: "error" as const, description: startError };
    }
    // Try again on a settled run that main refused to start.
    return baseView.dismissKeys.length
      ? { ...baseView, strip: { ...baseView.strip, tone: "error" as const, line: startError } }
      : baseView;
  }, [baseView, startError]);

  const dismiss = useCallback(() => {
    if (!view) return;
    setStartError(undefined);
    setDismissed((previous) => new Set([...previous, ...view.dismissKeys]));
  }, [view]);

  useEffect(() => {
    if (!view?.autoDismissMs) return undefined;
    const timer = setTimeout(dismiss, view.autoDismissMs);
    return () => clearTimeout(timer);
  }, [view?.key, view?.autoDismissMs, dismiss]);

  const runAction = useCallback(async (action: CodexUpdatePillAction) => {
    if (action.kind === "copy") {
      await copyText(action.command, desktopApi);
      return;
    }
    if (action.kind === "releases") {
      window.open(OPENAI_CODEX_RELEASES_URL, "_blank", "noopener,noreferrer");
      return;
    }
    if (!desktopApi?.startCodexUserUpdate || starting) return;
    setStarting(true);
    setStartError(undefined);
    try {
      setState(await desktopApi.startCodexUserUpdate(state?.offerId));
    } catch (error) {
      setStartError(error instanceof Error ? error.message : String(error));
    } finally {
      setStarting(false);
    }
  }, [desktopApi, starting, state?.offerId]);

  if (isViewerWindow || !view) return null;
  if (view.kind === "run") {
    const { strip } = view;
    return (
      <div
        className={`codex-update-pill codex-update-pill--run codex-update-pill--${view.tone}`}
        role="status"
        aria-live="polite"
        aria-busy={view.tone === "loading" || undefined}
        data-testid="codex-update-pill"
      >
        <ProgressStrip
          eyebrow={strip.eyebrow}
          line={strip.line}
          reservedLines={strip.reservedLines}
          steps={strip.steps}
          tag={strip.tag}
          testId="codex-update-strip"
          tone={strip.tone}
          track={strip.track}
        >
          {view.dismissKeys.length ? (
            <div className="codex-update-pill__actions">
              {view.action ? (
                <button
                  className="button button--primary codex-update-pill__button"
                  type="button"
                  disabled={starting}
                  onClick={() => { void runAction(view.action!); }}
                >
                  {view.action.label}
                </button>
              ) : null}
              <button
                className="button button--ghost codex-update-pill__button"
                type="button"
                onClick={dismiss}
              >
                Dismiss
              </button>
            </div>
          ) : (
            // A running update has nothing to dismiss yet. The row's space
            // is held anyway, so Dismiss arriving with the outcome does not
            // move the card.
            <div aria-hidden="true" className="codex-update-pill__actions codex-update-pill__actions--reserved">
              <button
                className="button button--ghost codex-update-pill__button"
                disabled
                tabIndex={-1}
                type="button"
              >
                Dismiss
              </button>
            </div>
          )}
        </ProgressStrip>
      </div>
    );
  }
  return (
    <div
      className={`codex-update-pill codex-update-pill--${view.tone}`}
      role="status"
      aria-live="polite"
      data-testid="codex-update-pill"
    >
      <span className="codex-update-pill__mark" aria-hidden="true">
        <span className="codex-update-pill__dot" />
      </span>
      <div className="codex-update-pill__text">
        <span className="codex-update-pill__title">{view.title}</span>
        <span className="codex-update-pill__description">{view.description}</span>
      </div>
      {view.action ? (
        <button
          className="codex-update-pill__action"
          type="button"
          disabled={starting}
          onClick={() => { void runAction(view.action!); }}
        >
          {view.action.label}
        </button>
      ) : null}
      <button
        className="codex-update-pill__dismiss"
        type="button"
        aria-label="Dismiss Codex update"
        onClick={dismiss}
      >
        <CloseIcon size={12} aria-hidden="true" />
      </button>
    </div>
  );
}
