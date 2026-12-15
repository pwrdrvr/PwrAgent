import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import type {
  TaskActor,
  TaskLineage,
  TaskLineageNode,
  TaskLineageRun,
  TaskPhase,
  TaskThread,
} from "@pwragent/shared/assigned-agents";
import { formatTokenUsageMicrosAsUsd } from "@pwragent/shared/token-usage-pricing";
import { Select, type SelectOption } from "../../../components/Select";
import { CheckIcon, ChevronLeftIcon, ChevronRightIcon, CopyIcon, RefreshIcon } from "../../../icons";
import { copyText } from "../../../lib/copy-text";
import { useThreadLinks } from "../../../lib/thread-links";
import {
  MORE_STEP,
  expandAll,
  flattenLineage,
  indexLineage,
  initialExpanded,
  nodePhase,
  ownMicros,
  revealIds,
  runsById,
  subtreeMicros,
  treeKeyAction,
  type TreeItem,
} from "./task-lineage-model";
import "./task-lineage.css";

export type TaskLineageTreeProps = {
  lineage: TaskLineage;
  /** When the lineage was read; costs of running work keep rising after it. */
  readAt?: number;
  /** The thread whose rail this is. Its own row needs no Open link. */
  currentThread: TaskThread;
  /** The operator picked this view; Back returns to the latest turn. */
  scoped?: boolean;
  /** A refocus, refresh or Load more is being read. */
  loading?: boolean;
  /** Why the last refocus did not land. */
  notice?: string;
  onRefresh?: () => void;
  /** Refocus on a task, a whole thread, or (undefined) the default view. */
  onFocus?: (actor: TaskActor | undefined) => void;
  onLoadMore?: () => void;
};

/** Callers shown before the trail folds its middle. */
const TRAIL_LIMIT = 3;

const PHASE_LABEL: Record<TaskPhase, string> = {
  live: "Running",
  queued: "Queued",
  done: "Done",
  failed: "Failed",
  stopped: "Stopped",
};

type Jump = "failed" | "live" | "unpriced";

/**
 * Where a task came from and what its work below it cost, for the narrow
 * rail. The focused task is the header; the tree lists only the work under
 * it, folds each workflow run's siblings into one row with the run's own
 * totals, and opens a large tree only along failed and running paths. Every
 * total counts the whole scope, including tasks not loaded yet, so "Load
 * more" never changes a number, only what is listed.
 *
 * Render it keyed by the focused node: expansion and selection belong to one
 * focus.
 */
