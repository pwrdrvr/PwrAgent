import { useEffect, useId, useState } from "react";
import {
  canIsolateMcpProviderServers,
  backendLoadsMcpConnections,
  mcpSelectionApplyTiming,
  type DescribeThreadMcpConnectionsResponse,
  type McpConnectionStatus,
} from "@pwragent/shared/contracts/mcp-connections";
import { isSuggestedMcpConnection, orderManagedMcpConnections } from "@pwragent/shared/mcp-connection-order";
import { type AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import { type FederationRemoteTarget } from "@pwragent/shared/contracts/federation";
import { type NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { CloseIcon } from "../../icons";
import type { DesktopApi } from "../../lib/desktop-api";
import { SettingsSwitch } from "../settings/SettingsSwitch";
import { ThreadBoatSandboxes } from "./ThreadBoatSandboxes";

export function supportsThreadMcpAccess(
  federation: NavigationThreadSummary["federation"],
): boolean {
  return !federation
    || federation.capabilities?.includes("thread_mcp_connections") === true;
}

export type McpAccessSelection = {
  connectionIds: string[];
  providerServersEnabled: boolean;
};

type McpAccessPanelProps = {
  backend: AppServerBackendKind;
  desktopApi?: DesktopApi;
  federationTarget?: FederationRemoteTarget;
  /** Current selection; the caller owns it so launchpad and thread differ. */
  selection: McpAccessSelection;
  /** A failure the caller hit while loading the selection, shown inline. */
  readError?: string;
  /**
   * Present only for an existing thread. Enables the verification strip: a
   * launchpad has nothing to have handed over yet.
   */
  threadId?: string;
  /** Bumped by the caller after a write, so verification re-reads. */
  verifyToken?: number;
  onDismiss: () => void;
  onOpenSettings?: () => void;
  onSelectionChange: (selection: McpAccessSelection, reconnectConnectionId?: string) => Promise<void>;
};

/**
 * Copy for when a change reaches the agent.
 *
 * Reporting a bare "saved" would be wrong for the common case: Codex picks
 * the selection up while starting the next turn, but an ACP agent resolves
 * MCP servers only when its session is created or reloaded.
 */
function applyTimingCopy(backend: AppServerBackendKind, viaGateway: boolean): string {
  if (viaGateway) return "Tool search uses this selection immediately.";
  return mcpSelectionApplyTiming(backend) === "next_turn"
    ? "Applies to your next message."
    : "Applies the next time this thread's session loads.";
}

export function formatMcpConnectionState(
  connection: McpConnectionStatus,
): string {
  if (!connection.configured || connection.state === "disconnected") {
    return "Not connected";
  }
  if (connection.state === "reauthorization_required") return "Login required";
  if (connection.state === "temporarily_unavailable") return "Unavailable";
  if (connection.state === "connecting") return "Connecting";
  if (connection.state === "refreshing") return "Refreshing";
  return "Ready";
}

function delayedEventSessions(report: DescribeThreadMcpConnectionsResponse | undefined) {
  const details = new Map<string, { where: string; native: boolean }>();
  for (const { connectionId, sessions, eventDiscovery } of report?.connections ?? []) {
    if (!eventDiscovery) continue;
    const missing = (["native", "gateway"] as const).filter((route) =>
      sessions?.[route] === "ready" && !(report?.managedConnectionsViaGateway && route === "native")
      && eventDiscovery[route] === "late");
    if (!missing.length) continue;
    const where = report?.managedConnectionsViaGateway
      ? "this thread"
      : missing.map((route) => route === "native" ? "native MCP" : "tool search").join(" and ");
    details.set(connectionId, { where, native: missing.includes("native") });
  }
  return details;
}

export function McpAccessPanel(props: McpAccessPanelProps) {
  const [connections, setConnections] = useState<McpConnectionStatus[]>();
  const [error, setError] = useState<string>();
  const [busyId, setBusyId] = useState<string>();
  const [reconnect, setReconnect] = useState<{ id: string; error?: string; notice?: string }>();
  const verification = useThreadMcpVerification(props);
  const delayed = delayedEventSessions(verification.report);
  const bodyId = useId();
  const backendSupported = backendLoadsMcpConnections(props.backend);
  // Only Codex can suppress the servers the agent loads for itself, so the
  // control is offered only where it can be honored. The main-process writer
  // reads the same predicate, so it cannot store a value this hides.
  const canIsolate = canIsolateMcpProviderServers(props.backend);

  useEffect(() => {
    let cancelled = false;
    // A previous owner's rows cannot stand in for an inventory still loading.
    setConnections(undefined);
    setError(undefined);
    const list = props.desktopApi?.listMcpConnections;
    if (!list) {
      setConnections([]);
      return;
    }
    void (async () => {
      try {
        const response = await list(
          props.federationTarget ? { federationTarget: props.federationTarget } : undefined,
        );
        if (!cancelled) setConnections(response.connections);
      } catch (cause) {
        if (cancelled) return;
        setError(cause instanceof Error ? cause.message : String(cause));
        setConnections([]);
      }
    })();
    return () => { cancelled = true; };
  }, [props.desktopApi, props.federationTarget]);

  // The caller owns the selection and refreshes it only once its write
  // resolves, so every control has to be inert while one is in flight. A
  // second toggle would otherwise compose against the pre-write value and
  // silently revert the first one.
  const busy = busyId !== undefined || props.readError !== undefined;

  const apply = async (
    update: (current: McpAccessSelection) => McpAccessSelection,
    busyKey: string,
    reconnectConnectionId?: string,
  ): Promise<void> => {
    if (busy) return;
    setBusyId(busyKey);
    const retry = reconnectConnectionId && delayed.get(reconnectConnectionId);
    const notice = !retry ? "Session reset. Ask the agent to search for tools again to reconnect."
      : retry.native && mcpSelectionApplyTiming(props.backend) === "next_session_load"
        ? "Session reset. Tool search can reconnect now. Native MCP returns when the session next loads."
        : retry.native
          ? "Session reset. Send a message that uses this server, then reopen this panel to check MCP Events."
          : "Session reset. Ask the agent to search for MCP Events, then reopen this panel to check.";
    setReconnect(reconnectConnectionId === undefined ? undefined : { id: reconnectConnectionId, notice });
    setError(undefined);
    try {
      const next = update(props.selection);
      if (reconnectConnectionId === undefined) await props.onSelectionChange(next);
      else await props.onSelectionChange(next, reconnectConnectionId);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      if (reconnectConnectionId === undefined) setError(message);
      else setReconnect({ id: reconnectConnectionId, error: message });
    } finally {
      setBusyId(undefined);
    }
  };

  // The same order as Settings: PwrSnap and PwrGit, then GitHub, then the rest.
  const ordered = connections && orderManagedMcpConnections(connections);
  const available = ordered?.filter((connection) => connection.enabled);
  const byId = new Map(connections?.map((connection) => [connection.id, connection]));
  const selectedIds = new Set(props.selection.connectionIds);
  const parked = ordered?.filter((connection) => !connection.enabled);
  // A selected connection that has since been parked or removed keeps riding
  // along on every write. Nothing prunes it from the thread, and the bridge
  // for it is refused on every turn, so it needs a row of its own — without
  // one there is no way to clear it from inside the app.
  const stranded = connections === undefined
    ? []
    : props.selection.connectionIds.filter(
        (id) => !byId.get(id)?.enabled,
      );
  // A connection the operator set up and then turned off is worth a line: it
  // explains a missing row. One that was never set up is only a suggestion in
  // Settings, and its absence here needs no explaining.
  const parkedOnly = parked?.filter(
    (connection) => !selectedIds.has(connection.id) && !isSuggestedMcpConnection(connection),
  );
  // What the check below will report on, so its rows hold their place while
  // the agent is asked.
  const selected = props.selection.connectionIds.map((id) => ({
    connectionId: id,
    displayName: byId.get(id)?.displayName ?? id,
  }));

  return (
    <aside className="live-work-rail mcp-access-panel" aria-label="PwrAgent MCPs">
      <header className="live-work-rail__header">
        <span className="live-work-rail__title">PwrAgent MCPs</span>
        <div className="live-work-rail__header-actions">
          <button
            aria-label="Close PwrAgent MCPs"
            className="mcp-inventory-panel__dismiss"
            title="Close PwrAgent MCPs"
            type="button"
            onClick={props.onDismiss}
          >
            <CloseIcon size={14} aria-hidden="true" />
          </button>
        </div>
      </header>
      <div className="live-work-rail__body" id={bodyId}>
        {props.federationTarget ? (
          <p className="mcp-access-panel__detail">
            Connections on the remote machine running this thread. Manage sign-in and setup on that machine.
          </p>
        ) : null}
        {!backendSupported ? (
          <p className="mcp-access-panel__state">
            This backend cannot use MCP connections. Choose Codex, Claude, or an ACP agent.
          </p>
        ) : null}
        {error ?? props.readError ? (
          <p
            className="mcp-access-panel__state mcp-access-panel__state--error"
            role="alert"
          >
            {error ?? props.readError}
          </p>
        ) : null}
        {connections === undefined ? (
          <p className="mcp-access-panel__state" role="status">
            Reading connections…
          </p>
        ) : connections.length === 0 && stranded.length === 0 ? (
          <div className="mcp-access-panel__empty">
            <p>No managed connections yet.</p>
            {props.onOpenSettings ? (
              <button
                className="button button--secondary"
                type="button"
                onClick={props.onOpenSettings}
              >
                Add a connection
              </button>
            ) : null}
          </div>
        ) : (
          <ul className="mcp-access-panel__list">
            {available?.map((connection) => {
              const needsSignIn =
                !connection.configured
                || connection.state === "disconnected"
                || connection.state === "reauthorization_required";
              const healthy =
                !needsSignIn
                && connection.state !== "temporarily_unavailable";
              const checked = selectedIds.has(connection.id);
              const delay = checked && connection.kind === "stdio" && delayed.get(connection.id);
              // A signed-in connection can be selected while its server is
              // away, just as it can on the PwrSuite tile. An expired selected
              // connection keeps its switch so it can still be dropped.
              const showSwitch = !needsSignIn || checked || connection.autoReauthorize === true;
              const showAuthorize = needsSignIn;
              const authorize = showAuthorize ? (
                // Authorization only remedies missing or rejected credentials.
                <button
                  className="button button--secondary"
                  disabled={!props.onOpenSettings}
                  type="button"
                  onClick={props.onOpenSettings}
                >
                  {connection.kind === "stdio" || connection.kind === "github"
                    ? "Fix in Settings"
                    : "Authorize"}
                </button>
              ) : null;
              return (
                <li className="mcp-access-panel__row" key={connection.id}>
                  <div className="mcp-access-panel__row-body">
                    <span className="mcp-access-panel__name">
                      {connection.displayName}
                    </span>
                    {!healthy ? (
                      <span className="mcp-access-panel__detail">
                        {connection.detail
                          ?? formatMcpConnectionState(connection)}
                      </span>
                    ) : connection.kind === "github" ? (
                      // Who it acts as leads: that is the question at the
                      // moment a thread turns it on. A peer's copy has no
                      // account, so it says only where the server runs.
                      <span className="mcp-access-panel__detail">
                        {[
                          connection.githubAccount?.login ? `@${connection.githubAccount.login}` : undefined,
                          connection.github?.server === "local" ? "runs on this computer" : "GitHub-hosted",
                        ].filter(Boolean).join(" \u00b7 ")}
                      </span>
                    ) : connection.kind === "stdio" ? (
                      // Where it runs is the one thing a thread owner
                      // needs before turning a local command on.
                      <span className="mcp-access-panel__detail">
                        {props.federationTarget
                          ? "Local command · runs on that machine"
                          : "Local command · runs on this computer"}
                      </span>
                    ) : null}
                    {delay && busyId !== connection.id ? (
                      <span className="mcp-access-panel__detail">
                        MCP Events is missing from {delay.where}. The server answered too late. Reconnect to try again.
                      </span>
                    ) : null}
                    {reconnect?.id === connection.id && checked ? (
                      <span
                        className="mcp-access-panel__detail"
                        role={reconnect.error === undefined ? "status" : "alert"}
                      >
                        {reconnect.error !== undefined
                          ? `Reconnect failed. ${reconnect.error}`
                          : busyId === connection.id
                            ? "Resetting thread session…"
                            : reconnect.notice}
                      </span>
                    ) : null}
                  </div>
                  {showSwitch ? (
                    <div className="mcp-access-panel__row-actions">
                      {authorize}
                      {props.threadId && checked && connection.kind === "stdio" ? (
                        <button
                          className="button button--ghost"
                          type="button"
                          disabled={!backendSupported || busy}
                          title={delay
                            ? "Ends this thread’s sessions and approvals for this server. The command starts again on next use."
                            : "Open its desktop app independently first, if needed. Reconnect ends this thread's sessions and approvals. Search tools again and reread skills; do not replay an operation."}
                          onClick={() => { void apply((current) => current, connection.id, connection.id); }}
                        >
                          Reconnect
                        </button>
                      ) : null}
                      <SettingsSwitch
                        checked={checked}
                        disabled={!backendSupported || busy}
                        label={`Use ${connection.displayName} in this thread`}
                        onChange={(enabled) => {
                          void apply(
                            (current) => ({
                              ...current,
                              connectionIds: enabled
                                ? [
                                    ...new Set([
                                      ...current.connectionIds,
                                      connection.id,
                                    ]),
                                  ]
                                : current.connectionIds.filter(
                                    (id) => id !== connection.id,
                                  ),
                            }),
                            connection.id,
                          );
                        }}
                      />
                    </div>
                  ) : authorize}
                </li>
              );
            })}
            {stranded.map((id) => {
              const known = byId.get(id);
              const name = known?.displayName ?? id;
              return (
                <li className="mcp-access-panel__row" key={id}>
                  <div className="mcp-access-panel__row-body">
                    <span className="mcp-access-panel__name">{name}</span>
                    <span className="mcp-access-panel__detail">
                      {known
                        ? "Turned off for every thread. Turn it back on in Settings, or drop it here."
                        : "No longer a managed connection. Drop it from this thread."}
                    </span>
                  </div>
                  <SettingsSwitch
                    checked
                    disabled={!backendSupported || busy}
                    label={`Use ${name} in this thread`}
                    onChange={() => {
                      void apply(
                        (current) => ({
                          ...current,
                          connectionIds: current.connectionIds.filter(
                            (entry) => entry !== id,
                          ),
                        }),
                        id,
                      );
                    }}
                  />
                </li>
              );
            })}
          </ul>
        )}
        {canIsolate ? (
          <div className="mcp-access-panel__policy">
            <div className="mcp-access-panel__row-body">
              <span className="mcp-access-panel__name">
                Agent&rsquo;s own MCP servers
              </span>
              <span className="mcp-access-panel__detail">
                Servers configured in Codex itself, outside PwrAgent.
              </span>
            </div>
            <SettingsSwitch
              checked={props.selection.providerServersEnabled}
              disabled={busy || !backendSupported}
              label="Use the agent's own MCP servers in this thread"
              onChange={(enabled) => {
                void apply(
                  (current) => ({
                    ...current,
                    providerServersEnabled: enabled,
                  }),
                  "provider",
                );
              }}
            />
          </div>
        ) : null}
        {parkedOnly?.length ? (
          <p className="mcp-access-panel__state">
            {parkedOnly.length === 1
              ? `${parkedOnly[0].displayName} is turned off for every thread.`
              : `${parkedOnly.length} connections are turned off for every thread.`}
          </p>
        ) : null}
        {props.threadId ? (
          <ThreadMcpVerification
            {...verification}
            // Names are not known until the connections are read.
            selected={connections === undefined ? [] : selected}
          />
        ) : null}
        {props.threadId && !props.federationTarget ? (
          <ThreadBoatSandboxes
            backend={props.backend}
            desktopApi={props.desktopApi}
            threadId={props.threadId}
            token={props.verifyToken ?? 0}
          />
        ) : null}
        <footer className="mcp-access-panel__footer">
          <span className="mcp-access-panel__detail">
            {applyTimingCopy(props.backend, verification.report?.managedConnectionsViaGateway === true)}
          </span>
          {props.onOpenSettings ? (
            <button
              className="button button--ghost"
              type="button"
              onClick={props.onOpenSettings}
            >
              Manage connections
            </button>
          ) : null}
        </footer>
      </div>
    </aside>
  );
}

/**
 * How many managed connections this thread has selected.
 *
 * The selection had no resting-state presence at all: a thread either
 * reached PwrAgent's connections or it did not, and the only way to find out
 * was to open a dropdown. Which tools an agent can reach is worth knowing
 * before a message is sent, so the composer carries the count.
 *
 * Read per focused thread rather than widened into the navigation summary,
 * which would put it on every row of every lens.
 */
export function useThreadMcpConnectionCount(params: {
  backend: AppServerBackendKind;
  desktopApi?: DesktopApi;
  federationTarget?: FederationRemoteTarget;
  threadId?: string;
  /** Bumped by the caller after a write, so the chip re-reads. */
  token?: number;
}): number | undefined {
  const { backend, desktopApi, federationTarget, threadId, token } = params;
  const ownerInstanceId = federationTarget?.instanceId;
  const selectionKey = JSON.stringify([backend, ownerInstanceId, threadId]);
  const [selection, setSelection] = useState<{ key: string; count: number }>();
  // A selection can also change from outside this window -- a peer, a
  // messaging surface, a second window -- and `thread/mcpConnections/updated`
  // is emitted for exactly that. Without a subscriber the badge only
  // re-reads when the caller bumps `token`, which it does when the panel
  // closes; a change made anywhere else would sit stale until then.
  const [busToken, setBusToken] = useState(0);

  useEffect(() => {
    const subscribe = desktopApi?.onAgentEvent;
    if (!subscribe || !threadId) return;
    return subscribe((event) => {
      if (event.notification.method !== "thread/mcpConnections/updated") return;
      if (event.backend !== backend || event.notification.params.threadId !== threadId) return;
      const eventOwner = event.federationTarget?.scope === "remote"
        ? event.federationTarget.instanceId
        : undefined;
      if (eventOwner !== ownerInstanceId) return;
      setBusToken((current) => current + 1);
    });
  }, [backend, desktopApi, ownerInstanceId, threadId]);

  useEffect(() => {
    let cancelled = false;
    const read = desktopApi?.readThreadMcpConnections;
    if (!read || !threadId) return;
    void (async () => {
      try {
        const response = await read({
          backend,
          threadId,
          ...(ownerInstanceId
            ? { federationTarget: { scope: "remote", instanceId: ownerInstanceId } as const }
            : {}),
        });
        if (!cancelled) setSelection({ key: selectionKey, count: response.connectionIds.length });
      } catch {
        // This is the saved selection, not live connection health. Keep its
        // last confirmed count while the same owner's next read is pending
        // or unavailable; clearing it makes routine refreshes blink.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [backend, busToken, desktopApi, ownerInstanceId, selectionKey, threadId, token]);

  // Never show a previous thread/backend/owner's count, even for the render
  // before its effect runs. Replacing a remote summary's target object alone
  // must neither hide this selection nor trigger another remote read.
  return desktopApi?.readThreadMcpConnections && threadId && selection?.key === selectionKey
    ? selection.count
    : undefined;
}

/**
 * What this thread actually got.
 *
 * Settings can say a connection is authorized; until now nothing said a
 * given thread loaded its tools, and the one surface that could — the
 * agent's own MCP inventory — names a managed connection by the hashed alias
 * PwrAgent injected it under. This shows the operator's own name against
 * that alias's tool count.
 *
 * An ACP agent cannot be interrogated at all, so there the honest answer is
 * what PwrAgent handed over and when. That is strictly more than silence.
 */
function useThreadMcpVerification(props: Pick<McpAccessPanelProps, "backend" | "desktopApi" | "federationTarget" | "threadId" | "verifyToken">) {
  const [answer, setAnswer] = useState<{ key: string; report: DescribeThreadMcpConnectionsResponse }>();
  const [failed, setFailed] = useState(false);
  const { backend, desktopApi, federationTarget, threadId, verifyToken } = props;
  const describe = desktopApi?.describeThreadMcpConnections;
  // The selection can stay identical across a reset. Never show session
  // evidence from before the write while its replacement is pending.
  const key = JSON.stringify([backend, federationTarget?.instanceId, threadId, verifyToken]);
  const report = answer?.key === key ? answer.report : undefined;

  useEffect(() => {
    let cancelled = false;
    setFailed(false);
    if (!describe || !threadId) return;
    void (async () => {
      try {
        const response = await describe({
          backend,
          threadId,
          ...(federationTarget ? { federationTarget } : {}),
        });
        if (!cancelled) {
          setAnswer({ key, report: response });
          setFailed(false);
        }
      } catch {
        if (!cancelled) setFailed(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [backend, describe, federationTarget, key, threadId, verifyToken]);

  // A failed read says nothing about now: an earlier answer is not shown as
  // though it were current.
  return { report: failed ? undefined : report, pending: !failed && Boolean(describe) && !report };
}

function ThreadMcpVerification({ report, pending, selected }: ReturnType<typeof useThreadMcpVerification> & {
  selected: ReadonlyArray<{ connectionId: string; displayName: string }>;
}) {
  if (!report) {
    // The check takes a moment. The section holds its place with the
    // rows it is about to fill, so the panel does not grow under the pointer.
    if (!pending || selected.length === 0) return null;
    return (
      <section className="mcp-access-panel__verify" aria-busy="true">
        <h3 className="mcp-access-panel__verify-head">In this thread</h3>
        <ul className="mcp-access-panel__verify-list">
          {selected.map((entry) => (
            <li key={entry.connectionId}>
              <span className="mcp-access-panel__verify-name">{entry.displayName}</span>
              <span className="mcp-access-panel__verify-meta">Checking…</span>
            </li>
          ))}
        </ul>
        <p className="mcp-access-panel__detail" role="status">Checking what this thread loaded…</p>
      </section>
    );
  }
  const denials = report.authorizationFailures?.map(({ connectionId, displayName, route }) => (
    <p className="mcp-access-panel__state mcp-access-panel__state--error" role="alert" key={`${connectionId}:${route}`}>
      {displayName} access denied in this thread. Check that {displayName} is selected before using {route === "native" ? "native MCP" : "tool search"} again.
    </p>
  ));
  if (report.connections.length === 0) return denials ?? null;
  const viaGateway = report.managedConnectionsViaGateway === true;

  const handedOver = report.handedOverAt
    ? new Date(report.handedOverAt).toLocaleTimeString([], {
        hour: "numeric",
        minute: "2-digit",
      })
    : undefined;

  return (
    <section className="mcp-access-panel__verify">
      <h3 className="mcp-access-panel__verify-head">
        {viaGateway || report.agentInventoryAvailable
          ? "In this thread"
          : "Handed to this session"}
      </h3>
      {denials}
      <ul className="mcp-access-panel__verify-list">
        {report.connections.map((entry) => (
          <li key={entry.connectionId}>
            <span className="mcp-access-panel__verify-name">
              {entry.displayName}
            </span>
            <span className="mcp-access-panel__verify-meta">
              {entry.sessions?.native === "ended" || entry.sessions?.gateway === "ended"
                ? `Session ended (${[entry.sessions.native === "ended" ? "native MCP" : "", entry.sessions.gateway === "ended" ? "tool search" : ""].filter(Boolean).join(", ")})`
                : viaGateway
                  ? gatewayVerificationStatus(entry)
                : entry.toolCount !== undefined
                ? `${entry.toolCount} ${
                    entry.toolCount === 1 ? "tool" : "tools"
                  }`
                : !entry.serverNameInAgent
                  ? "not passed yet"
                  // The inventory was readable and this alias was not in it.
                  // Reporting "passed to the agent" here would be the one
                  // claim this panel exists to check, made against the
                  // evidence rather than from it.
                  : report.agentInventoryAvailable
                    ? "not in the agent's list"
                    : "passed to the agent"}
            </span>
          </li>
        ))}
      </ul>
      <p className="mcp-access-panel__detail">
        {report.connections.some((entry) => entry.sessions?.native === "ended" || entry.sessions?.gateway === "ended")
          ? "For a local command, open its desktop app independently if needed, then Reconnect above. Search tools again and reread skills. A Settings test uses a separate session. Never replay a write or reuse its approval. "
          : ""}
        {viaGateway
          ? "PwrAgent makes these connections available through tool search."
          : report.agentInventoryAvailable
          ? handedOver
            ? `Read from the agent. Last passed over at ${handedOver}.`
            : "Read from the agent."
          : handedOver
            ? `PwrAgent passed these over at ${handedOver}. This agent cannot be asked what it loaded.`
            : "Not passed over yet — this applies when the thread's session next loads."}
      </p>
    </section>
  );
}

function gatewayVerificationStatus(entry: DescribeThreadMcpConnectionsResponse["connections"][number]): string {
  if (entry.sessions?.gateway === "ready") return "Tool search connected";
  if (entry.sessions?.gateway === "connecting") return "Connecting";
  return entry.configured && entry.enabled && entry.state === "ready" ? "Available through tool search" : "Unavailable";
}

type ThreadMcpAccessPanelProps = {
  backend: AppServerBackendKind;
  desktopApi?: DesktopApi;
  federationTarget?: FederationRemoteTarget;
  threadId: string;
  onDismiss: () => void;
  onOpenSettings?: () => void;
};

/**
 * The existing-thread wrapper. It reads the thread's saved selection on
 * demand rather than riding along on the navigation summary: the selection
 * is needed only while this panel is open, and widening the summary would
 * put it on every row of every lens.
 */
export function ThreadMcpAccessPanel(props: ThreadMcpAccessPanelProps) {
  const key = JSON.stringify([props.backend, props.federationTarget?.instanceId, props.threadId]);
  return <OwnedThreadMcpAccessPanel key={key} {...props} />;
}

function OwnedThreadMcpAccessPanel(props: ThreadMcpAccessPanelProps) {
  const [selection, setSelection] = useState<McpAccessSelection>();
  const [error, setError] = useState<string>();
  const [verifyToken, setVerifyToken] = useState(0);
  const { backend, desktopApi, federationTarget, threadId } = props;

  useEffect(() => {
    let cancelled = false;
    setSelection(undefined);
    setError(undefined);
    const read = desktopApi?.readThreadMcpConnections;
    if (!read) {
      setSelection({ connectionIds: [], providerServersEnabled: true });
      return;
    }
    void (async () => {
      try {
        const response = await read({
          backend,
          threadId,
          ...(federationTarget ? { federationTarget } : {}),
        });
        if (cancelled) return;
        setSelection({
          connectionIds: response.connectionIds,
          providerServersEnabled: response.providerServersEnabled,
        });
      } catch (cause) {
        if (cancelled) return;
        setError(cause instanceof Error ? cause.message : String(cause));
        setSelection({ connectionIds: [], providerServersEnabled: true });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [backend, desktopApi, federationTarget, threadId]);

  if (!selection) {
    return (
      <aside className="live-work-rail mcp-access-panel" aria-label="PwrAgent MCPs">
        <header className="live-work-rail__header">
          <span className="live-work-rail__title">PwrAgent MCPs</span>
        </header>
        <div className="live-work-rail__body">
          <p className="mcp-access-panel__state" role="status">
            Reading this thread&rsquo;s connections…
          </p>
        </div>
      </aside>
    );
  }

  return (
    <McpAccessPanel
      backend={backend}
      desktopApi={desktopApi}
      federationTarget={federationTarget}
      readError={error}
      selection={selection}
      threadId={threadId}
      verifyToken={verifyToken}
      onDismiss={props.onDismiss}
      onOpenSettings={props.onOpenSettings}
      onSelectionChange={async (next, reconnectConnectionId) => {
        const write = desktopApi?.setThreadMcpConnections;
        if (!write) throw new Error("This window cannot change MCP access.");
        const response = await write({
          ...(federationTarget ? { federationTarget } : {}),
          backend,
          threadId,
          connectionIds: next.connectionIds,
          providerServersEnabled: next.providerServersEnabled,
          ...(reconnectConnectionId ? { reconnectConnectionId } : {}),
        });
        // Trust the main process's answer over the optimistic value: a
        // rejected isolation request leaves the saved selection unchanged.
        setSelection({
          connectionIds: response.connectionIds,
          providerServersEnabled: response.providerServersEnabled,
        });
        setVerifyToken((current) => current + 1);
      }}
    />
  );
}
