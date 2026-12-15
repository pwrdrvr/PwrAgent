import { useState } from "react";
import type { TaskLineage, TaskLineageNode } from "@pwragent/shared/assigned-agents";
import { ChevronDownIcon, ChevronRightIcon } from "../../../icons";
import { useThreadLinks } from "../../../lib/thread-links";
import "./task-lineage.css";

function duration(ms: number) {
  const seconds = Math.floor(ms / 1000);
  return seconds < 60 ? seconds + "s" : Math.floor(seconds / 60) + "m " + seconds % 60 + "s";
}

function visibleRows(root: TaskLineageNode, closed: Set<string>) {
  const stack = [{ node: root, depth: 0 }];
  const rows: typeof stack = [];
  while (stack.length) {
    const row = stack.pop()!;
    rows.push(row);
    if (closed.has(row.node.nodeId)) continue;
    for (let i = row.node.children.length - 1; i >= 0; i--) {
      stack.push({ node: row.node.children[i]!, depth: row.depth + 1 });
    }
  }
  return rows;
}

export function TaskLineageTree({ lineage, refresh }: { lineage: TaskLineage; refresh?: () => void }) {
  const links = useThreadLinks();
  const [closed, setClosed] = useState(new Set<string>());
  const { root, tasks, agents, totalCostMicros, partial } = lineage;
  return (
    <section className="rail-summary-card task-lineage" aria-label="Task Lineage">
      <div className="task-lineage__bar">
        <span className="rail-summary-card__eyebrow">Task Lineage</span>
        {refresh && <button type="button" onClick={refresh}>Refresh</button>}
      </div>
      <div className="task-lineage__total">
        {tasks} {tasks === 1 ? "task" : "tasks"} · {agents} {agents === 1 ? "agent" : "agents"} · ${(totalCostMicros / 1e6).toFixed(2)}
        {partial && <span> · Partial pricing</span>}
      </div>
      <div className="task-lineage__bar">
        <button type="button" onClick={() => setClosed(new Set(visibleRows(root, new Set()).map(({ node }) => node.nodeId)))}>
          Collapse all
        </button>
        <button type="button" onClick={() => setClosed(new Set())}>Expand all</button>
      </div>
      <ol>
        {visibleRows(root, closed).map(({ node, depth }) => {
          const expanded = !closed.has(node.nodeId);
          const count = node.children.length;
          const Chevron = expanded ? ChevronDownIcon : ChevronRightIcon;
          return (
            <li key={node.nodeId} style={{ marginInlineStart: Math.min(depth, 5) * 10 }}>
              <div className="task-lineage__bar">
                <strong>{node.roleName ?? node.roleSlug ?? (depth ? "Handoff" : "This thread")}</strong>
                <span className="task-lineage__status" data-status={node.status}>{node.status}</span>
              </div>
              <span>{node.model ?? node.backend}</span>
              {links && node.navigable !== false ? (
                <button type="button" className="task-lineage__title"
                  onClick={() => links.show({ ...node.threadRef, title: node.title })}>{node.title}</button>
              ) : <span className="task-lineage__title">{node.title}</span>}
              <div className="task-lineage__bar">
                <span>${node.costUsd.toFixed(2)} · {duration(node.durationMs)}</span>
                {count > 0 && (
                  <button type="button" className="task-lineage__count" aria-expanded={expanded}
                    aria-label={`${expanded ? "Collapse" : "Expand"} ${count} ${count === 1 ? "subtask" : "subtasks"} for ${node.title}`}
                    onClick={() => setClosed((previous) => {
                      const next = new Set(previous);
                      if (expanded) next.add(node.nodeId);
                      else next.delete(node.nodeId);
                      return next;
                    })}>
                    {count}<Chevron />
                  </button>
                )}
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
