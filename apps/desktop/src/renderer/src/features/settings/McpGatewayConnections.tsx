import { useEffect, useId, useState, type ReactNode } from "react";
import type { DesktopApi } from "../../lib/desktop-api";
import { summarizeAgentMcpImport } from "./AgentMcpImportView";
import "./mcp-gateway-welcome.css";

type ImportSummary = ReturnType<typeof summarizeAgentMcpImport>;

const sourceList = new Intl.ListFormat("en", { type: "conjunction" });

/**
 * Settings → Plugins & MCPs → MCP Gateway: the Add server composer with what
 * surrounds it.
 *
 * With connections set up (or still loading) that is the Installed bar above
 * the composer and the rows below it. With none, it is a welcome panel with
 * three ways to start, paste first: the composer becomes the paste tile's
 * field, and the import tile shows only when another agent CLI has a server
 * PwrAgent does not, and says how many.
 *
 * The composer keeps one place in the tree in both layouts, so the first add
 * (or the last remove) never remounts it: a remount would drop an open form
 * or a batch's failures, and replay the last add request.
 */
export function McpGatewayConnections(props: {
  /** Nothing is set up: show the welcome panel. */
  welcome: boolean;
  desktopApi?: DesktopApi;
  /** The Add server composer. None without a desktop API. */
  composer?: ReactNode;
  /** The Installed bar, above the composer when not welcoming. */
  inventoryBar: ReactNode;
  /** The installed rows, or their loading line, below the composer. */
  inventory: ReactNode;
  /** Another connection change is running on the page. */
  disabled: boolean;
  onBrowseCatalog: () => void;
  onImport: () => void;
}) {
  const headingId = useId();
  const welcome = props.welcome;
  const importSummary = useAgentMcpImportSummary(welcome ? props.desktopApi : undefined);
  const showComposerTile = welcome && props.composer !== undefined && props.composer !== null;

  // Each slot below renders in both layouts, as null where it does not apply,
  // and the wrappers only change class: that is what keeps the composer put.
  return (
    <div
      aria-labelledby={welcome ? headingId : undefined}
      className={welcome ? "mcp-gateway-welcome" : "mcp-gateway-connections"}
      role={welcome ? "group" : undefined}
    >
      {welcome ? (
        <h3 className="mcp-gateway-welcome__title" id={headingId}>Give your agents tools</h3>
      ) : null}
      {welcome ? (
        <p className="mcp-gateway-welcome__lede">
          PwrAgent holds each server&rsquo;s sign-in and keeps it fresh, and the Codex and ACP threads you choose use
          the server.
        </p>
      ) : null}
      <div className={welcome ? "mcp-gateway-welcome__tiles" : "mcp-gateway-connections__slot"}>
        <div
          className={showComposerTile
            ? "mcp-gateway-welcome__tile mcp-gateway-welcome__tile--primary"
            : "mcp-gateway-connections__slot"}
        >
          {showComposerTile ? (
            <TileIcon>
              <path d="M6 1.8v3.4M10 1.8v3.4M4 5.2h8v2.6a4 4 0 0 1-8 0V5.2ZM8 11.8v2.4" strokeLinecap="round" />
            </TileIcon>
          ) : null}
          {showComposerTile ? <h4 className="mcp-gateway-welcome__tile-title">Paste a server</h4> : null}
          {showComposerTile ? (
            <p className="mcp-gateway-welcome__tile-text">A URL, an npx command, or a JSON config block.</p>
          ) : null}
          {welcome ? null : props.inventoryBar}
          {props.composer}
          {welcome ? null : props.inventory}
        </div>
        {welcome && importSummary && importSummary.count > 0 ? (
          <div className="mcp-gateway-welcome__tile">
            <TileIcon>
              <path
                d="M8 2v8M4.8 6.8 8 10l3.2-3.2M2.5 11.5v1.2c0 .7.6 1.3 1.3 1.3h8.4c.7 0 1.3-.6 1.3-1.3v-1.2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </TileIcon>
            <h4 className="mcp-gateway-welcome__tile-title">Import from your agents</h4>
            <p className="mcp-gateway-welcome__tile-text">
              {`Found ${serverCount(importSummary.count)} in ${sourceList.format(importSummary.sourceLabels)}. `}
              {importSummary.sourceLabels.length === 1
                ? "Its config file stays unchanged."
                : "Their config files stay unchanged."}
            </p>
            <button
              className="button button--secondary mcp-gateway-welcome__action"
              disabled={props.disabled}
              type="button"
              onClick={props.onImport}
            >
              {`Review ${serverCount(importSummary.count)}`}
            </button>
          </div>
        ) : null}
        {welcome ? (
          <div className="mcp-gateway-welcome__tile">
            <TileIcon>
              <rect height="5" rx="1.2" width="5" x="2" y="2" />
              <rect height="5" rx="1.2" width="5" x="9" y="2" />
              <rect height="5" rx="1.2" width="5" x="2" y="9" />
              <rect height="5" rx="1.2" width="5" x="9" y="9" />
            </TileIcon>
            <h4 className="mcp-gateway-welcome__tile-title">Browse the catalog</h4>
            <p className="mcp-gateway-welcome__tile-text">
              GitHub and other servers PwrAgent knows how to set up and sign in to.
            </p>
            <button
              className="button button--secondary mcp-gateway-welcome__action"
              disabled={props.disabled}
              type="button"
              onClick={props.onBrowseCatalog}
            >
              Open catalog
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function serverCount(count: number): string {
  return count === 1 ? "1 server" : `${count} servers`;
}

function TileIcon(props: { children: ReactNode }) {
  return (
    <span aria-hidden="true" className="mcp-gateway-welcome__icon">
      <svg fill="none" stroke="currentColor" strokeWidth="1.5" viewBox="0 0 16 16">
        {props.children}
      </svg>
    </span>
  );
}

/**
 * Scans the agent CLIs' own config files once, as the import view does with no
 * project folder added. Undefined until the scan answers, when it fails, and
 * without an API to scan with.
 */
function useAgentMcpImportSummary(desktopApi: DesktopApi | undefined): ImportSummary | undefined {
  const [summary, setSummary] = useState<ImportSummary>();
  const scan = desktopApi?.scanAgentMcpConfigs;
  useEffect(() => {
    setSummary(undefined);
    if (!scan) return;
    let current = true;
    scan({})
      .then((response) => {
        if (current) setSummary(summarizeAgentMcpImport(response));
      })
      .catch(() => {
        if (current) setSummary(undefined);
      });
    return () => {
      current = false;
    };
  }, [scan]);
  return summary;
}
