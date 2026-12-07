import { useEffect, useRef, useState } from "react";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import { BanIcon, CheckIcon, HandoffIcon, RefreshIcon } from "../../icons";
import type { DesktopApi } from "../../lib/desktop-api";
import { FactoryModalSheet } from "./FactorySlideover";
import type { FactoryQueueItem } from "./factory-queue-model";
import { factoryTaskStarter } from "./factory-start-task";
import { formatFactoryError } from "./prepare-for-merge";

export function buildFactoryRevertPrompt(params: {
  prNumber: number;
  prTitle: string;
  prUrl?: string;
  baseRef: string;
  mergeCommitSha: string;
  reason?: string;
  rollbackCaution?: string;
}): string {
  const shortSha = params.mergeCommitSha.slice(0, 7);
  const lines = [
    `Revert pull request #${params.prNumber} ("${params.prTitle}") merged into \`${params.baseRef}\` at commit \`${params.mergeCommitSha}\`.`,
    ...(params.prUrl ? [`Original PR: ${params.prUrl}`] : []),
    ...(params.reason?.trim() ? [`Reason: ${params.reason.trim()}`] : []),
    ...(params.rollbackCaution ? [`Rollback note: ${params.rollbackCaution}`] : []),
    "",
    "Instructions:",
    `1. Verify \`${params.mergeCommitSha}\` is on \`origin/${params.baseRef}\` and inspect its parents (\`git cat-file -p ${params.mergeCommitSha}\`).`,
    `2. Create a clean revert commit in this isolated worktree: use \`git revert -m 1 ${params.mergeCommitSha}\` if it is a merge commit, or \`git revert ${params.mergeCommitSha}\` if it is a squash/single-parent commit.`,
    "3. Run the smallest relevant tests/checks for the reverted files and confirm they pass.",
    `4. Push a branch (e.g. \`revert/pr-${params.prNumber}-${shortSha}\`) and open a GitHub pull request targeting \`${params.baseRef}\` titled \`Revert "${params.prTitle}" (#${params.prNumber})\` linking back to #${params.prNumber} and explaining the revert.`,
    "5. Stop at Human Review — do NOT merge the revert PR automatically.",
  ];
  return lines.join("\n");
}

export interface FactoryRevertPrModalProps {
  item: FactoryQueueItem;
  mergeCommitSha?: string;
  project?: FactoryProjectOption;
  api?: DesktopApi;
  existingRevertThreadRef?: string;
  onStarted: (threadRef: string) => void;
  onOpenThread: (threadRef: string) => void;
  onOpenBriefFallback?: (initialText: string) => void;
  onClose: () => void;
}

