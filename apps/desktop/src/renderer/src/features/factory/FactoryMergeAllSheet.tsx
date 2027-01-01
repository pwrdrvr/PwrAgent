import { useEffect, useRef, useState } from "react";
import type {
  BatchMergeHeldItem,
  FactoryMergeRequest,
  FactoryMergeResult,
} from "@pwragent/shared/factory-proof";
import { InfoIcon, MergeIcon } from "../../icons";
import { useModalDialog } from "../../lib/useModalDialog";
import { factoryPrSummary } from "./factory-pr-summary";
import { FactoryPrChip, isFactoryRowRemotePeer } from "./FactoryPrChip";
import { FactoryRepoPill } from "./FactoryQueueView";
import type { FactoryQueueItem } from "./factory-queue-model";

type RowMergeStatus =
  | { state: "idle"; label: string }
  | { state: "queued"; label: string }
  | { state: "merging"; label: string }
  | { state: "merged"; label: string; mergeCommitSha?: string }
  | { state: "merge_queued"; label: string }
  | { state: "skipped"; label: string; currentHeadOid?: string }
  | { state: "failed"; label: string }
  | { state: "stopped"; label: string };

export interface FactoryMergeAllSheetProps {
  items: readonly FactoryQueueItem[];
  held: readonly BatchMergeHeldItem[];
  method?: "squash" | "merge" | "rebase";
  mergePullRequest: (request: FactoryMergeRequest) => Promise<FactoryMergeResult>;
  onMerged: (itemId: string, mergeCommitSha: string) => void;
  onQueued?: (itemId: string, message: string) => void;
  onRefused: (itemId: string, error: string, currentHeadOid?: string) => void;
  onClose: () => void;
}

