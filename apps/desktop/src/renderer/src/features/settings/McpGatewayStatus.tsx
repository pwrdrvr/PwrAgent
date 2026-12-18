import type { ReactNode } from "react";
import { isDefaultSource } from "./SettingsLayout";
import { SettingsSwitch } from "./SettingsSwitch";
import "./mcp-gateway-status.css";

/**
 * Settings → Plugins & MCPs → MCP Gateway: the strip that opens the managed
 * connections. It states whether the gateway is on and what that means, in
 * one sentence, with the one switch on the right edge. The section header's
 * chip carries the readiness counts, so the strip does not repeat them.
 *
 * It replaced a 220px-label settings field whose switch sat beside a
 * five-line description with most of the row empty, under a section
 * description that said the same thing again.
 */
export function McpGatewayStatus(props: {
  enabled: boolean;
  /** A write is in flight; the switch waits for it. */
  saving?: boolean;
  /** Where the setting comes from (`default`, `config`), as other fields show it. */
  source?: ReactNode;
  onChange: (next: boolean) => void;
}) {
  return (
    <div
      className={`mcp-gateway-status${props.enabled ? "" : " mcp-gateway-status--off"}`}
      data-state={props.enabled ? "on" : "off"}
    >
      <span aria-hidden="true" className="mcp-gateway-status__mark">
        <svg fill="none" viewBox="0 0 20 20">
          <path
            d="M10 2.5 3.5 5v4.6c0 3.9 2.8 6.9 6.5 7.9 3.7-1 6.5-4 6.5-7.9V5L10 2.5Z"
            stroke="currentColor"
            strokeLinejoin="round"
            strokeWidth="1.6"
          />
          {props.enabled ? (
            <path
              d="m7.2 10 2 2 3.8-4"
              stroke="currentColor"
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth="1.6"
            />
          ) : (
            <path
              d="M8.3 7.6v4.8M11.7 7.6v4.8"
              stroke="currentColor"
              strokeLinecap="round"
              strokeWidth="1.6"
            />
          )}
        </svg>
        <span className="mcp-gateway-status__pip" />
      </span>
      <div className="mcp-gateway-status__text">
        <p className="mcp-gateway-status__title">
          <span>{props.enabled ? "Gateway on" : "Gateway off"}</span>
          {props.source && !isDefaultSource(props.source) ? (
            <span className="settings-source">{props.source}</span>
          ) : null}
        </p>
        <p className="mcp-gateway-status__line">
          {props.enabled
            ? "Threads reach these servers through a local proxy. Sign-ins stay encrypted in this profile and refresh on their own."
            : "No thread can reach these servers right now. Sign-ins and every thread's choices are kept, so turning it on restores them."}
        </p>
      </div>
      {/* A direct child, so a search reveal outlines the whole strip. */}
      <SettingsSwitch
        checked={props.enabled}
        disabled={props.saving}
        label="Managed MCP gateway"
        searchKeywords={["MCP proxy", "turn off MCP", "OAuth credentials"]}
        onChange={props.onChange}
      />
    </div>
  );
}
