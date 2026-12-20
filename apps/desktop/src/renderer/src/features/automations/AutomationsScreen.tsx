import { useViewportTooltip } from "../../lib/useViewportTooltip";
import { readRendererFederationTarget } from "../../lib/federation-window";
import type { NavigationDirectoryView as NavigationDirectorySummary } from "../../lib/navigation-loaded-rows";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { createPortal } from "react-dom";
import type {
  AutomationDetail,
  AutomationInboundMessageTriggerDefinition,
  AutomationReplayCandidate,
  AutomationReplaySource,
  AutomationReplayUnsupportedReason,
  ListAutomationReplayCandidatesResponse,
} from "@pwragent/shared/contracts/automations";
import type { WorkflowDesktopRequest } from "@pwragent/shared/workflow-setup";
import type { MessagingChannelKind } from "@pwragent/shared/contracts/messaging";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import { useProviderLabelFormatter } from "../../lib/thread-provider-label";
import type { DesktopApi } from "../../lib/desktop-api";
import { formatExecutionModeLabel } from "../../lib/execution-mode";
import { ChevronRightIcon, MoreVerticalIcon } from "../../icons";
import { useMenuNavigation } from "../../lib/useMenuNavigation";
import { portalViewportTop } from "../../lib/useViewportTooltip";
import { useCloseOnOutsidePointer } from "../thread-todos/TodoFactMenu";
import { placeAutomationRowMenu } from "./automation-row-menu-placement";
import { MessagingStatusBar } from "../messaging-status/MessagingStatusBar";
import {
  formatAutomationCost,
  formatAutomationRelative,
  formatAutomationStatus,
  formatBacklogPolicy,
  formatWorkspacePathLabel,
} from "./automation-format";
import {
  AutomationEditor,
  type AutomationEditorSubmit,
  INBOUND_PROVIDER_LABELS,
  formatInboundSourceLabel,
} from "./AutomationEditor";
import { AutomationRunHistoryItem } from "./ThreadAutomationsPanel";
import { useAutomationRuns, useAutomations } from "./useAutomations";
import { useExpandedIds } from "./useExpandedIds";
import { openScriptWorkbench } from "../scripts/open-script-workbench";
import { WorkflowBrowser } from "../workflows/WorkflowBrowser";

type AutomationsScreenProps = {
  agents?: React.ReactNode;
  destination?: import("../../../../shared/automations-window").AutomationsDestination;
  workflowTarget?: import("../workflows/workflow-navigation").WorkflowDestination;
  onOpenWorkflowTurn?: (turn: NonNullable<import("@pwragent/shared/workflow-setup").WorkflowTaskDetail["turn"]>) => void;
  onOpenPrompts?: (section: "saved-prompts-stock" | "model-selectors") => void;
  onOpenWorkflowAgent?: (actor: NonNullable<WorkflowDesktopRequest["actor"]>) => void;
  desktopApi?: DesktopApi;
  onOpenFactory?: (prKey: string) => void;
  onOpenMessagingActivity?: (platform?: MessagingChannelKind) => void;
  onOpenMessagingSettings?: () => void;
  onRefreshNavigation?: () => Promise<void>;
  onSelectThread?: (thread: NavigationThreadSummary) => void;
  threads: NavigationThreadSummary[];
  directories?: NavigationDirectorySummary[];
};

type EditorMode =
  | { automation: AutomationDetail; kind: "edit" }
  | { kind: "create" };

