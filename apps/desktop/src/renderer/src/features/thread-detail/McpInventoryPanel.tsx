import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { AppServerNotification } from "@pwragent/shared/contracts/normalized-app-server";
import type { CodexMcpInventoryDetail, CodexMcpServerSummary } from "@pwragent/shared/contracts/agent";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { describeMcpAuthStatus } from "@pwragent/shared/mcp-auth-status";
import { McpInventoryLine } from "../../components/McpInventoryLine";
import { CheckIcon, CloseIcon } from "../../icons";
import type { DesktopApi } from "../../lib/desktop-api";
import { readRendererFederationTarget } from "../../lib/federation-window";
import { useViewportTooltip } from "../../lib/useViewportTooltip";

export type McpInventoryPanelRequest = {
  detail: CodexMcpInventoryDetail;
  requestId: number;
  servers?: CodexMcpServerSummary[];
};

/** A protocol failure or terminal login instruction can reveal the inventory.
 * Only the thread client's inventory can grant a row a Sign in action. */
export function codexMcpSignInHint(notice: AppServerNotification): string | undefined {
  if (notice.method === "mcpServer/startupStatus/updated" && notice.params.status === "failed") {
    const name = notice.params.name ?? notice.params.serverName;
    return typeof name === "string" ? name : undefined;
  }
  if (notice.method !== "item/completed") return undefined;
  const item = notice.params.item as { type?: string; text?: string } | undefined;
  if (item?.type !== "agentMessage" || typeof item.text !== "string") return undefined;
  return /\bcodex mcp login\s+["']?([\w.-]+)/.exec(item.text)?.[1];
}

type McpInventoryPanelProps = {
  desktopApi?: DesktopApi;
  onDismiss: () => void;
  onOpenImport?: () => void;
  onRetry?: () => Promise<boolean>;
  request: McpInventoryPanelRequest;
  thread: NavigationThreadSummary;
};

const RELOAD_TOOLTIP =
  "Re-read installed MCP configuration and queue it for loaded Codex threads. "
  + "Each thread receives the updated MCP list when its next turn starts.";
const TOOL_PREVIEW_LIMIT = 8;
const CATALOG_PREVIEW_LIMIT = 3;
const RELOAD_CONFIRMATION_MS = 5_000;

export function McpInventoryPanel(props: McpInventoryPanelProps) {
  const [collapsed, setCollapsed] = useState(false);
  const [servers, setServers] = useState<CodexMcpServerSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [signingIn, setSigningIn] = useState<string>();
  const signInAttempt = useRef<symbol | undefined>(undefined);
  useEffect(() => () => { signInAttempt.current = undefined; }, [props.thread.id]);
  const signIn = async (name: string, environmentId: string | null): Promise<void> => {
    if (!props.desktopApi?.signInThreadMcpServer || signInAttempt.current) return;
    const attempt = Symbol();
    signInAttempt.current = attempt;
    setSigningIn(name);
    setReloadStatus("Complete sign-in in your browser.");
    try {
      await props.desktopApi.signInThreadMcpServer({ threadId: props.thread.id, name, environmentId });
      if (signInAttempt.current !== attempt) return;
      const requested = await props.onRetry?.().catch(() => false);
      if (signInAttempt.current !== attempt) return;
      const status = requested ? "Signed in. Retry requested." : "Signed in. Send a reply to retry.";
      setReloadStatus(status);
      const inventory = await props.desktopApi.listThreadMcpServers?.({
        backend: props.thread.source, threadId: props.thread.id, detail: props.request.detail,
      }).catch(() => {
        if (signInAttempt.current === attempt) setReloadStatus(status + " Inventory could not be refreshed.");
      });
      if (signInAttempt.current === attempt && inventory) setServers(inventory.servers);
    } catch {
      if (signInAttempt.current === attempt) setReloadStatus("Sign-in or reload did not finish. Try again or open Settings → Plugins.");
    } finally {
      if (signInAttempt.current === attempt) {
        signInAttempt.current = undefined;
        setSigningIn(undefined);
      }
    }
  };
  const [reloading, setReloading] = useState(false);
  const [reloadConfirmed, setReloadConfirmed] = useState(false);
  const [reloadStatus, setReloadStatus] = useState<string>();
  const reloadConfirmationTimeoutRef = useRef<number | undefined>(undefined);
  const bodyId = useId();
  const reloadTooltip = useViewportTooltip({ className: "viewport-tooltip" });
  const rendererFederationTarget = useMemo(
    () => readRendererFederationTarget(),
    [],
  );
  const federationTarget =
    props.thread.federation?.ref.target ?? rendererFederationTarget;

  useEffect(() => {
    let cancelled = false;
    if (props.request.servers) {
      setServers(props.request.servers);
      setError(undefined);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(undefined);
    setReloadStatus(undefined);
    void props.desktopApi?.listThreadMcpServers?.({
      backend: props.thread.source,
      ...(federationTarget ? { federationTarget } : {}),
      threadId: props.thread.id,
      detail: props.request.detail,
    }).then((response) => {
      if (cancelled) return;
      setServers(response.servers);
      setLoading(false);
    }).catch((nextError: unknown) => {
      if (cancelled) return;
      setError(nextError instanceof Error ? nextError.message : String(nextError));
      setLoading(false);
    });
    if (!props.desktopApi?.listThreadMcpServers) {
      setError("MCP inventory is unavailable in this build.");
      setLoading(false);
    }
    return () => {
      cancelled = true;
    };
  }, [
    federationTarget,
    props.desktopApi,
    props.request.detail,
    props.request.requestId,
    props.request.servers,
    props.thread.id,
    props.thread.source,
  ]);

  useEffect(() => {
    return () => {
      if (reloadConfirmationTimeoutRef.current !== undefined) {
        window.clearTimeout(reloadConfirmationTimeoutRef.current);
      }
    };
  }, []);

  const reloadConfig = async (): Promise<void> => {
    if (
      !props.desktopApi?.reloadCodexMcpConfig
      || reloading
      || reloadConfirmed
    ) return;
    if (reloadConfirmationTimeoutRef.current !== undefined) {
      window.clearTimeout(reloadConfirmationTimeoutRef.current);
      reloadConfirmationTimeoutRef.current = undefined;
    }
    setReloading(true);
    setReloadConfirmed(false);
    setReloadStatus(undefined);
    try {
      await props.desktopApi.reloadCodexMcpConfig({
        backend: props.thread.source,
        ...(federationTarget ? { federationTarget } : {}),
        threadId: props.thread.id,
      });
      setReloadStatus(
        "Config reload queued. The updated MCP list applies when the next turn starts.",
      );
      setReloadConfirmed(true);
      reloadConfirmationTimeoutRef.current = window.setTimeout(() => {
        reloadConfirmationTimeoutRef.current = undefined;
        setReloadConfirmed(false);
      }, RELOAD_CONFIRMATION_MS);
    } catch (nextError) {
      setReloadConfirmed(false);
      setReloadStatus(
        nextError instanceof Error ? nextError.message : String(nextError),
      );
    } finally {
      setReloading(false);
    }
  };

  const toolCount = servers.reduce(
    (total, server) => total + server.tools.length,
    0,
  );
  // Name the owner: these are the agent's own servers, not the PwrAgent
  // gateway connections chosen under PwrAgent MCPs.
  const isClaude = props.thread.source === "claude";
  const heading = isClaude ? "Claude MCPs" : "Codex MCPs";
  const title = loading
    ? heading
    : `${heading} · ${servers.length} server${servers.length === 1 ? "" : "s"}`
      + ` · ${toolCount} tool${toolCount === 1 ? "" : "s"}`;

  return (
    <aside
      className={`live-work-rail mcp-inventory-panel${
        collapsed ? " live-work-rail--collapsed" : ""
      }`}
      aria-label={title}
    >
      <header className="live-work-rail__header">
        <button
          type="button"
          className="live-work-rail__collapse"
          aria-expanded={!collapsed}
          aria-controls={bodyId}
          onClick={() => setCollapsed((current) => !current)}
        >
          <span className="live-work-rail__chevron" aria-hidden="true" />
          <span className="live-work-rail__title">{title}</span>
        </button>
        <div className="live-work-rail__header-actions">
          {/* Claude reads its config as each turn starts; only Codex queues
              a reload. */}
          {isClaude ? null : (
            <button
              type="button"
              className={
                `mcp-inventory-panel__reload${
                  reloadConfirmed
                    ? " mcp-inventory-panel__reload--success"
                    : ""
                }`
              }
              aria-describedby={
                reloadTooltip.visible ? reloadTooltip.tooltipId : undefined
              }
              disabled={
                reloading
                || reloadConfirmed
                || !props.desktopApi?.reloadCodexMcpConfig
              }
              onClick={() => void reloadConfig()}
              onMouseEnter={(event) =>
                reloadTooltip.show(event.currentTarget, RELOAD_TOOLTIP)
              }
              onMouseLeave={reloadTooltip.hide}
              onFocus={(event) =>
                reloadTooltip.show(event.currentTarget, RELOAD_TOOLTIP)
              }
              onBlur={reloadTooltip.hide}
            >
              {reloadConfirmed ? (
                <>
                  <CheckIcon size={12} aria-hidden="true" />
                  Reload queued
                </>
              ) : reloading ? "Reloading…" : "Reload Config"}
            </button>
          )}
          {reloadTooltip.tooltipNode}
          <button
            type="button"
            className="mcp-inventory-panel__dismiss"
            aria-label={`Close ${heading}`}
            title={`Close ${heading}`}
            onClick={props.onDismiss}
          >
            <CloseIcon size={13} aria-hidden="true" />
          </button>
        </div>
      </header>
      <div id={bodyId} className="live-work-rail__body" hidden={collapsed}>
        <p className="mcp-inventory-panel__lede">
          {isClaude
            ? "Servers Claude Code loads from its own settings, .mcp.json and plugins."
            : "Servers Codex loads from its own config."}
          {" Gateway connections are under PwrAgent MCPs."}
        </p>
        {loading ? (
          <p className="mcp-inventory-panel__state" role="status">
            Reading MCP inventory…
          </p>
        ) : error ? (
          <p className="mcp-inventory-panel__state mcp-inventory-panel__state--error">
            {error}
          </p>
        ) : servers.length === 0 ? (
          <p className="mcp-inventory-panel__state">No MCP servers available.</p>
        ) : (
          <ul className="mcp-inventory-panel__servers">
            {servers.map((server) => (
              <McpServerRow
                key={JSON.stringify([server.name, server.environmentId])}
                detail={props.request.detail}
                server={server}
                actions={!isClaude && federationTarget?.scope !== "remote" && server.authStatus === "notLoggedIn" ? (
                  <div className="live-work-rail__header-actions">
                    {server.environmentId !== undefined && <button type="button" className="mcp-inventory-panel__reload" disabled={Boolean(signingIn) || !props.desktopApi?.signInThreadMcpServer}
                      onClick={() => void signIn(server.name, server.environmentId ?? null)}>
                      {signingIn === server.name ? "Signing in…" : "Sign in & retry"}
                    </button>}
                    {props.onOpenImport ? (
                      <button type="button" className="mcp-inventory-panel__reload" onClick={props.onOpenImport}>Copy into PwrAgent…</button>
                    ) : null}
                  </div>
                ) : undefined}
              />
            ))}
          </ul>
        )}
        {reloadStatus ? (
          <p className="mcp-inventory-panel__reload-status" role="status">
            {reloadStatus}
          </p>
        ) : null}
      </div>
    </aside>
  );
}

function McpServerRow(props: {
  detail: CodexMcpInventoryDetail;
  server: CodexMcpServerSummary;
  actions?: React.ReactNode;
}) {
  return (
    <li className="mcp-inventory-panel__server">
      <div className="mcp-inventory-panel__server-header">
        <span className="mcp-inventory-panel__server-name">{props.server.name}</span>
        <span
          className="mcp-inventory-panel__auth"
          title={describeMcpAuthStatus(props.server.authStatus).description}
        >
          {describeMcpAuthStatus(props.server.authStatus).label}
        </span>
      </div>
      {props.actions}
      <McpInventoryLine
        label="Tools"
        previewLimit={TOOL_PREVIEW_LIMIT}
        values={props.server.tools}
      />
      {props.detail === "full" ? (
        <>
          <McpInventoryLine
            label="Resources"
            previewLimit={CATALOG_PREVIEW_LIMIT}
            values={(props.server.resources ?? []).map((resource) =>
              `${resource.title ?? resource.name} (${resource.uri})`
            )}
          />
          <McpInventoryLine
            label="Templates"
            previewLimit={CATALOG_PREVIEW_LIMIT}
            values={(props.server.resourceTemplates ?? []).map((template) =>
              `${template.title ?? template.name} (${template.uriTemplate})`
            )}
          />
        </>
      ) : null}
    </li>
  );
}
