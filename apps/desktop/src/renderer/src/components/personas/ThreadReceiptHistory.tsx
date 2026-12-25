import { useId, useMemo, useState } from "react";
import type { TaskThread } from "@pwragent/shared/assigned-agents";
import type { FederationRemoteTarget } from "@pwragent/shared/contracts/federation";
import type { PersonaTaskSummary } from "@pwragent/shared/persona-directory";
import { ChevronRightIcon } from "../../icons";
import { useSetupProposals } from "../../lib/useSetupProposals";
import {
  delegationDismissed, delegationReceiptKey, delegationSettled, isSetupAgentRecord, threadDelegations, useDismissedDelegations,
} from "./delegation-receipts";
import { firstLine, taskStatusLabel } from "./RoleTasks";
import {
  setupKeptSummary, setupProjectName, setupReceiptKey, setupSettled, threadSetupHistory, threadSetupRows, useDismissedSetupReceipts,
} from "./setup-receipts";
import { setupStatusLabel } from "./SetupProposalCard";
import "./personas.css";

type HistoryRow = {
  id: string;
  title: string;
  status: string;
  detail?: string;
  at: number;
  worker?: TaskThread & { turnId?: string };
  workerName?: string;
  /** Absent for a receipt that something else replaced in the thread. */
  toggle?: { shown: boolean; change: () => void };
};

function dayText(at: number) {
  return new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** Every settled setup request and finished delegation of a thread, wherever its receipt went. */
export function ThreadReceiptHistory({ origin, ownerTarget, tasks, onOpenWorker }: {
  origin: TaskThread;
  ownerTarget?: FederationRemoteTarget;
  tasks?: readonly PersonaTaskSummary[];
  onOpenWorker?: (worker: TaskThread & { turnId?: string }) => void;
}) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const { state } = useSetupProposals();
  const setup = useDismissedSetupReceipts();
  const delegations = useDismissedDelegations();
  const proposals = state?.proposals;
  const { backend, threadId } = origin;
  const ownerInstanceId = ownerTarget?.instanceId;
  // Details renders with every change to its thread. These change only with their records.
  const rows = useMemo(() => {
    const origin = { backend, threadId };
    const target = ownerInstanceId ? { scope: "remote" as const, instanceId: ownerInstanceId } : undefined;
    const requests = threadSetupHistory(proposals ?? [], origin, target);
    // Shown or dismissible, as opposed to replaced by a later request.
    const current = new Set(threadSetupRows(proposals ?? [], origin, new Set(), target).map((proposal) => proposal.id));
    const rows: HistoryRow[] = [
      ...requests.filter(setupSettled).map((proposal): HistoryRow => {
        const key = setupReceiptKey(proposal);
        const shown = !setup.dismissed.has(key);
        return {
          id: "setup:" + proposal.id, title: "Setup · " + setupProjectName(proposal),
          status: setupStatusLabel(proposal.closedAt === undefined ? proposal.status : "closed", proposal.applied),
          detail: setupKeptSummary(proposal), at: proposal.createdAt,
          ...(current.has(proposal.id) ? {
            toggle: { shown, change: () => shown ? setup.dismiss(key) : setup.restore(key) },
          } : {}),
        };
      }),
      ...threadDelegations(tasks ?? [], origin).filter(delegationSettled).map((task): HistoryRow => {
        const key = delegationReceiptKey(task);
        const shown = !delegationDismissed(task, delegations.dismissed);
        const created = isSetupAgentRecord(task);
        return {
          id: "task:" + task.id, title: firstLine(task.title), status: created ? "Created" : taskStatusLabel(task.status),
          at: task.finishedAt ?? task.startedAt, worker: task.child, workerName: task.roleName ?? "role",
          ...(created && requests.length ? {} : {
            toggle: { shown, change: () => shown ? delegations.dismiss(key) : delegations.restore(key) },
          }),
        };
      }),
    ];
    return rows.sort((a, b) => b.at - a.at);
  }, [backend, delegations, ownerInstanceId, proposals, setup, tasks, threadId]);
  if (!rows.length) return null;
  return <section className="persona-history" aria-label="Setup and delegation history">
    <button type="button" className="persona-disclosure" aria-expanded={open} aria-controls={listId}
      onClick={() => setOpen(!open)}>
      <span className="persona-disclosure__head">
        <ChevronRightIcon className="persona-task-chevron" size={12} />
        Setup and delegations
      </span>
      <span className="persona-muted">{rows.length}</span>
    </button>
    {open && <ul id={listId} className="persona-history__list">
      {rows.map(({ id, title, status, detail, at, worker, workerName, toggle }) => <li key={id}>
        <div className="persona-history__title">{title}</div>
        <div className="persona-muted">{status} · {dayText(at)}</div>
        {detail && <div className="persona-muted">{detail}</div>}
        {(toggle || worker && onOpenWorker) && <div className="persona-row">
          {worker && onOpenWorker && <button type="button" className="context-list__action"
            aria-label={`Open worker: ${workerName}`} onClick={() => onOpenWorker(worker)}>Open worker</button>}
          {toggle && <button type="button" className="context-list__action"
            aria-label={`${toggle.shown ? "Hide from thread" : "Show in thread"}: ${title}`}
            onClick={toggle.change}>{toggle.shown ? "Hide from thread" : "Show in thread"}</button>}
        </div>}
      </li>)}
    </ul>}
  </section>;
}