export function AutomationsScreen(props: AutomationsScreenProps) {
  const { show, hide, tooltipNode } = useViewportTooltip({ className: "viewport-tooltip", placement: "beside" });
  const showRailLabel = ({ currentTarget }: React.SyntheticEvent<HTMLButtonElement>) => {
    const label = currentTarget.lastElementChild;
    if (window.innerWidth >= 640 && window.innerWidth < 860 && label && label.scrollWidth > label.clientWidth) {
      show(currentTarget, label.textContent);
    } else {
      hide();
    }
  };
  const railTooltip = { onMouseEnter: showRailLabel, onMouseLeave: hide, onFocus: showRailLabel, onBlur: hide };
  const automations = useAutomations(props.desktopApi);
  const [workflowTarget, setWorkflowTarget] = useState(props.workflowTarget);
  const [workflowVisit, setWorkflowVisit] = useState(0);
  const [workflowLocked, setWorkflowLocked] = useState(false);
  const appliedDestination = useRef<AutomationsScreenProps["destination"]>(undefined);
  const [workflows, setWorkflows] = useState(!!props.workflowTarget);
  const [visitedWorkflows, setVisitedWorkflows] = useState(!!props.workflowTarget);
  const [agents, setAgents] = useState(false);
  const [visitedAgents, setVisitedAgents] = useState(false);
  const showAgents = () => {
    setVisitedAgents(true);
    setAgents(true);
  };
  useEffect(() => {
    const target = props.destination;
    // Each IPC delivery is a distinct visit, even for the same PR. Keep
    // the old browser and heading together until its draft guard releases.
    if (!target || appliedDestination.current === target) return;
    if (target.section === "workflows" && workflowLocked) {
      setAgents(false);
      setWorkflows(true);
      return;
    }
    appliedDestination.current = target;
    if (target.section === "scripts") {
      openScriptWorkbench();
    } else if (target.section === "agents") {
      showAgents();
    } else {
      setAgents(false);
      setWorkflows(target.section === "workflows");
      if (target.section === "workflows") {
        setVisitedWorkflows(true);
        setWorkflowTarget(target);
        setWorkflowVisit(visit => visit + 1);
      }
    }
  }, [props.destination, workflowLocked]);
  // The screen is a two-level stack: the list, and one editor pushed over it.
  // The editor used to open as a panel above the table on the same page, with
  // the breadcrumb and heading unchanged, so the only exit on screen was
  // "Exit Automations" — which leaves the whole screen.
  const [editorMode, setEditorMode] = useState<EditorMode>();
  const [saving, setSaving] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);
  // The list's scroll position while the editor is open, so going back lands
  // on the row the operator left from.
  const listScrollTopRef = useRef(0);
  const editorOpen = editorMode !== undefined;
  const openEditor = (mode: EditorMode): void => {
    if (!editorMode) {
      listScrollTopRef.current = contentRef.current?.scrollTop ?? 0;
    }
    setAgents(false);
    setWorkflows(false);
    setEditorMode(mode);
  };
  const closeEditor = (): void => setEditorMode(undefined);
  const editorKey = editorMode
    ? editorMode.kind === "edit"
      ? `edit:${editorMode.automation.id}`
      : "create"
    : undefined;
  // Each level opens at its own scroll position. Edit on a row lower in the
  // table opened the editor at the top of the scroll, out of view, so the
  // click looked like it did nothing.
  useLayoutEffect(() => {
    const content = contentRef.current;
    if (!content) return;
    content.scrollTop = editorKey ? 0 : listScrollTopRef.current;
  }, [editorKey]);
  const editorTitle =
    editorMode?.kind === "edit" ? editorMode.automation.name : "New Automation";
  const automationExpansion = useExpandedIds();
  const threadsByKey = useMemo(
    () =>
      new Map(
        props.threads.map((thread) => [
          buildThreadIdentityKey(thread.source, thread.id),
          thread,
        ]),
      ),
    [props.threads],
  );

  const submitEditor = async (submission: AutomationEditorSubmit): Promise<void> => {
    setSaving(true);
    try {
      if (submission.kind === "create") {
        await automations.createAutomation(submission.request);
      } else {
        await automations.updateAutomation(submission.request);
      }
      closeEditor();
      await props.onRefreshNavigation?.();
    } finally {
      setSaving(false);
    }
  };

  const promoteThreadToAgent = async (thread: NavigationThreadSummary) => {
    if (!props.desktopApi?.setThreadAgent) {
      throw new Error("Desktop bridge is missing setThreadAgent().");
    }
    const response = await props.desktopApi.setThreadAgent({
      federationTarget: thread.federation?.ref.target ?? readRendererFederationTarget(),
      agent: { name: thread.title },
      backend: thread.source,
      threadId: thread.id,
    });
    await props.onRefreshNavigation?.();
    return {
      agent: response.agent,
      backend: response.backend,
      threadId: response.threadId,
    };
  };

  return (
    <section className="automations-screen" aria-label="Automations">
      <nav className="settings-nav" aria-label="Automation navigation">
        <button className="settings-nav__new" {...railTooltip}
          type="button" onClick={() => openEditor({ kind: "create" })}>
          <span aria-hidden="true" className="settings-nav__new-plus">+</span>
          <span>New Automation</span>
        </button>
        {props.agents && <>
          <p className="settings-nav__group-label">Agents</p>
          <button aria-current={agents ? "page" : undefined} {...railTooltip}
            className={"settings-nav__button" + (agents ? " is-active" : "")}
            type="button" onClick={showAgents}><span>Agents</span></button>
        </>}
        <p className="settings-nav__group-label">Schedules</p>
        <button
          {...railTooltip} aria-current={!agents && !workflows ? "page" : undefined}
          className={"settings-nav__button" + (!agents && !workflows ? " is-active" : "")}
          type="button"
          onClick={() => { setAgents(false); setWorkflows(false); closeEditor(); }}
        >
          <span>All Automations</span>
        </button>
        {props.desktopApi?.workflow && !readRendererFederationTarget() && <button
          {...railTooltip} aria-current={!agents && workflows ? "page" : undefined}
          className={"settings-nav__button" + (!agents && workflows ? " is-active" : "")}
          type="button"
          onClick={() => { setAgents(false); setVisitedWorkflows(true); setWorkflows(true); }}
        ><span>Workflows</span></button>}
        {props.desktopApi?.scriptWorkbench && !readRendererFederationTarget() && <button
          type="button" className="settings-nav__button" {...railTooltip} onClick={() => openScriptWorkbench()}
        ><span>Scripts</span></button>}
      </nav>
      {tooltipNode}
      {visitedAgents && <div className="automation-agents" hidden={!agents}>{props.agents}</div>}
      <div className="automations-main" hidden={agents}>
        <header className="settings-titlebar">
          <div className="settings-titlebar__breadcrumb">
            <span className="settings-titlebar__eyebrow">Automations</span>
            <span aria-hidden="true" className="settings-titlebar__separator">
              ›
            </span>
            {/* The same crumb markup Settings uses for its sub-screens
                (Settings › AI Providers › Codex). */}
            {!workflows && editorOpen ? (
              <>
                <button
                  className="settings-titlebar__crumb"
                  type="button"
                  onClick={closeEditor}
                >
                  All Automations
                </button>
                <span
                  aria-hidden="true"
                  className="settings-titlebar__separator"
                >
                  ›
                </span>
                <span
                  className="settings-titlebar__current"
                  title={editorTitle}
                >
                  {editorTitle}
                </span>
              </>
            ) : (
              <span className="settings-titlebar__current">{workflows ? "Workflows" : "All Automations"}</span>
            )}
          </div>
          <div className="settings-titlebar__spacer" />
          {workflows && workflowTarget?.prKey?.startsWith("github.com/") && props.onOpenFactory && (
            <button type="button" className="context-list__action" onClick={() => {
              if (workflowTarget.prKey) props.onOpenFactory?.(workflowTarget.prKey);
            }}>Open in Factory</button>
          )}
          <MessagingStatusBar
            desktopApi={props.desktopApi}
            onOpenActivity={props.onOpenMessagingActivity}
            onOpenSettings={props.onOpenMessagingSettings}
          />
        </header>

        {visitedWorkflows && props.desktopApi?.workflow && <div className="automations-main" hidden={!workflows}>
          <WorkflowBrowser key={workflowVisit} onLockedChange={setWorkflowLocked}
            heldDestination={workflowLocked && props.destination?.section === "workflows" && props.destination !== workflowTarget
              ? props.destination : undefined}
            desktopApi={props.desktopApi} request={props.desktopApi.workflow} threads={props.threads}
            setupTarget={workflowTarget?.setup} headSha={workflowTarget?.headSha} onOpenTurn={props.onOpenWorkflowTurn}
            directories={props.directories} prKey={workflowTarget?.prKey} project={workflowTarget?.project} onOpenPrompts={props.onOpenPrompts}
            onOpenFactory={props.onOpenFactory} onOpenAgent={props.onOpenWorkflowAgent} />
        </div>}
        <div className="automations-content" hidden={workflows} ref={contentRef}>
          <div className="automations-toolbar">
            <div>
              {editorMode ? (
                <>
                  <p className="eyebrow">
                    {editorMode.kind === "edit" ? "Edit automation" : "New automation"}
                  </p>
                  {/* The saved name, not the Name field: a heading that
                      retyped itself on every keystroke would read as a
                      second input. */}
                  <h2>{editorTitle}</h2>
                </>
              ) : (
                <>
                  <p className="eyebrow">Serial Agent queues</p>
                  <h2>Automations</h2>
                </>
              )}
            </div>
          </div>

          {editorMode ? (
            <div className="automations-editor-panel">
              <AutomationEditor
                // A fresh form per automation: New Automation over an open
                // edit must not keep the edited automation's fields.
                key={editorKey}
                desktopApi={props.desktopApi}
                directories={props.directories}
                mode={
                  editorMode.kind === "create"
                    ? { kind: "create" }
                    : { automation: editorMode.automation, kind: "edit" }
                }
                saving={saving}
                threads={props.threads}
                onCancel={closeEditor}
                onPromoteThread={promoteThreadToAgent}
                onSubmit={submitEditor}
              />
            </div>
          ) : null}

          {automations.error ? (
            <p className="automations-error" role="alert">
              {automations.error}
            </p>
          ) : null}

          {editorOpen ? null : automations.loading ? (
            <p className="settings-empty">Loading automations...</p>
          ) : automations.automations.length === 0 ? (
            <p className="settings-empty">No automations configured.</p>
          ) : (
            <div className="automations-table" role="table" aria-label="Automations">
              <div className="automations-table__header" role="row">
                <span role="columnheader">Automation</span>
                <span role="columnheader">Runs as</span>
                <span role="columnheader">Trigger</span>
                <span role="columnheader">Status</span>
                <span role="columnheader">Actions</span>
              </div>
              {automations.automations.map((automation, index) => {
                const thread = threadsByKey.get(
                  buildThreadIdentityKey(automation.backend, automation.threadId),
                );
                return (
                  <AutomationTableRow
                    key={automation.id}
                    automation={automation}
                    desktopApi={props.desktopApi}
                    expanded={automationExpansion.isExpanded(automation.id)}
                    hasRowsBelow={index < automations.automations.length - 1}
                    thread={thread}
                    onDelete={async () => {
                      await automations.deleteAutomation({
                        automationId: automation.id,
                      });
                      await props.onRefreshNavigation?.();
                    }}
                    onEdit={() => openEditor({ automation, kind: "edit" })}
                    onExpand={() => automationExpansion.toggle(automation.id)}
                    onPauseResume={async () => {
                      if (automation.status === "paused") {
                        await automations.resumeAutomation({
                          automationId: automation.id,
                        });
                      } else {
                        await automations.pauseAutomation({
                          automationId: automation.id,
                        });
                      }
                      await props.onRefreshNavigation?.();
                    }}
                    onRunNow={async () => {
                      await automations.runAutomationNow({
                        automationId: automation.id,
                      });
                      automationExpansion.expand(automation.id);
                      await props.onRefreshNavigation?.();
                    }}
                    onReplayed={async () => {
                      await automations.refresh();
                      automationExpansion.expand(automation.id);
                      await props.onRefreshNavigation?.();
                    }}
                    onSelectThread={
                      thread && props.onSelectThread
                        ? () => props.onSelectThread?.(thread)
                        : props.desktopApi?.openThreadInMainWindow && automation.threadId
                          ? () => void props.desktopApi?.openThreadInMainWindow?.({ backend: automation.backend, threadId: automation.threadId })
                          : undefined
                    }
                  />
                );
              })}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

function AutomationTableRow(props: {
  automation: AutomationDetail;
  desktopApi?: DesktopApi;
  expanded: boolean;
  /** Whether another automation follows this one in the list. */
  hasRowsBelow: boolean;
  onDelete: () => Promise<void>;
  onEdit: () => void;
  onExpand: () => void;
  onPauseResume: () => Promise<void>;
  onReplayed?: () => Promise<void>;
  onRunNow: () => Promise<void>;
  onSelectThread?: () => void;
  thread?: NavigationThreadSummary;
}) {
  const [busy, setBusy] = useState<string>();
  // The run lines stick below this row, and its height depends on how much of
  // the execution profile the automation overrides — so it is measured rather
  // than assumed. Only while expanded: a collapsed row has nothing under it.
  const rowRef = useRef<HTMLElement>(null);
  const [rowHeight, setRowHeight] = useState(0);
  useEffect(() => {
    const element = rowRef.current;
    if (!props.expanded || !element || typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver(() => {
      setRowHeight(element.offsetHeight);
    });
    observer.observe(element);
    setRowHeight(element.offsetHeight);
    return () => observer.disconnect();
  }, [props.expanded]);
  const [replayOpen, setReplayOpen] = useState(false);
  const [replayCandidates, setReplayCandidates] =
    useState<ListAutomationReplayCandidatesResponse>();
  const [replayError, setReplayError] = useState<string>();
  const inboundTriggers = props.automation.triggers.filter(
    (trigger): trigger is AutomationInboundMessageTriggerDefinition =>
      trigger.kind === "inbound_message",
  );
  const inboundSourceCount = inboundTriggers.length;
  const inboundTriggered = inboundSourceCount > 0;
  // Main and renderer ship together, so `sources` is always present in
  // practice. The fallback only keeps a refusal readable: with no sources,
  // the single-source branch below names the automation's own provider.
  const replaySources = replayCandidates?.sources ?? [];
  const firstInboundChannel = inboundTriggers[0]?.conversation.channel;

  const toggleReplay = async (): Promise<void> => {
    if (replayOpen) {
      setReplayOpen(false);
      return;
    }
    setReplayOpen(true);
    setReplayError(undefined);
    setReplayCandidates(undefined);
    try {
      const response = await props.desktopApi?.listAutomationReplayCandidates?.({
        automationId: props.automation.id,
      });
      setReplayCandidates(response ?? { sources: [], supported: false });
    } catch (caught) {
      setReplayError(caught instanceof Error ? caught.message : String(caught));
    }
  };

  const replayMessage = async (
    candidate: AutomationReplayCandidate,
    triggerId: string | undefined,
  ): Promise<void> => {
    await props.desktopApi?.replayAutomationInbound?.({
      automationId: props.automation.id,
      message: candidate.message,
      ...(triggerId ? { triggerId } : {}),
    });
    setReplayOpen(false);
    await props.onReplayed?.();
  };
  const runAction = async (
    action: string,
    callback: () => Promise<void>,
  ): Promise<void> => {
    setBusy(action);
    try {
      await callback();
    } finally {
      setBusy(undefined);
    }
  };

  const agentLabel = formatAutomationAgentLabel(props);
  const threadSubtitle = props.thread?.agent
    ? props.thread.title === agentLabel
      ? undefined
      : props.thread.title
    : "legacy thread";
  const scheduleTriggered = props.automation.triggers.some(
    (trigger) => trigger.kind === "schedule",
  );
  const cost = formatAutomationCost(props.automation);

  return (
    <div
      className="automations-table__group"
      role="rowgroup"
      style={
        rowHeight > 0
          ? ({ "--automation-row-h": `${rowHeight}px` } as CSSProperties)
          : undefined
      }
    >
      <article className="automations-table__row" ref={rowRef} role="row">
        <div className="automations-table__identity" role="cell">
          <button
            aria-expanded={props.expanded}
            aria-label={`${props.expanded ? "Hide" : "Show"} run history for ${props.automation.name}`}
            className="automations-table__disclosure"
            type="button"
            onClick={props.onExpand}
          >
            <ChevronRightIcon aria-hidden="true" size={14} />
          </button>
          <div className="automations-table__identity-text">
            <h3>{props.automation.name}</h3>
            {props.onSelectThread ? (
              <button
                className="automations-table__thread-link"
                type="button"
                onClick={props.onSelectThread}
              >
                {agentLabel}
              </button>
            ) : (
              <span>{agentLabel}</span>
            )}
            {threadSubtitle ? <p>{threadSubtitle}</p> : null}
          </div>
        </div>
        <AutomationRuntimeCell automation={props.automation} />
        <div role="cell">
          <span>{props.automation.scheduleSummary}</span>
          {props.automation.nextRunAt ? (
            <p>Next {formatAutomationRelative(props.automation.nextRunAt)}</p>
          ) : null}
          {/* Backlog policy only decides what happens to *missed scheduled*
              runs, so it belongs with the schedule rather than under the
              automation's name where it outranked everything else. */}
          {scheduleTriggered ? (
            <p>{formatBacklogPolicy(props.automation.backlogPolicy)}</p>
          ) : null}
        </div>
        <div role="cell">
          <span className={`automation-status automation-status--${props.automation.status}`}>
            {formatAutomationStatus(props.automation.status)}
          </span>
          <p>{formatAutomationLatestRun(props.automation)}</p>
          {cost ? <p>{cost}</p> : null}
        </div>
        <div className="automations-table__actions" role="cell">
          {inboundTriggered ? (
            <button
              className="context-list__action"
              disabled={Boolean(busy)}
              type="button"
              onClick={() => void toggleReplay()}
            >
              Replay
            </button>
          ) : (
            <button
              className="context-list__action"
              disabled={Boolean(busy)}
              type="button"
              onClick={() => void runAction("run", props.onRunNow)}
            >
              Run
            </button>
          )}
          <button className="context-list__action" type="button" onClick={props.onEdit}>
            Edit
          </button>
          {/* Pause and Delete are rarer and one of them is destructive, so
              they sit behind an overflow rather than competing with Run and
              Edit for the same visual weight in every row. */}
          <AutomationRowMenu
            busy={Boolean(busy)}
            name={props.automation.name}
            paused={props.automation.status === "paused"}
            onDelete={() => void runAction("delete", props.onDelete)}
            onPauseResume={() => void runAction("pause", props.onPauseResume)}
          />
        </div>
      </article>
      {/* An ARIA table may only own rows and rowgroups, so the panels this row
          expands into live in a detail row of their own rather than sitting
          loose inside the group. The group still exists for sticky
          containment; this keeps that structural need from making the table
          semantics invalid. */}
      {replayOpen || props.expanded ? (
        <div className="automations-table__detail" role="row">
          <div
            aria-colindex={1}
            aria-colspan={5}
            className="automations-table__detail-cell"
            role="cell"
          >
      {replayOpen ? (
        <div className="automations-table__replay">
          <p className="automations-table__replay-lead">
            Replay a recent message from{" "}
            {inboundSourceCount > 1
              ? "any of the conversations this automation watches"
              : "the trigger conversation"}
            . The badge is the filter&rsquo;s live verdict — replaying a
            non-matching message is a way to test what the automation would do
            if the filter let it through.
          </p>
          {replayError ? (
            <p className="automations-error" role="alert">
              {replayError}
            </p>
          ) : replayCandidates === undefined ? (
            <p className="automation-field__hint">Loading recent messages…</p>
          ) : replaySources.length <= 1 ? (
            !replayCandidates.supported ? (
              <p className="automation-field__hint">
                {replayUnsupportedReason(
                  replayCandidates.unsupportedReason,
                  replaySources[0]?.conversation.channel ?? firstInboundChannel,
                )}{" "}
                Use &ldquo;Preview live messages&rdquo; in the editor to test
                against new traffic instead.
              </p>
            ) : (
              <ReplayCandidateList
                busy={Boolean(busy)}
                candidates={replaySources[0]?.candidates ?? []}
                emptyLabel="No recent messages in the trigger conversation."
                onReplay={(candidate) =>
                  void runAction("replay", () =>
                    replayMessage(candidate, replaySources[0]?.triggerId),
                  )
                }
              />
            )
          ) : (
            <>
              {replaySources.map((source) => (
                <div
                  className="automations-table__replay-source"
                  key={source.triggerId}
                >
                  <h4 className="automations-table__replay-source-title">
                    {formatReplaySourceLabel(source, replaySources)}
                  </h4>
                  {source.supported ? (
                    <ReplayCandidateList
                      busy={Boolean(busy)}
                      candidates={source.candidates}
                      emptyLabel="No recent messages here."
                      onReplay={(candidate) =>
                        void runAction("replay", () =>
                          replayMessage(candidate, source.triggerId),
                        )
                      }
                    />
                  ) : (
                    <p className="automation-field__hint">
                      {replayUnsupportedReason(
                        source.unsupportedReason,
                        source.conversation.channel,
                      )}
                    </p>
                  )}
                </div>
              ))}
              {!replayCandidates.supported ? (
                <p className="automation-field__hint">
                  Use &ldquo;Preview live messages&rdquo; in the editor to test
                  against new traffic instead.
                </p>
              ) : null}
            </>
          )}
        </div>
      ) : null}
      {props.expanded ? (
        <AutomationTableHistory
          automationId={props.automation.id}
          capHeight={props.hasRowsBelow}
          desktopApi={props.desktopApi}
        />
      ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/**
 * "What will this thing run as" — the answer an operator needs before they
 * decide whether an automation deserves watching. Backend pill and model line
 * reuse the sub-agent card's vocabulary; access mode and working directory are
 * here because a Full Access automation loose in a real repo is the case worth
 * spotting from across the table.
 */
function AutomationRuntimeCell(props: { automation: AutomationDetail }) {
  const formatProvider = useProviderLabelFormatter();
  const profile = props.automation.executionProfile;
  const runtimeDetails = [
    profile?.model,
    profile?.reasoningEffort,
    profile?.fastMode ? "Fast" : undefined,
  ]
    .filter((part): part is string => Boolean(part))
    .join(" · ");
  const fullAccess = profile?.executionMode === "full-access";
  return (
    <div className="automations-table__runtime" role="cell">
      <p className="automations-table__runtime-line">
        <span className="automation-runtime__provider">
          {formatProvider(profile?.backend ?? props.automation.backend, profile?.model)}
        </span>
        <span className="automation-runtime__model">
          {runtimeDetails || "Agent default"}
        </span>
      </p>
      {/* Only stated when the automation actually overrides it. Printing
          "Default Access" for an inheriting automation would claim a setting
          it does not hold. */}
      {profile?.executionMode ? (
        <p className="automations-table__runtime-line">
          <span
            className={`automation-runtime__access${
              fullAccess ? " automation-runtime__access--elevated" : ""
            }`}
          >
            {formatExecutionModeLabel(profile.executionMode)}
          </span>
        </p>
      ) : null}
      {profile?.cwd ? (
        <p className="automations-table__cwd" title={profile.cwd}>
          {formatWorkspacePathLabel(profile.cwd)}
        </p>
      ) : null}
    </div>
  );
}

function AutomationRowMenu(props: {
  busy: boolean;
  name: string;
  paused: boolean;
  onDelete: () => void;
  onPauseResume: () => void;
}) {
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ left: 0, top: 0 });
  const close = useCallback(() => setOpen(false), []);
  useMenuNavigation({ open, menuRef, triggerRef, onClose: close });

  // Placed on every render, not once: an agent event can re-render the list
  // and move this row while the menu is open, without any scroll.
  useLayoutEffect(() => {
    if (!open) return;
    const trigger = triggerRef.current?.getBoundingClientRect();
    const menu = menuRef.current?.getBoundingClientRect();
    if (!trigger || !menu) return;
    const next = placeAutomationRowMenu({
      trigger,
      menuWidth: menu.width,
      menuHeight: menu.height,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      viewportTop: portalViewportTop(),
    });
    setPosition((current) =>
      current.left === next.left && current.top === next.top ? current : next);
  });

  useCloseOnOutsidePointer({ open, triggerRef, menuRef, onClose: close });

  useEffect(() => {
    if (!open) return;
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [open, close]);

  return (
    <div className="automations-table__menu">
      <button
        ref={triggerRef}
        aria-controls={open ? menuId : undefined}
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={`More actions for ${props.name}`}
        className="context-list__action automations-table__menu-button"
        disabled={props.busy}
        type="button"
        onClick={() => setOpen((current) => !current)}
      >
        <MoreVerticalIcon aria-hidden="true" size={14} />
      </button>
      {open ? createPortal(
        <div
          className="automations-table__menu-list"
          id={menuId}
          ref={menuRef}
          role="menu"
          style={position}
        >
          <button
            className="automations-table__menu-item"
            role="menuitem"
            type="button"
            onClick={() => {
              setOpen(false);
              props.onPauseResume();
            }}
          >
            {props.paused ? "Resume" : "Pause"}
          </button>
          <button
            className="automations-table__menu-item automations-table__menu-item--danger"
            role="menuitem"
            type="button"
            onClick={() => {
              setOpen(false);
              props.onDelete();
            }}
          >
            Delete
          </button>
        </div>,
        document.body,
      ) : null}
    </div>
  );
}

/**
 * One source's recent messages with the filter's verdict on each. The single-
 * source panel and every group of the multi-source panel share it, so a
 * message reads the same whichever conversation it came from.
 */
function ReplayCandidateList(props: {
  busy: boolean;
  candidates: AutomationReplayCandidate[];
  emptyLabel: string;
  onReplay: (candidate: AutomationReplayCandidate) => void;
}) {
  if (props.candidates.length === 0) {
    return <p className="automation-field__hint">{props.emptyLabel}</p>;
  }
  return (
    <ul className="automation-preview__list">
      {props.candidates.map((candidate) => (
        <li
          className={`automation-preview__item${candidate.matches ? " is-match" : ""}`}
          key={candidate.message.id}
        >
          <span className="automation-preview__meta">
            {new Date(candidate.message.receivedAt).toLocaleTimeString()}{" "}
            · {candidate.message.actor.displayName
              ?? candidate.message.actor.platformUserId}
          </span>
          <span className="automation-preview__row-text">
            {candidate.message.text || "(no text)"}
          </span>
          <span className="automation-preview__row-actions">
            {candidate.matches ? (
              <span className="automation-preview__badge">matches</span>
            ) : (
              <span className="automation-preview__badge automation-preview__badge--muted">
                no match
              </span>
            )}
            <button
              className="automation-preview__use-sender"
              disabled={props.busy}
              type="button"
              onClick={() => props.onReplay(candidate)}
            >
              {candidate.matches ? "Replay" : "Replay anyway"}
            </button>
          </span>
        </li>
      ))}
    </ul>
  );
}

/**
 * Heading for one source's group. The provider is named only when the
 * automation watches more than one provider — otherwise it repeats on every
 * heading and says nothing.
 */
function formatReplaySourceLabel(
  source: AutomationReplaySource,
  sources: AutomationReplaySource[],
): string {
  return formatInboundSourceLabel(source.conversation, {
    withProvider: sources.some(
      (other) => other.conversation.channel !== source.conversation.channel,
    ),
  });
}

function formatAutomationAgentLabel(props: {
  automation: AutomationDetail;
  thread?: NavigationThreadSummary;
}): string {
  return (
    props.thread?.agent?.name ??
    props.thread?.title ??
    `Assigned thread ...${formatThreadIdSuffix(props.automation.threadId)}`
  );
}

function formatThreadIdSuffix(threadId: string): string {
  return threadId.length > 12 ? threadId.slice(-12) : threadId;
}

function formatAutomationLatestRun(automation: AutomationDetail): string {
  if (!automation.lastRunStatus) {
    return "No runs yet";
  }
  const relative = formatAutomationRelative(automation.lastRunAt);
  if (automation.lastRunStatus === "running") {
    return `Running since ${relative}`;
  }
  if (automation.lastRunStatus === "queued") {
    return `Queued ${relative}`;
  }
  if (automation.lastRunStatus === "pending") {
    return `Pending ${relative}`;
  }
  return `Last ${automation.lastRunStatus} ${relative}`;
}

function AutomationTableHistory(props: {
  automationId: string;
  /**
   * Scroll the run list inside its own box instead of letting it grow. The
   * cap exists to keep the *next* automation reachable, so it is applied only
   * when there is a next automation — otherwise it reserves screen space for
   * nobody and squeezes an open run's details into a sliver.
   */
  capHeight: boolean;
  desktopApi?: DesktopApi;
}) {
  const runs = useAutomationRuns(props.desktopApi, props.automationId);
  const runExpansion = useExpandedIds();

  return (
    <div
      className={`automations-table__history${
        props.capHeight ? " automations-table__history--capped" : ""
      }`}
    >
      {runs.loading ? (
        <p>Loading run history...</p>
      ) : runs.error ? (
        <p>{runs.error}</p>
      ) : runs.runs.length === 0 ? (
        <p>No runs yet.</p>
      ) : (
        <ol className="automation-run-history">
          {runs.runs.map((run) => (
            <AutomationRunHistoryItem
              openThread={props.desktopApi?.openThreadInMainWindow}
              key={run.id}
              desktopApi={props.desktopApi}
              expanded={runExpansion.isExpanded(run.id)}
              run={run}
              onToggle={() => runExpansion.toggle(run.id)}
            />
          ))}
        </ol>
      )}
    </div>
  );
}

/**
 * Why replay has nothing to show. Three different constraints refuse and they
 * send the operator to three different places, so the empty state names the
 * one that applied rather than assuming the provider. Telling someone on a
 * Slack DM trigger that Slack cannot serve history points them at the one
 * part that is working.
 *
 * Asked per source: an automation watching several conversations can have
 * one refused for its provider and another for its scope, and each group
 * names its own.
 *
 * `unsupportedReason` is absent on a response from a build that predates it,
 * and on a schedule automation, which has no conversation to replay from at
 * all. Both fall back to a sentence that blames nothing.
 */
function replayUnsupportedReason(
  reason: AutomationReplayUnsupportedReason | undefined,
  channel: MessagingChannelKind | undefined,
): string {
  switch (reason) {
    case "contact_dm":
      return "PwrAgent can't read back a contact's direct messages, only a conversation's.";
    case "scoped_thread":
      return "Replay reads whole conversations, not a single thread or topic.";
    case "provider": {
      const provider = channel ? INBOUND_PROVIDER_LABELS[channel] : undefined;
      return `${provider ?? "This provider"} can't serve conversation history, so there is nothing to replay.`;
    }
    default:
      return "There is no recent history to replay for this trigger.";
  }
}