export function TaskLineageTree(props: TaskLineageTreeProps) {
  const { lineage } = props;
  const { root } = lineage;
  const links = useThreadLinks();
  const nodes = useMemo(() => indexLineage(root), [root]);
  const runs = useMemo(() => runsById(lineage.runs), [lineage.runs]);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => initialExpanded(root));
  const [more, setMore] = useState<ReadonlyMap<string, number>>(new Map());
  const [pinned, setPinned] = useState<ReadonlySet<string>>(new Set());
  const [selected, setSelected] = useState<string>();
  const [activeId, setActiveId] = useState<string>();
  const [trailOpen, setTrailOpen] = useState(false);
  const cursors = useRef<Record<Jump, number>>({ failed: 0, live: 0, unpriced: 0 });
  const rows = useRef(new Map<string, HTMLLIElement>());
  const pendingFocus = useRef<string>(undefined);

  const items = flattenLineage(root, { expanded, more, pinned });
  const activeIndex = Math.max(0, items.findIndex((item) => item.id === activeId));

  useEffect(() => {
    const id = pendingFocus.current;
    if (!id) return;
    pendingFocus.current = undefined;
    const row = rows.current.get(id);
    row?.focus();
    row?.scrollIntoView?.({ block: "nearest" });
  });

  const focusItem = (id: string) => {
    setActiveId(id);
    // A row already listed takes focus now; one a jump reveals takes it after the render.
    const row = rows.current.get(id);
    if (row) row.focus();
    else pendingFocus.current = id;
  };
  const toggle = (id: string) => setExpanded((previous) => {
    const next = new Set(previous);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  const select = (id: string) => setSelected((previous) => (previous === id ? undefined : id));
  const showMore = (target: string) => setMore((previous) => new Map(previous).set(target, (previous.get(target) ?? 0) + MORE_STEP));
  const activate = (item: Extract<TreeItem, { kind: "more" | "unloaded" }>) => {
    if (item.kind === "more") showMore(item.target);
    else props.onLoadMore?.();
  };
  const isHere = (thread: TaskThread) =>
    thread.backend === props.currentThread.backend && thread.threadId === props.currentThread.threadId;
  const openNode = links
    ? (node: TaskLineageNode) => links.show({ ...node.threadRef, title: node.title })
    : undefined;
  const canOpen = (node: TaskLineageNode) => Boolean(openNode) && node.navigable !== false && !isHere(node.threadRef);
  const focusOn = props.onFocus
    ? (node: TaskLineageNode) => props.onFocus?.({ ...node.threadRef, ...(node.turnId ? { turnId: node.turnId } : {}) })
    : undefined;

  const loaded = nodes.size;
  const below = [...nodes.values()].filter((node) => node !== root);
  const jumpTargets: Record<Jump, TaskLineageNode[]> = {
    failed: below.filter((node) => nodePhase(node) === "failed"),
    live: below.filter((node) => nodePhase(node) === "live"),
    unpriced: below.filter((node) => node.partial),
  };
  const jump = (kind: Jump) => {
    const targets = jumpTargets[kind];
    if (targets.length === 0) return;
    const node = targets[cursors.current[kind] % targets.length]!;
    cursors.current[kind] += 1;
    const path = revealIds(nodes, node.nodeId);
    setExpanded((previous) => new Set([...previous, ...path]));
    setPinned((previous) => new Set([...previous, ...path, node.nodeId]));
    setSelected(node.nodeId);
    focusItem(node.nodeId);
  };

  const onTreeKey = (event: KeyboardEvent<HTMLUListElement>) => {
    const target = event.target as HTMLElement;
    if (target.getAttribute("role") !== "treeitem") {
      if (event.key === "Escape" && selected) {
        event.preventDefault();
        focusItem(selected);
      }
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const action = treeKeyAction(items, activeIndex, event.key);
    if (!action) return;
    event.preventDefault();
    switch (action.type) {
      case "move": focusItem(items[action.index]!.id); break;
      case "toggle": toggle(action.id); break;
      case "select": select(action.id); break;
      case "activate": activate(action.item); break;
      case "open": if (canOpen(action.node)) openNode?.(action.node); break;
    }
  };

  const tasks = lineage.tasks;
  const unloaded = Math.max(0, tasks - loaded);
  const missingPrices = lineage.missingPrices ?? jumpTargets.unpriced.length;
  const failed = lineage.failed ?? jumpTargets.failed.length;
  const live = lineage.live ?? jumpTargets.live.length;
  const total = lineage.totalCostMicros;
  const own = ownMicros(root);
  const rootPhase = nodePhase(root);
  const ancestors = lineage.ancestors ?? [];
  const trail = ancestors.length > TRAIL_LIMIT && !trailOpen
    ? [ancestors[0]!, undefined, ...ancestors.slice(-2)]
    : ancestors;

  return (
    <section className="rail-summary-card task-lineage" aria-label="Task lineage" aria-busy={props.loading || undefined}>
      <div className="rail-summary-card__header">
        <span className="rail-summary-card__eyebrow">Task lineage</span>
        <span className="task-lineage__header-end">
          {props.readAt ? <span className="rail-summary-card__meta">as of {formatReadTime(props.readAt)}</span> : null}
          {props.onRefresh ? (
            <button className="task-lineage__icon-button" type="button" aria-label="Refresh task lineage" onClick={props.onRefresh}>
              <RefreshIcon />
            </button>
          ) : null}
        </span>
      </div>

      {props.scoped && props.onFocus ? (
        <button className="task-lineage__back" type="button" onClick={() => props.onFocus?.(undefined)}>
          <ChevronLeftIcon /> Back to latest turn
        </button>
      ) : null}
      {props.notice ? <div className="task-lineage__notice" role="status">{props.notice}</div> : null}

      {trail.length > 0 ? (
        <nav className="task-lineage__trail" aria-label="Called by">
          <span className="task-lineage__label">Called by</span>
          <ol>
            {trail.map((node, index) => node ? (
              <li key={node.nodeId}>
                {focusOn ? (
                  <button type="button" className="task-lineage__crumb" title={node.title} onClick={() => focusOn(node)}>
                    {node.roleName ?? node.roleSlug ?? node.title}
                  </button>
                ) : <span className="task-lineage__crumb">{node.roleName ?? node.roleSlug ?? node.title}</span>}
              </li>
            ) : (
              <li key={"fold:" + index}>
                <button
                  type="button"
                  className="task-lineage__crumb"
                  aria-label={`Show ${ancestors.length - 3} more callers`}
                  onClick={() => setTrailOpen(true)}
                >
                  …{ancestors.length - 3}
                </button>
              </li>
            ))}
          </ol>
        </nav>
      ) : null}

      <div className="task-lineage__focus">
        <div className="task-lineage__focus-head">
          <PhaseGlyph phase={rootPhase} />
          <span className="task-lineage__role">{roleLabel(root)}</span>
          <TurnPicker lineage={lineage} onFocus={props.onFocus} />
        </div>
        <div className="task-lineage__title">{root.title}</div>
        {root.startedByLabel ? <div className="task-lineage__why">Started by {root.startedByLabel}</div> : null}
        {root.workflow ? <RunTag run={runs.get(root.workflow.runId)} runId={root.workflow.runId} slug={root.workflow.slug} /> : null}
        {root.error ? <div className="task-lineage__error">{root.error}</div> : null}
        <div className="task-lineage__money">
          <span className="rail-summary-card__primary" title={exactUsd(total, lineage.partial)}>
            {formatTokenUsageMicrosAsUsd(total)}{lineage.partial ? "+" : ""}
          </span>
          <span className="rail-summary-card__secondary">
            {rootPhase ? PHASE_LABEL[rootPhase] : null}
            {tasks > 1 ? (
              <>{rootPhase ? " · " : ""}own {formatTokenUsageMicrosAsUsd(own)} · below {formatTokenUsageMicrosAsUsd(Math.max(0, total - own))}</>
            ) : null}
          </span>
        </div>
        <div className="task-lineage__counts">
          {count(tasks, "task")} · {count(lineage.agents, "agent")}
          {unloaded > 0 ? ` · ${loaded.toLocaleString()} of ${tasks.toLocaleString()} listed` : ""}
        </div>
        {failed > 0 || live > 0 || missingPrices > 0 ? (
          <div className="task-lineage__flags">
            {failed > 0 ? (
              <FlagChip kind="failed" enabled={jumpTargets.failed.length > 0} onJump={jump}>
                {failed.toLocaleString()} failed
              </FlagChip>
            ) : null}
            {live > 0 ? (
              <FlagChip kind="live" enabled={jumpTargets.live.length > 0} onJump={jump}>
                {live.toLocaleString()} running
              </FlagChip>
            ) : null}
            {missingPrices > 0 ? (
              <FlagChip kind="unpriced" enabled={jumpTargets.unpriced.length > 0} onJump={jump}>
                {count(missingPrices, "missing price")}
              </FlagChip>
            ) : null}
          </div>
        ) : null}
        {live > 0 ? <div className="task-lineage__note">Running tasks keep spending after this read.</div> : null}
        {canOpen(root) ? (
          <div className="task-lineage__actions">
            <button className="task-lineage__action" type="button" onClick={() => openNode?.(root)}>Open thread</button>
          </div>
        ) : null}
      </div>

      {items.length > 0 ? (
        <>
          <div className="task-lineage__tree-head">
            <span className="task-lineage__label">Tasks below</span>
            <span className="task-lineage__tree-tools">
              <button className="task-lineage__text-button" type="button" onClick={() => setExpanded(new Set([root.nodeId]))}>
                Collapse all
              </button>
              <button className="task-lineage__text-button" type="button" onClick={() => setExpanded(expandAll(root))}>
                Expand all
              </button>
            </span>
          </div>
          <ul className="task-lineage__tree" role="tree" aria-label={`Tasks below ${roleLabel(root)}`} onKeyDown={onTreeKey}>
            {items.map((item, index) => {
              const rowProps = {
                item,
                active: index === activeIndex,
                selected: selected === item.id,
                rowRef: (element: HTMLLIElement | null) => {
                  if (element) rows.current.set(item.id, element);
                  else rows.current.delete(item.id);
                },
                onFocusRow: () => setActiveId(item.id),
              };
              if (item.kind === "more" || item.kind === "unloaded") {
                return <ActionRow key={item.id} {...rowProps} item={item} onActivate={() => activate(item)} />;
              }
              const inspector = selected !== item.id ? null : item.kind === "node" ? (
                <NodeInspector
                  node={item.node}
                  caller={item.node.parentNodeId ? nodes.get(item.node.parentNodeId) : undefined}
                  run={item.node.workflow ? runs.get(item.node.workflow.runId) : undefined}
                  onOpen={canOpen(item.node) ? openNode : undefined}
                  onFocus={focusOn}
                />
              ) : (
                <RunInspector run={runs.get(item.runId)} runId={item.runId} members={item.members} nodes={nodes} />
              );
              return (
                <TaskRow
                  key={item.id}
                  {...rowProps}
                  item={item}
                  run={item.kind === "run" ? runs.get(item.runId) : undefined}
                  onToggle={() => toggle(item.id)}
                  onSelect={() => { setActiveId(item.id); select(item.id); }}
                >
                  {inspector}
                </TaskRow>
              );
            })}
          </ul>
        </>
      ) : null}

      {unloaded > 0 ? (
        <div className="task-lineage__foot">
          <span>{count(unloaded, "task")} not loaded. Totals include them.</span>
          {props.onLoadMore ? (
            <button className="task-lineage__text-button" type="button" disabled={props.loading} onClick={props.onLoadMore}>
              Load more
            </button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

type RowBase = {
  active: boolean;
  selected: boolean;
  rowRef: (element: HTMLLIElement | null) => void;
  onFocusRow: () => void;
};

function TaskRow(props: RowBase & {
  item: Extract<TreeItem, { kind: "node" | "run" }>;
  run?: TaskLineageRun;
  onToggle: () => void;
  onSelect: () => void;
  children: ReactNode;
}) {
  const { item } = props;
  const content = item.kind === "node" ? <NodeRowContent node={item.node} /> : <RunRowContent item={item} run={props.run} />;
  return (
    <li
      ref={props.rowRef}
      role="treeitem"
      className="task-lineage__item"
      data-kind={item.kind}
      aria-level={item.level}
      aria-expanded={item.expandable ? item.expanded : undefined}
      aria-selected={props.selected}
      tabIndex={props.active ? 0 : -1}
      style={{ "--task-lineage-depth": Math.min(item.level - 1, 5) } as CSSProperties}
      onFocus={(event) => { if (event.target === event.currentTarget) props.onFocusRow(); }}
      onClick={props.onSelect}
    >
      <div className="task-lineage__row">
        <span
          className="task-lineage__twisty"
          data-open={item.expanded || undefined}
          aria-hidden="true"
          onClick={item.expandable ? (event) => { event.stopPropagation(); props.onToggle(); } : undefined}
        >
          {item.expandable ? <ChevronRightIcon /> : null}
        </span>
        <span className="task-lineage__row-body">{content}</span>
      </div>
      {props.children ? (
        <div className="task-lineage__details-slot" onClick={(event) => event.stopPropagation()}>
          {props.children}
        </div>
      ) : null}
    </li>
  );
}

function NodeRowContent({ node }: { node: TaskLineageNode }) {
  const phase = nodePhase(node);
  const below = node.subtreeTasks ? node.subtreeTasks - 1 : node.childCount ?? node.children.length;
  const subtree = subtreeMicros(node);
  const partial = node.subtreePartial ?? node.partial;
  return (
    <>
      <span className="task-lineage__row-line">
        <PhaseGlyph phase={phase} />
        <span className="task-lineage__row-role">{roleLabel(node)}</span>
        <span className="task-lineage__row-cost" title={exactUsd(subtree, partial)}>
          {formatTokenUsageMicrosAsUsd(subtree)}{partial ? "+" : ""}
        </span>
      </span>
      <span className="task-lineage__row-title">{node.title}</span>
      <span className="task-lineage__row-meta">
        {phase && phase !== "done" ? <span data-phase={phase}>{PHASE_LABEL[phase]}</span> : null}
        {node.partial ? <span>Missing price</span> : null}
        {below > 0 ? <span>{count(below, "task")} below</span> : null}
        {(node.subtreeFailed ?? 0) > 0 && phase !== "failed" ? <span data-phase="failed">{node.subtreeFailed} failed below</span> : null}
      </span>
    </>
  );
}

function RunRowContent({ item, run }: { item: Extract<TreeItem, { kind: "run" }>; run?: TaskLineageRun }) {
  const members = item.members;
  const tasks = run?.tasks ?? members.length;
  const failed = run?.failed ?? members.filter((node) => nodePhase(node) === "failed").length;
  const live = run?.live ?? members.filter((node) => nodePhase(node) === "live").length;
  const micros = run?.costMicros ?? members.reduce((sum, node) => sum + subtreeMicros(node), 0);
  const partial = run?.partial ?? members.some((node) => node.subtreePartial ?? node.partial);
  const phase: TaskPhase | undefined = failed > 0 ? "failed" : live > 0 ? "live" : nodePhase({ status: run?.status });
  return (
    <>
      <span className="task-lineage__row-line">
        <PhaseGlyph phase={phase} run />
        <span className="task-lineage__row-role">{run?.title ?? run?.slug ?? members[0]?.workflow?.slug ?? "Workflow run"}</span>
        <span className="task-lineage__row-cost" title={exactUsd(micros, partial)}>
          {formatTokenUsageMicrosAsUsd(micros)}{partial ? "+" : ""}
        </span>
      </span>
      <span className="task-lineage__row-meta">
        <span>{count(tasks, "task")}</span>
        {members.length < tasks ? <span>{members.length.toLocaleString()} listed</span> : null}
        {failed > 0 ? <span data-phase="failed">{failed.toLocaleString()} failed</span> : null}
        {live > 0 ? <span data-phase="live">{live.toLocaleString()} running</span> : null}
      </span>
    </>
  );
}

function ActionRow(props: RowBase & { item: Extract<TreeItem, { kind: "more" | "unloaded" }>; onActivate: () => void }) {
  const { item } = props;
  const label = item.kind === "more"
    ? `Show ${Math.min(item.hidden, MORE_STEP).toLocaleString()} more of ${item.hidden.toLocaleString()}`
    : `${count(item.count, "task")} not loaded`;
  return (
    <li
      ref={props.rowRef}
      role="treeitem"
      className="task-lineage__row task-lineage__row--action"
      data-kind={item.kind}
      aria-level={item.level}
      aria-selected={false}
      tabIndex={props.active ? 0 : -1}
      style={{ "--task-lineage-depth": Math.min(item.level - 1, 5) } as CSSProperties}
      onFocus={(event) => { if (event.target === event.currentTarget) props.onFocusRow(); }}
      onClick={props.onActivate}
    >
      <span className="task-lineage__twisty" aria-hidden="true" />
      <span className="task-lineage__row-body">{label}{item.kind === "unloaded" ? " · Load more" : ""}</span>
    </li>
  );
}

function NodeInspector(props: {
  node: TaskLineageNode;
  caller?: TaskLineageNode;
  run?: TaskLineageRun;
  onOpen?: (node: TaskLineageNode) => void;
  onFocus?: (node: TaskLineageNode) => void;
}) {
  const { node } = props;
  const phase = nodePhase(node);
  const subtree = subtreeMicros(node);
  return (
    <div className="task-lineage__details" role="group" aria-label={`${roleLabel(node)} details`}>
      <dl>
        {node.startedByLabel ? <Detail term="Why">Started by {node.startedByLabel}</Detail> : null}
        {props.caller ? <Detail term="Caller">{roleLabel(props.caller)} · {props.caller.title}</Detail> : null}
        {node.workflow ? (
          <Detail term="Run">
            <RunTag run={props.run} runId={node.workflow.runId} slug={node.workflow.slug} bare />
          </Detail>
        ) : null}
        {node.workflow ? <Detail term="Step">{node.workflow.nodeId}</Detail> : null}
        {node.workflow?.exit ? <Detail term="Exit">{node.workflow.exit}</Detail> : null}
        {node.error ? <Detail term="Failed">{node.error}</Detail> : null}
        <Detail term="Status">
          {phase ? PHASE_LABEL[phase] : node.status}
          {node.durationMs > 0 ? ` · ${duration(node.durationMs)}` : ""}
        </Detail>
        <Detail term="Cost">
          {node.partial ? "Missing price" : formatTokenUsageMicrosAsUsd(ownMicros(node))}
          {subtree !== ownMicros(node) || (node.subtreeTasks ?? 1) > 1
            ? ` · with tasks below ${formatTokenUsageMicrosAsUsd(subtree)}${node.subtreePartial ? "+" : ""}`
            : ""}
        </Detail>
        {node.model ? <Detail term="Model">{node.model}</Detail> : null}
      </dl>
      {props.onOpen || props.onFocus ? (
        <div className="task-lineage__actions">
          {props.onOpen ? (
            <button className="task-lineage__action" type="button" onClick={() => props.onOpen?.(node)}>Open thread</button>
          ) : null}
          {props.onFocus ? (
            <button className="task-lineage__action" type="button" onClick={() => props.onFocus?.(node)}>Focus here</button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function RunInspector(props: {
  run?: TaskLineageRun;
  runId: string;
  members: TaskLineageNode[];
  nodes: ReadonlyMap<string, TaskLineageNode>;
}) {
  const { run } = props;
  const caller = run?.callerNodeId ? props.nodes.get(run.callerNodeId) : undefined;
  const slug = run?.slug ?? props.members[0]?.workflow?.slug ?? "";
  return (
    <div className="task-lineage__details" role="group" aria-label={`${run?.title ?? slug} run details`}>
      <dl>
        <Detail term="Run"><RunTag run={run} runId={props.runId} slug={slug} bare /></Detail>
        {caller ? <Detail term="Caller">{roleLabel(caller)} · {caller.title}</Detail> : null}
        {run ? <Detail term="Status">{PHASE_LABEL[nodePhase({ status: run.status }) ?? "done"]}</Detail> : null}
        {run ? (
          <Detail term="Tasks">
            {count(run.tasks, "task")}
            {run.failed ? ` · ${run.failed.toLocaleString()} failed` : ""}
            {run.live ? ` · ${run.live.toLocaleString()} running` : ""}
          </Detail>
        ) : null}
        {run ? <Detail term="Cost">{formatTokenUsageMicrosAsUsd(run.costMicros)}{run.partial ? "+" : ""}</Detail> : null}
      </dl>
    </div>
  );
}

function Detail({ term, children }: { term: string; children: ReactNode }) {
  return (
    <div className="task-lineage__detail">
      <dt>{term}</dt>
      <dd>{children}</dd>
    </div>
  );
}

function RunTag(props: { run?: TaskLineageRun; runId: string; slug: string; bare?: boolean }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  const short = props.runId.length > 12 ? props.runId.slice(0, 11) + "…" : props.runId;
  return (
    <span className="task-lineage__run">
      {props.bare ? null : <span className="task-lineage__label">Run</span>}
      <span className="task-lineage__run-slug">{props.run?.title ?? props.slug}</span>
      <span className="task-lineage__run-id" title={props.runId}>{short}</span>
      <button
        className="task-lineage__icon-button"
        type="button"
        aria-label={copied ? "Run ID copied" : `Copy run ID ${props.runId}`}
        onClick={(event) => {
          event.stopPropagation();
          void copyText(props.runId).then(() => setCopied(true), () => undefined);
        }}
      >
        {copied ? <CheckIcon /> : <CopyIcon />}
      </button>
    </span>
  );
}

function FlagChip(props: { kind: Jump; enabled: boolean; onJump: (kind: Jump) => void; children: ReactNode }) {
  const label = props.kind === "unpriced" ? "missing price" : props.kind === "failed" ? "failed task" : "running task";
  return (
    <button
      className="task-lineage__flag"
      data-kind={props.kind}
      type="button"
      disabled={!props.enabled}
      title={props.enabled ? `Show the next ${label}` : "Not loaded yet"}
      onClick={() => props.onJump(props.kind)}
    >
      <PhaseGlyph phase={props.kind === "unpriced" ? undefined : props.kind} unpriced={props.kind === "unpriced"} />
      {props.children}
    </button>
  );
}

/**
 * The owner lists a bounded set of recent turns, plus an older one the
 * operator picked, so a turn is named by when it started, never by a number
 * that would only be its place in that list.
 */
function TurnPicker({ lineage, onFocus }: { lineage: TaskLineage; onFocus?: (actor: TaskActor | undefined) => void }) {
  const turns = [...(lineage.turns ?? [])].sort((a, b) => b.startedAt - a.startedAt);
  if (!onFocus || !turns.length) return null;
  const thread = lineage.root.threadRef;
  const options: SelectOption[] = [
    ...turns.map((turn, index) => ({
      value: turn.turnId,
      label: index === 0 ? "Latest turn" : `Turn at ${formatTurnTime(turn.startedAt)}`,
      description: turn.title + (turn.failed ? ` · ${turn.failed.toLocaleString()} failed` : ""),
      group: "Recent turns",
    })),
    { value: "", label: "All turns", description: "All work in this thread" },
  ];
  return (
    <Select
      className="task-lineage__turns"
      aria-label="Turn"
      value={lineage.root.turnId ?? ""}
      options={options}
      onChange={(value) => onFocus(value ? { ...thread, turnId: value } : { ...thread })}
    />
  );
}

function PhaseGlyph(props: { phase?: TaskPhase; run?: boolean; unpriced?: boolean }) {
  const kind = props.unpriced ? "unpriced" : props.phase ?? "unknown";
  return (
    <svg className="task-lineage__glyph" data-phase={kind} data-run={props.run || undefined} viewBox="0 0 12 12" aria-hidden="true">
      {kind === "done" ? <><circle cx="6" cy="6" r="5" /><path d="M3.6 6.2 5.3 7.8 8.4 4.5" /></> : null}
      {kind === "failed" ? <><circle cx="6" cy="6" r="5.5" /><path d="M4.2 4.2 7.8 7.8M7.8 4.2 4.2 7.8" /></> : null}
      {kind === "live" ? <><circle cx="6" cy="6" r="5" /><circle className="task-lineage__pulse" cx="6" cy="6" r="2" /></> : null}
      {kind === "queued" ? <circle cx="6" cy="6" r="5" /> : null}
      {kind === "stopped" ? <rect x="2" y="2" width="8" height="8" rx="1" /> : null}
      {kind === "unpriced" ? <path d="M6 1.2 11 10.5H1Z M6 4.8V7.2M6 8.6V8.8" /> : null}
      {kind === "unknown" ? <circle cx="6" cy="6" r="2.5" /> : null}
    </svg>
  );
}

function roleLabel(node: TaskLineageNode): string {
  return node.roleName ?? node.roleSlug ?? "Task";
}

function count(value: number, noun: string): string {
  return `${value.toLocaleString()} ${noun}${value === 1 ? "" : "s"}`;
}

function exactUsd(micros: number, partial?: boolean): string {
  const exact = `$${(micros / 1e6).toFixed(6)}`;
  return partial ? `${exact} plus tasks without a price` : exact;
}

function duration(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return seconds + "s";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** Today's turns by time alone; older ones with the day. */
function formatTurnTime(timestamp: number): string {
  const sameDay = new Date(timestamp).toDateString() === new Date().toDateString();
  return new Intl.DateTimeFormat(undefined, sameDay
    ? { hour: "numeric", minute: "2-digit" }
    : { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(timestamp);
}

function formatReadTime(timestamp: number): string {
  return new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(timestamp);
}
