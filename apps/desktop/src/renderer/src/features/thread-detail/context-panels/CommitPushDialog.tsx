import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  CommitAndPushThreadResponse,
  ThreadCommitPushPlan,
  ThreadGitActionTarget,
} from "@pwragent/shared/contracts/thread-git-actions";
import { PendingSpinner } from "../../../components/PendingSpinner";
import { Select } from "../../../components/Select";
import type { DesktopApi } from "../../../lib/desktop-api";
import { useModalDialog } from "../../../lib/useModalDialog";

export type CommitPushApi = Required<Pick<
  DesktopApi,
  "readThreadCommitPushPlan" | "draftThreadCommitMessage" | "commitAndPushThread"
>>;

type PlanState =
  | { kind: "loading" }
  | { kind: "ready"; plan: ThreadCommitPushPlan }
  | { kind: "error"; message: string };

type DraftState = "idle" | "drafting" | "failed";

function files(count: number): string {
  return count === 1 ? "1 changed file" : `${count} changed files`;
}

function commits(count: number): string {
  return count === 1 ? "1 commit" : `${count} commits`;
}

/**
 * Details › Folders & git › Commit & push. Stages every change in the
 * thread's checkout, commits it with a message the Commit messages helper
 * drafts and the operator edits, and pushes the branch to its own name on
 * the remote picked here. The push is never forced. A repository with no
 * remote offers no push.
 */
