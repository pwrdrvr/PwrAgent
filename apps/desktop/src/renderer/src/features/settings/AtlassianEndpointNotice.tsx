import { useEffect, useRef, useState } from "react";
import { ATLASSIAN_ROVO_MCP_V2_URL } from "@pwragent/shared/atlassian-mcp";
import { copyText } from "../../lib/copy-text";
import type { DesktopApi } from "../../lib/desktop-api";

/**
 * Under an Atlassian connection that still reaches a v1 endpoint: what to
 * change, the address to change it to, and the way into the change.
 *
 * Quiet by design. Factory keeps working on v1 until Atlassian retires it, so
 * this is a line in the row's detail, not a panel; the tone sits on the label
 * and the label says the date in words, so it never rests on color alone.
 */
export function AtlassianEndpointNotice(props: {
  desktopApi?: DesktopApi;
  disabled: boolean;
  /** Opens the connection's Edit form, where its address changes. */
  onEdit?: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const resetTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(resetTimer.current), []);

  return (
    <div className="settings-mcp-row__notice" data-testid="atlassian-v1-endpoint-notice">
      <p className="settings-mcp-row__state">
        <span className="settings-mcp-row__notice-label">Retires March 1, 2027.</span>{" "}
        This connection uses Atlassian&rsquo;s retiring v1 endpoint. Update it to{" "}
        <code className="settings-mcp-row__notice-url">{ATLASSIAN_ROVO_MCP_V2_URL}</code> and authorize it again.
      </p>
      <div className="settings-mcp-row__notice-actions">
        <button
          className="button button--ghost"
          type="button"
          onClick={() => {
            void copyText(ATLASSIAN_ROVO_MCP_V2_URL, props.desktopApi).then(
              () => {
                setCopied(true);
                window.clearTimeout(resetTimer.current);
                resetTimer.current = window.setTimeout(() => setCopied(false), 1500);
              },
              () => setCopied(false),
            );
          }}
        >
          {copied ? "Copied" : "Copy v2 address"}
        </button>
        {props.onEdit ? (
          <button
            className="button button--secondary"
            disabled={props.disabled}
            type="button"
            onClick={props.onEdit}
          >
            Edit connection
          </button>
        ) : null}
      </div>
    </div>
  );
}