export function FactoryMergeAllSheet(props: FactoryMergeAllSheetProps) {
  const {
    items,
    held,
    method = "squash",
    mergePullRequest,
    onMerged,
    onQueued,
    onRefused,
    onClose,
  } = props;

  // Freeze the candidate snapshot on open so rows never vanish mid-run as each PR lands.
  const [snapshotItems] = useState<readonly FactoryQueueItem[]>(() => items.slice());
  const [excluded, setExcluded] = useState<Record<string, boolean>>({});
  const [statuses, setStatuses] = useState<Record<string, RowMergeStatus>>({});
  const [running, setRunning] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [done, setDone] = useState(false);
  const stopRequestedRef = useRef(false);
  const startedIdsRef = useRef<Set<string>>(new Set());
  const unmountedRef = useRef(false);
  useEffect(() => {
    unmountedRef.current = false;
    return () => { unmountedRef.current = true; };
  }, []);

  const dialogRef = useModalDialog<HTMLElement>({
    onClose: () => {
      if (!running) onClose();
    },
  });

  const included = snapshotItems.filter((item) => !excluded[item.id]);
  const mergedCount = Object.values(statuses).filter((s) => s.state === "merged").length;
  const mergeQueuedCount = Object.values(statuses).filter((s) => s.state === "merge_queued").length;
  const skippedOrFailedCount = Object.values(statuses).filter((s) => s.state === "skipped" || s.state === "failed").length;
  const remainingCount = included.filter((item) => {
    const st = statuses[item.id]?.state;
    return !st || st === "queued";
  }).length;

  async function runSequentialMerge() {
    if (running || done || included.length === 0) return;
    setRunning(true);
    setStopping(false);
    stopRequestedRef.current = false;

    const queue = included.slice();
    const initial: Record<string, RowMergeStatus> = {};
    for (const item of queue) {
      initial[item.id] = { state: "queued", label: "Queued" };
    }
    setStatuses(initial);

    for (let i = 0; i < queue.length; i++) {
      const item = queue[i]!;
      if (stopRequestedRef.current) {
        setStatuses((prev) => ({
          ...prev,
          [item.id]: { state: "stopped", label: "Not started" },
        }));
        continue;
      }
      if (startedIdsRef.current.has(item.id) || !item.row.pr || !item.headOid) {
        continue;
      }
      startedIdsRef.current.add(item.id);
      setStatuses((prev) => ({
        ...prev,
        [item.id]: { state: "merging", label: "Merging…" },
      }));

      try {
        const result = await mergePullRequest({
          projectKey: item.projectKey,
          prNumber: item.row.pr.number,
          prUrl: item.row.pr.url,
          expectedHeadOid: item.headOid,
          method,
        });
        if (result.ok) {
          onMerged(item.id, result.mergeCommitSha);
          if (!unmountedRef.current) {
            setStatuses((prev) => ({
              ...prev,
              [item.id]: { state: "merged", label: "Merged ✓", mergeCommitSha: result.mergeCommitSha },
            }));
          }
        } else if (result.code === "queued") {
          const message = result.message || `Queued in merge queue for ${item.baseRef}`;
          onQueued?.(item.id, message);
          if (!unmountedRef.current) {
            setStatuses((prev) => ({
              ...prev,
              [item.id]: { state: "merge_queued", label: "Queued in merge queue ✓" },
            }));
          }
        } else if (result.code === "head_changed") {
          const short = result.currentHeadOid.slice(0, 7);
          const msg = `Skipped: head moved to ${short}`;
          onRefused(item.id, `Head moved to ${short} after review. Nothing was merged.`, result.currentHeadOid);
          if (!unmountedRef.current) {
            setStatuses((prev) => ({
              ...prev,
              [item.id]: { state: "skipped", label: msg, currentHeadOid: result.currentHeadOid },
            }));
          }
        } else {
          const msg = `Failed: ${result.message}`;
          onRefused(item.id, result.message);
          if (!unmountedRef.current) {
            setStatuses((prev) => ({
              ...prev,
              [item.id]: { state: "failed", label: msg },
            }));
          }
        }
        if (unmountedRef.current) return;
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : "Could not merge pull request.";
        onRefused(item.id, message);
        if (unmountedRef.current) return;
        setStatuses((prev) => ({
          ...prev,
          [item.id]: { state: "failed", label: `Failed: ${message}` },
        }));
      }
    }

    if (unmountedRef.current) return;
    setRunning(false);
    setStopping(false);
    setDone(true);
  }

  const methodLabel = method === "merge" ? "Merge" : method === "rebase" ? "Rebase" : "Squash";
  const uniqueRepos = new Set(included.map((item) => item.projectKey)).size;
  const uniqueBases = new Set(included.map((item) => item.baseRef));
  const singleBase = uniqueRepos <= 1 && uniqueBases.size === 1 ? [...uniqueBases][0] : undefined;
  const confirmLabel = singleBase
    ? `${methodLabel === "Merge" ? "Merge" : `${methodLabel} merge`} ${included.length} into ${singleBase}`
    : `${methodLabel === "Merge" ? "Merge" : `${methodLabel} merge`} ${included.length} ready`;

  return (
    <div
      className="factory-scrim"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !running) onClose();
      }}
    >
      <section
        ref={dialogRef}
        className="factory-sheet factory-merge-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="factory-merge-all-title"
        data-testid="factory-merge-all-sheet"
      >
        <header className="factory-sheet__head">
          <MergeIcon size={16} />
          <h2 id="factory-merge-all-title">
            {done
              ? (mergeQueuedCount > 0 && mergedCount === 0
                ? `Queued ${mergeQueuedCount} of ${included.length} in merge queue`
                : mergeQueuedCount > 0
                  ? `Merged ${mergedCount}, queued ${mergeQueuedCount} of ${included.length}`
                  : `Merged ${mergedCount} of ${included.length}`)
              : `Merge ${included.length} ready ${included.length === 1 ? "pull request" : "pull requests"}`}
          </h2>
          <span className="factory-sheet__hint">Each merge is pinned to the head shown</span>
        </header>

        <div
          className="factory-sheet__excl"
          data-none={held.length === 0 ? "true" : "false"}
          data-testid="factory-merge-all-held"
        >
          <InfoIcon size={14} />
          {held.length > 0 ? (
            <span>
              <strong>{held.length} held:</strong>{" "}
              {held.map((entry) => entry.reason).join(" · ")}
            </span>
          ) : (
            <span>Nothing held back.</span>
          )}
        </div>

        <ul className="factory-sheet__list">
          {snapshotItems.map((item) => {
            const pr = item.row.pr;
            const isExcluded = Boolean(excluded[item.id]);
            const st = statuses[item.id];
            const statusTone = st ? st.state : "queued";
            const statusText = st ? st.label : isExcluded ? "Excluded" : "Will merge";
            const prSummary = pr ? factoryPrSummary(pr, item.evidence) : undefined;
            const careful = item.rollback.kind !== "clean_revert";
            return (
              <li
                key={item.id}
                className="factory-mrow"
                data-excluded={isExcluded ? "true" : "false"}
              >
                <input
                  type="checkbox"
                  aria-label={`Include ${pr ? `#${pr.number}` : item.row.title}`}
                  checked={!isExcluded}
                  disabled={running || done}
                  onChange={(event) => setExcluded((prev) => ({ ...prev, [item.id]: !event.target.checked }))}
                />
                <FactoryRepoPill label={item.projectLabel} />
                {pr ? (
                  <FactoryPrChip
                    url={pr.url}
                    number={pr.number}
                    summary={prSummary}
                    remote={isFactoryRowRemotePeer(item.row)}
                  />
                ) : (
                  <span className="factory-spec-chip">PR</span>
                )}
                <span className="factory-mrow__title" title={item.row.title}>{item.row.title}</span>
                <span className="factory-mono factory-mrow__oid">{item.headOid?.slice(0, 7) ?? "—"}</span>
                <span className="factory-mrow__rollback" data-careful={careful ? "true" : "false"}>
                  {careful ? "Careful revert" : "Clean revert"}
                </span>
                <span className="factory-mrow__status" data-state={statusTone} title={statusText}>
                  {statusText}
                </span>
              </li>
            );
          })}
        </ul>

        <footer className="factory-sheet__foot">
          <span>
            {singleBase ? (
              <>{methodLabel} · into <span className="factory-mono">{singleBase}</span> · one at a time</>
            ) : (
              <>{methodLabel} · {uniqueRepos} {uniqueRepos === 1 ? "repository" : "repositories"} · one at a time</>
            )}
          </span>
          <span className="factory-sheet__spacer" />
          {done ? (
            <>
              {skippedOrFailedCount > 0 ? (
                <span className="factory-sheet__warn">
                  {skippedOrFailedCount} skipped stay in Needs you
                </span>
              ) : null}
              <button type="button" className="button button--primary" onClick={onClose}>
                Done
              </button>
            </>
          ) : running ? (
            <button
              type="button"
              className="button button--secondary"
              disabled={stopping}
              onClick={() => {
                stopRequestedRef.current = true;
                setStopping(true);
              }}
            >
              {stopping
                ? "Stopping after current…"
                : `Stop after current (${remainingCount} left)`}
            </button>
          ) : (
            <>
              <button type="button" className="button button--ghost" onClick={onClose}>
                Cancel
              </button>
              <button
                type="button"
                className="button button--primary"
                disabled={included.length === 0}
                data-testid="factory-merge-all-confirm"
                onClick={() => void runSequentialMerge()}
              >
                {confirmLabel}
              </button>
            </>
          )}
        </footer>
      </section>
    </div>
  );
}
