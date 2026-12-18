import { useEffect, useId, useRef, useState } from "react";
import type { McpPendingAuthorization } from "@pwragent/shared/contracts/mcp-connections";
import type { DesktopApi } from "../../lib/desktop-api";

export function McpSignInPanel(props: {
  connectionId: string;
  displayName: string;
  pendingAuthorization?: McpPendingAuthorization;
  desktopApi?: DesktopApi;
  onSubmitted?: () => Promise<void>;
}) {
  const pasteId = useId();
  const pasteInputId = useId();
  const pasteInputRef = useRef<HTMLInputElement | null>(null);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [callbackUrl, setCallbackUrl] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [pasteError, setPasteError] = useState<string>();
  const [copiedLink, setCopiedLink] = useState(false);

  const authUrl = props.pendingAuthorization?.authorizationUrl;
  const canSubmitPaste = Boolean(props.desktopApi?.submitMcpAuthorizationCallback);

  useEffect(() => {
    if (pasteOpen) {
      pasteInputRef.current?.focus();
    }
  }, [pasteOpen]);

  const handleOpenPage = () => {
    if (!authUrl) return;
    window.open(authUrl, "_blank", "noopener,noreferrer");
  };

  const handleCopyLink = async () => {
    if (!authUrl) return;
    try {
      if (props.desktopApi?.copyText) {
        await props.desktopApi.copyText(authUrl);
      } else if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(authUrl);
      }
      setCopiedLink(true);
      window.setTimeout(() => setCopiedLink(false), 2000);
    } catch {
      // Clipboard unavailable.
    }
  };

  const handleSubmit = async () => {
    const submit = props.desktopApi?.submitMcpAuthorizationCallback;
    if (!submit || submitting) return;
    setSubmitting(true);
    setPasteError(undefined);
    try {
      await submit({
        connectionId: props.connectionId,
        callbackUrl: callbackUrl.trim(),
      });
      setCallbackUrl("");
      await props.onSubmitted?.();
    } catch (error) {
      setPasteError(error instanceof Error ? error.message : String(error));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="settings-mcp-signin">
      <div className="settings-mcp-signin__head">
        <span className="settings-mcp-signin__status">
          Waiting for you to approve in your browser&hellip;
        </span>
        {authUrl ? (
          <span className="settings-mcp-signin__actions">
            <button
              className="button button--secondary"
              disabled={submitting}
              type="button"
              onClick={handleOpenPage}
            >
              Open sign-in page
            </button>
            <button
              className="button button--ghost"
              disabled={submitting}
              type="button"
              onClick={() => void handleCopyLink()}
            >
              {copiedLink ? "Copied" : "Copy link"}
            </button>
          </span>
        ) : null}
      </div>

      {canSubmitPaste ? (
        <>
          <button
            aria-controls={pasteId}
            aria-expanded={pasteOpen}
            className="settings-mcp-disclosure"
            disabled={submitting}
            type="button"
            onClick={() => setPasteOpen((open) => !open)}
          >
            <span aria-hidden="true" className="settings-mcp-disclosure__chevron" />
            <span className="settings-mcp-disclosure__meta">
              Signing in on another device? Paste the address it ended on
            </span>
          </button>

          {pasteOpen ? (
            <div className="settings-mcp-signin__paste" id={pasteId}>
              <label className="settings-mcp-signin__paste-label" htmlFor={pasteInputId}>
                Address the browser ended on
              </label>
              <span className="settings-mcp-signin__paste-row">
                <input
                  ref={pasteInputRef}
                  aria-describedby={`${pasteInputId}-desc`}
                  aria-invalid={pasteError ? true : undefined}
                  autoCapitalize="off"
                  autoComplete="off"
                  className="settings-input"
                  disabled={submitting}
                  id={pasteInputId}
                  placeholder="http://127.0.0.1:53682/oauth/callback?code=…&state=…"
                  spellCheck={false}
                  value={callbackUrl}
                  onChange={(event) => {
                    setCallbackUrl(event.target.value);
                    if (pasteError) setPasteError(undefined);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      void handleSubmit();
                    }
                  }}
                />
                <button
                  className="button button--secondary"
                  disabled={submitting || !callbackUrl.trim()}
                  type="button"
                  onClick={() => void handleSubmit()}
                >
                  {submitting ? "Finishing\u2026" : "Finish sign-in"}
                </button>
              </span>
              {pasteError ? (
                <span className="settings-mcp-signin__error" id={`${pasteInputId}-desc`} role="alert">
                  {pasteError}
                </span>
              ) : (
                <span className="settings-mcp-signin__hint" id={`${pasteInputId}-desc`}>
                  Copy the whole address from the address bar, even if the page says it can&rsquo;t be reached.
                </span>
              )}
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