export function FactoryRevertPrModal(props: FactoryRevertPrModalProps) {
  const {
    item,
    mergeCommitSha,
    project,
    api,
    existingRevertThreadRef,
    onStarted,
    onOpenThread,
    onOpenBriefFallback,
    onClose,
  } = props;

  const prNumber = item.row.pr?.number;
  const prTitle = item.row.pr?.title ?? item.row.title;
  const prUrl = item.row.pr?.url;
  const pinnedSha = mergeCommitSha?.trim() || item.evidence?.mergeCommitOid?.trim() || "";
  const shortSha = pinnedSha ? pinnedSha.slice(0, 7) : undefined;
  const needsSafetyAck = item.rollback.kind !== "clean_revert";
  const canLaunchWorktree = Boolean(
    pinnedSha && prNumber !== undefined && project && api?.getNavigationLaunchpadConfig && api?.materializeDirectoryLaunchpad,
  );

  const [reason, setReason] = useState("");
  const [acked, setAcked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [startedRef, setStartedRef] = useState<string | undefined>(existingRevertThreadRef);
  const submittingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const fallbackBriefText = prNumber !== undefined && pinnedSha
    ? buildFactoryRevertPrompt({
      prNumber,
      prTitle,
      prUrl,
      baseRef: item.baseRef,
      mergeCommitSha: pinnedSha,
      reason,
      rollbackCaution: needsSafetyAck ? item.rollback.reason : undefined,
    })
    : `Revert PR #${prNumber ?? ""} (${prTitle})${shortSha ? ` merged at ${shortSha}` : ""}.${reason.trim() ? `\nReason: ${reason.trim()}` : ""}`;

  async function handleStartRevert() {
    if (submittingRef.current || !canLaunchWorktree || !project || !api || prNumber === undefined || !pinnedSha) return;
    if (needsSafetyAck && !acked) return;
    submittingRef.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const prompt = buildFactoryRevertPrompt({
        prNumber,
        prTitle,
        prUrl,
        baseRef: item.baseRef,
        mergeCommitSha: pinnedSha,
        reason,
        rollbackCaution: needsSafetyAck ? item.rollback.reason : undefined,
      });
      const start = await factoryTaskStarter(api, project);
      const created = await start(prompt, true);
      if (created.codexEnvironmentStartupFailure || created.codexSkillProfilePersistenceFailure) {
        throw new Error(
          created.codexEnvironmentStartupFailure?.message
          ?? created.codexSkillProfilePersistenceFailure?.message
          ?? "Could not initialize the revert worktree environment.",
        );
      }
      if (created.turnStartFailure) {
        throw new Error(created.turnStartFailure.message || "Could not start the revert turn.");
      }
      const threadRef = buildThreadUrl({ backend: created.backend, threadId: created.threadId });
      onStarted(threadRef);
      if (mountedRef.current) {
        setStartedRef(threadRef);
      }
    } catch (cause) {
      if (mountedRef.current) {
        setError(formatFactoryError(cause, "Could not start the revert pull request thread."));
      }
    } finally {
      submittingRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  }

  return (
    <FactoryModalSheet
      title={prNumber !== undefined ? `Revert pull request #${prNumber}` : "Revert pull request"}
      titleId="factory-revert-pr-title"
      testId="factory-revert-pr-modal"
      hint={shortSha ? `Pinned to merge commit ${shortSha}` : "Merge commit SHA unavailable"}
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <div className="factory-revert-modal">
        <div className="factory-revert-modal__target">
          <div className="factory-revert-modal__target-title">
            {prNumber !== undefined ? <strong>#{prNumber}</strong> : null}
            {prNumber !== undefined ? " · " : null}
            <span>{prTitle}</span>
          </div>
          <div className="factory-revert-modal__target-meta">
            <span>Base <span className="factory-mono">{item.baseRef}</span></span>
            {pinnedSha ? (
              <span>Merge commit <span className="factory-mono" data-testid="factory-revert-sha">{shortSha}</span></span>
            ) : (
              <span className="factory-diff-del">Merge commit SHA unavailable</span>
            )}
          </div>
        </div>

        <div
          className="factory-revert-modal__safety"
          data-tone={needsSafetyAck ? "warn" : "ok"}
          data-testid="factory-revert-safety"
        >
          {needsSafetyAck ? <BanIcon size={14} /> : <CheckIcon size={14} />}
          <div>
            <strong>{item.rollback.label}</strong>
            <p>{item.rollback.reason}</p>
          </div>
        </div>

        {startedRef ? (
          <div className="factory-revert-modal__started" role="status" data-testid="factory-revert-started">
            <div className="factory-decision-v3__result" data-tone="ok">
              <CheckIcon size={14} />
              <span>Revert PR thread started in an isolated worktree. It will stop at Human Review.</span>
            </div>
            <div className="factory-revert-modal__actions">
              <button
                type="button"
                className="button button--primary factory-btn--sm"
                data-testid="factory-revert-open-thread"
                onClick={() => {
                  onOpenThread(startedRef);
                  onClose();
                }}
              >
                Open revert thread
              </button>
              <button type="button" className="button button--ghost factory-btn--sm" onClick={onClose}>
                Done
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="factory-revert-modal__field">
              <label htmlFor="factory-revert-reason">Why are we reverting? (optional)</label>
              <textarea
                id="factory-revert-reason"
                className="factory-textarea"
                rows={3}
                placeholder="e.g., Regression in canary health checks after merge"
                value={reason}
                disabled={busy}
                onChange={(event) => setReason(event.target.value)}
              />
            </div>

            {needsSafetyAck ? (
              <label className="factory-decision-v3__ack" data-testid="factory-revert-ack">
                <input
                  type="checkbox"
                  checked={acked}
                  disabled={busy}
                  onChange={(event) => setAcked(event.target.checked)}
                />
                <span>
                  I understand reverting {prNumber !== undefined ? `#${prNumber}` : "this PR"} ({item.rollback.label.toLowerCase()}) may require follow-up data or schema steps.
                </span>
              </label>
            ) : null}

            <ul className="factory-gate-list">
              <li>
                <span>New isolated worktree · {project?.label ?? item.projectLabel}</span>
                <span className="factory-context">Isolated</span>
              </li>
              <li>
                <span>
                  Runs <span className="factory-mono">git revert -m 1 {shortSha ?? "<sha>"}</span> and opens a Revert PR to <span className="factory-mono">{item.baseRef}</span>
                </span>
                <span className="factory-context">Pinned SHA</span>
              </li>
              <li>
                <span><strong>Stops at Human Review</strong> — never merges automatically</span>
                <span className="factory-context">Policy</span>
              </li>
            </ul>

            {error ? (
              <p className="factory-decision-v3__result" data-tone="bad" role="alert">
                <BanIcon size={14} />
                <span>{error}</span>
              </p>
            ) : null}

            <div className="factory-revert-modal__actions">
              <button
                type="button"
                className="button button--primary"
                data-testid="factory-revert-pr-submit"
                disabled={busy || !canLaunchWorktree || (needsSafetyAck && !acked)}
                onClick={() => void handleStartRevert()}
              >
                <RefreshIcon size={13} />
                {busy ? "Starting revert worktree…" : "Start revert PR"}
              </button>
              {onOpenBriefFallback ? (
                <button
                  type="button"
                  className="button button--secondary"
                  disabled={busy}
                  onClick={() => {
                    onClose();
                    onOpenBriefFallback(fallbackBriefText);
                  }}
                >
                  <HandoffIcon size={13} />
                  Edit in Brief instead
                </button>
              ) : null}
              <button type="button" className="button button--ghost" disabled={busy} onClick={onClose}>
                Cancel
              </button>
            </div>
          </>
        )}
      </div>
    </FactoryModalSheet>
  );
}