export function CommitPushDialog(props: {
  api: CommitPushApi;
  target: ThreadGitActionTarget;
  /** A turn is running: the owner refuses until it ends. */
  turnActive: boolean;
  onClose: () => void;
  onDone: (result: Extract<CommitAndPushThreadResponse, { ok: true }>) => void;
}) {
  const { api, target } = props;
  const { backend, threadId } = target;
  // A peer's thread names its owner, which reads, drafts and pushes there.
  const ownerInstanceId = target.federationTarget?.scope === "remote" ? target.federationTarget.instanceId : undefined;
  const requestTarget = useMemo<ThreadGitActionTarget>(() => ({
    backend,
    threadId,
    ...(ownerInstanceId ? { federationTarget: { scope: "remote", instanceId: ownerInstanceId } } : {}),
  }), [backend, ownerInstanceId, threadId]);
  const titleId = useId();
  const remoteId = useId();
  const messageId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [planState, setPlanState] = useState<PlanState>({ kind: "loading" });
  const [remote, setRemote] = useState<string>();
  const [message, setMessage] = useState("");
  const [draft, setDraft] = useState<DraftState>("idle");
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string>();
  // A draft that lands after the operator typed must not replace their text.
  const editedRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => () => { mountedRef.current = false; }, []);
  // Read through a ref: the rail re-renders on every streamed delta, and a
  // caller that passes a fresh `api` object must not re-read the checkout or
  // ask the helper model for another draft each time.
  const apiRef = useRef(api);
  useLayoutEffect(() => { apiRef.current = api; });
  const dialogRef = useModalDialog({
    initialFocus: cancelRef,
    onClose: () => {
      if (!running) props.onClose();
    },
  });

  const requestDraft = useCallback((): void => {
    setDraft("drafting");
    void apiRef.current.draftThreadCommitMessage(requestTarget).then((result) => {
      if (!mountedRef.current) return;
      if (!result.ok) {
        setDraft("failed");
        return;
      }
      setDraft("idle");
      if (!editedRef.current) setMessage(result.message);
    }, () => {
      if (mountedRef.current) setDraft("failed");
    });
  }, [requestTarget]);

  // One read per opening; a draft only when there is something to describe.
  useEffect(() => {
    let current = true;
    void apiRef.current.readThreadCommitPushPlan(requestTarget).then((result) => {
      if (!current) return;
      if (!result.ok) {
        setPlanState({ kind: "error", message: result.message });
        return;
      }
      const { ok: _ok, ...plan } = result;
      setPlanState({ kind: "ready", plan });
      setRemote(plan.defaultRemote);
      if (plan.changedFiles > 0 && plan.conflictedFiles === 0) requestDraft();
    }, (reason: unknown) => {
      if (current) setPlanState({ kind: "error", message: reason instanceof Error ? reason.message : String(reason) });
    });
    return () => { current = false; };
  }, [requestDraft, requestTarget]);

  const plan = planState.kind === "ready" ? planState.plan : undefined;
  const chosen = plan?.remotes.find((entry) => entry.name === remote);
  const commitsChanges = (plan?.changedFiles ?? 0) > 0;
  const conflicted = (plan?.conflictedFiles ?? 0) > 0;
  const hasWork = commitsChanges || (chosen?.unpushedCommits ?? 0) > 0;
  const runnable = Boolean(plan?.branch && chosen && hasWork && !conflicted);
  const blocked = props.turnActive || (commitsChanges && !message.trim());
  const onDefaultBranch = Boolean(plan?.branch && plan.branch === plan.defaultBranch);

  const submit = (): void => {
    if (running || blocked || !runnable || !chosen) return;
    setRunning(true);
    setError(undefined);
    void apiRef.current.commitAndPushThread({ ...requestTarget, message, remote: chosen.name }).then((result) => {
      if (!mountedRef.current) return;
      setRunning(false);
      if (result.ok) {
        props.onDone(result);
        props.onClose();
        return;
      }
      setError(result.message);
    }, (reason: unknown) => {
      if (!mountedRef.current) return;
      setRunning(false);
      setError(reason instanceof Error ? reason.message : String(reason));
    });
  };

  const summary = !plan ? undefined
    : !plan.branch ? "This checkout is not on a branch. Switch to a branch first."
      : conflicted
        ? `${plan.conflictedFiles === 1 ? "1 file on" : `${plan.conflictedFiles} files on`} ${plan.branch} ${plan.conflictedFiles === 1 ? "has" : "have"} unresolved merge conflicts. Resolve them, then commit.`
      : commitsChanges ? `${files(plan.changedFiles)} on ${plan.branch}.`
        : chosen && chosen.unpushedCommits > 0
          ? `Nothing to commit. ${commits(chosen.unpushedCommits)} on ${plan.branch} to push.`
          : `Nothing to commit, and ${chosen?.name ?? "the remote"} has every commit on ${plan.branch}.`;

  return (
    <div
      className="pr-detach-warning-modal"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !running) props.onClose();
      }}
    >
      <div
        ref={dialogRef}
        aria-busy={running}
        aria-labelledby={titleId}
        aria-modal="true"
        className="pr-detach-warning-dialog pr-merge-dialog commit-push-dialog"
        role="dialog"
      >
        <h2 id={titleId}>{commitsChanges || !plan ? "Commit & push" : "Push"}</h2>
        {planState.kind === "loading" ? (
          <p role="status">Reading this checkout…</p>
        ) : planState.kind === "error" ? (
          <p className="commit-push-dialog__error" role="alert">{planState.message}</p>
        ) : (
          <p className="pr-merge-dialog__context">{summary}</p>
        )}
        {plan?.branch && plan.remotes.length === 0 ? (
          <p role="status">
            This repository has no remote to push to. Add one with <code>git remote add</code>, then come back.
          </p>
        ) : null}
        {plan?.branch && plan.remotes.length > 0 ? (
          <div className="pr-merge-dialog__field">
            <span id={remoteId} className="pr-merge-dialog__label">Push to</span>
            <Select
              aria-labelledby={remoteId}
              className="settings-select"
              disabled={running}
              value={remote ?? ""}
              onChange={setRemote}
              options={plan.remotes.map((entry) => ({
                value: entry.name,
                label: `${entry.name}/${plan.branch}`,
                description: [
                  entry.url,
                  entry.unpushedCommits > 0 ? `${commits(entry.unpushedCommits)} not there yet` : "up to date",
                ].filter(Boolean).join(" · "),
              }))}
            />
          </div>
        ) : null}
        {onDefaultBranch && runnable ? (
          <p className="pr-merge-dialog__warning">
            {plan!.branch} is the default branch. This pushes straight to {chosen!.name}/{plan!.branch}, with no pull request.
          </p>
        ) : null}
        {plan?.branch && commitsChanges && !conflicted && plan.remotes.length > 0 ? (
          <div className="pr-merge-dialog__field">
            <span className="commit-push-dialog__label-row">
              <label htmlFor={messageId} className="pr-merge-dialog__label">Commit message</label>
              {draft === "drafting" ? (
                <span className="pr-merge-dialog__running" role="status">
                  <PendingSpinner pairing="paired" size="sm" />
                  Drafting…
                </span>
              ) : (
                <button
                  type="button"
                  className="commit-push-dialog__redraft"
                  disabled={running}
                  onClick={() => {
                    editedRef.current = false;
                    requestDraft();
                  }}
                >
                  {draft === "failed" ? "Try drafting again" : "Draft again"}
                </button>
              )}
            </span>
            <textarea
              id={messageId}
              className="settings-input settings-input--multiline commit-push-dialog__message"
              disabled={running}
              placeholder={draft === "drafting" ? "" : "Describe the change"}
              rows={6}
              spellCheck
              value={message}
              onChange={(event) => {
                editedRef.current = true;
                setMessage(event.currentTarget.value);
              }}
            />
            {draft === "failed" ? (
              <small className="commit-push-dialog__hint">No draft this time. Write the message here.</small>
            ) : null}
          </div>
        ) : null}
        {props.turnActive && runnable ? (
          <p className="pr-merge-dialog__warning">Commit &amp; push is available when the current turn finishes.</p>
        ) : null}
        {error ? <p className="commit-push-dialog__error" role="alert">{error}</p> : null}
        <div className="pr-detach-warning-dialog__actions">
          {running ? (
            <span className="pr-merge-dialog__running" role="status">
              <PendingSpinner pairing="paired" size="sm" />
              {commitsChanges ? "Committing and pushing…" : "Pushing…"}
            </span>
          ) : null}
          {/* Never disabled: a disabled control drops focus out of the dialog. */}
          <button ref={cancelRef} type="button" onClick={() => { if (!running) props.onClose(); }}>
            {runnable ? "Cancel" : "Close"}
          </button>
          {runnable ? (
            <button
              className="pr-merge-dialog__confirm"
              type="button"
              aria-disabled={running || blocked}
              onClick={submit}
            >
              {commitsChanges ? "Commit & push" : "Push"}
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
