import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import type { AppServerThreadPlanEntry } from "@pwragent/shared/contracts/normalized-app-server";
import type {
  DesktopApplicationsSnapshot,
  MarkdownFileViewerContext,
} from "@pwragent/shared/contracts/settings";
import type { SavePlanToWorkspaceResponse } from "../../../../shared/plan-workspace-save";
import { copyText } from "../../lib/copy-text";
import type { DesktopApi } from "../../lib/desktop-api";
import type { ThreadLinkSource } from "../../lib/thread-links";
import type { PlanFeedbackDrafts, PlanReviewState } from "./plan-review";
import { ThreadMarkdown } from "./ThreadMarkdown";
import { TranscriptTime } from "./TranscriptTime";

/** The decision controls a proposed plan carries. */
export type TranscriptPlanReview = {
  state: PlanReviewState;
  /** The plan answers Grok's request to leave plan mode. */
  agent?: "grok";
  /** An answer is on its way; the controls wait for it. */
  busy?: boolean;
  /** Resolves false when the reply was not sent, so the card stays open. */
  onApprove?: () => Promise<boolean | void>;
  onRequestChanges?: (feedback: string) => Promise<boolean | void>;
};

type TranscriptPlanProps = {
  applications?: DesktopApplicationsSnapshot;
  desktopApi?: Pick<
    DesktopApi,
    "openApplication" | "openMarkdownFileViewer" | "readMarkdownFile"
  > & Partial<Pick<DesktopApi, "copyText">>;
  directoryPaths?: readonly string[];
  entry: AppServerThreadPlanEntry;
  fileViewerContext?: MarkdownFileViewerContext;
  review?: TranscriptPlanReview;
  /** Saves the plan into the thread's working folder; absent for a peer's thread. */
  onSave?: (markdown: string) => Promise<SavePlanToWorkspaceResponse>;
  /** False hides Copy and Save, as for a request that carried no plan. */
  tools?: boolean;
  /** Keeps an unsent Request changes note when the row unmounts. */
  feedbackDrafts?: PlanFeedbackDrafts;
  threadLinkSource?: ThreadLinkSource;
};

const COPIED_RESET_MS = 1600;

function formatPlanSummary(completedCount: number, totalCount: number): string {
  const taskLabel = totalCount === 1 ? "task" : "tasks";
  return `${completedCount} out of ${totalCount} ${taskLabel} completed`;
}

function formatStepStatus(status: AppServerThreadPlanEntry["steps"][number]["status"]): string {
  if (status === "in_progress") {
    return "In progress";
  }
  return status[0].toUpperCase() + status.slice(1);
}

const STATE_LABELS: Partial<Record<PlanReviewState, string>> = {
  pending: "Awaiting your review",
  approved: "Approved",
  "changes-requested": "Changes requested",
};

type CardStatus = { text: string; error?: boolean };

export function TranscriptPlan(props: TranscriptPlanProps) {
  const completedCount = props.entry.steps.filter(
    (step) => step.status === "completed"
  ).length;
  const markdown = props.entry.markdown?.trim() ?? "";
  // A proposal (markdown) can be copied, saved and reviewed; a checklist of
  // progress cannot.
  const isProposal = markdown.length > 0;
  const review = isProposal ? props.review : undefined;
  const onApprove = review?.onApprove;
  const onRequestChanges = review?.onRequestChanges;
  const pending = review?.state === "pending" && Boolean(onApprove && onRequestChanges);
  const stateLabel = review ? STATE_LABELS[review.state] : undefined;
  const grok = review?.agent === "grok";

  const [copied, setCopied] = useState(false);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<CardStatus>();
  const planId = props.entry.id;
  const feedbackDrafts = props.feedbackDrafts;
  const [editing, setEditing] = useState(() => feedbackDrafts?.read(planId)?.editing ?? false);
  const [feedback, setFeedback] = useState(() => feedbackDrafts?.read(planId)?.text ?? "");
  const [sending, setSending] = useState<"approve" | "changes">();
  const busy = Boolean(sending) || Boolean(review?.busy);
  const feedbackId = useId();
  const feedbackRef = useRef<HTMLTextAreaElement>(null);
  const requestChangesRef = useRef<HTMLButtonElement>(null);
  const focusAfterEdit = useRef<"input" | "button" | undefined>(undefined);

  // A transcript row unmounts when windowed out; the note waits for it.
  useEffect(() => {
    feedbackDrafts?.write(planId, editing || feedback ? { editing, text: feedback } : undefined);
  }, [feedbackDrafts, planId, editing, feedback]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), COPIED_RESET_MS);
    return () => window.clearTimeout(timer);
  }, [copied]);

  useEffect(() => {
    const target = focusAfterEdit.current;
    focusAfterEdit.current = undefined;
    if (target === "input") feedbackRef.current?.focus();
    if (target === "button") requestChangesRef.current?.focus();
  }, [editing]);

  const copyPlan = (): void => {
    void copyText(markdown, props.desktopApi).then(
      () => setCopied(true),
      () => setStatus({ text: "Could not copy the plan.", error: true }),
    );
  };

  const savePlan = async (): Promise<void> => {
    if (!props.onSave || saving) return;
    setSaving(true);
    try {
      const result = await props.onSave(markdown);
      setStatus(result.ok
        ? { text: `Saved to ${result.relativePath}` }
        : { text: result.error, error: true });
    } catch (error) {
      setStatus({ text: error instanceof Error ? error.message : "Could not save the plan.", error: true });
    } finally {
      setSaving(false);
    }
  };

  const decide = async (
    kind: "approve" | "changes",
    send: () => Promise<boolean | void>,
  ): Promise<void> => {
    if (busy) return;
    setSending(kind);
    setStatus(undefined);
    try {
      const accepted = await send();
      if (accepted === false) {
        setStatus({ text: "The reply was not sent. Try again when the thread is ready.", error: true });
        return;
      }
      if (kind === "changes") {
        setEditing(false);
        setFeedback("");
      }
    } catch (error) {
      setStatus({ text: error instanceof Error ? error.message : "The reply was not sent.", error: true });
    } finally {
      setSending(undefined);
    }
  };

  const sendChanges = (): void => {
    const text = feedback.trim();
    if (!text || !onRequestChanges) return;
    void decide("changes", () => onRequestChanges(text));
  };

  const onFeedbackSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    sendChanges();
  };

  const onFeedbackKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      sendChanges();
    }
  };

  const className = [
    "transcript-plan",
    pending ? "transcript-plan--pending" : undefined,
  ].filter(Boolean).join(" ");

  return (
    <aside
      className={className}
      role="group"
      aria-label={isProposal ? "Proposed plan" : "Task plan"}
      data-review-state={review?.state}
    >
      <header className="transcript-plan__header">
        <div className="transcript-plan__copy">
          {review && stateLabel ? (
            <p className={`transcript-plan__state transcript-plan__state--${review.state}`}>
              {stateLabel}
            </p>
          ) : null}
          <p className="transcript-plan__summary">
            {props.entry.steps.length > 0
              ? formatPlanSummary(completedCount, props.entry.steps.length)
              : isProposal
                ? grok ? "Grok's plan" : "Proposed plan"
                : "Plan update"}
          </p>
          {props.entry.explanation ? (
            <p className="transcript-plan__explanation">{props.entry.explanation}</p>
          ) : null}
        </div>
        {isProposal && props.tools !== false ? (
          <div className="transcript-plan__aside">
            <button
              className="button button--ghost transcript-plan__tool"
              type="button"
              onClick={copyPlan}
            >
              {copied ? "Copied" : "Copy"}
            </button>
            {props.onSave ? (
              <button
                className="button button--ghost transcript-plan__tool"
                type="button"
                disabled={saving}
                onClick={() => {
                  void savePlan();
                }}
              >
                {saving ? "Saving…" : "Save to workspace"}
              </button>
            ) : null}
            {props.entry.createdAt ? (
              <TranscriptTime className="transcript-message__time" timestamp={props.entry.createdAt} />
            ) : null}
          </div>
        ) : props.entry.createdAt ? (
          <TranscriptTime className="transcript-message__time" timestamp={props.entry.createdAt} />
        ) : null}
      </header>

      {props.entry.steps.length > 0 ? (
        <ol className="transcript-plan__steps">
          {props.entry.steps.map((step, index) => (
            <li key={`${step.status}:${step.step}:${index}`} className="transcript-plan__step">
              <span
                className={`transcript-plan__step-status transcript-plan__step-status--${step.status}`}
                aria-hidden="true"
              />
              <span className="transcript-plan__step-index">{index + 1}.</span>
              <span className="transcript-plan__step-text">{step.step}</span>
              <span className="transcript-plan__step-label">
                {formatStepStatus(step.status)}
              </span>
            </li>
          ))}
        </ol>
      ) : null}

      {props.entry.markdown ? (
        <ThreadMarkdown
          applications={props.applications}
          className="transcript-plan__markdown"
          desktopApi={props.desktopApi}
          directoryPaths={props.directoryPaths}
          fileViewerContext={props.fileViewerContext}
          text={props.entry.markdown}
          threadLinkSource={props.threadLinkSource}
        />
      ) : null}

      {status ? (
        <p
          className={`transcript-plan__status${status.error ? " transcript-plan__status--error" : ""}`}
          role="status"
        >
          {status.text}
        </p>
      ) : null}

      {pending && editing ? (
        <form className="transcript-plan__decision transcript-plan__feedback" onSubmit={onFeedbackSubmit}>
          <label className="transcript-plan__feedback-label" htmlFor={feedbackId}>
            What should change?
          </label>
          <textarea
            ref={feedbackRef}
            className="transcript-plan__feedback-input"
            id={feedbackId}
            rows={3}
            placeholder="Describe what the plan should do differently"
            value={feedback}
            disabled={busy}
            onChange={(event) => setFeedback(event.target.value)}
            onKeyDown={onFeedbackKeyDown}
          />
          <div className="transcript-plan__actions">
            <button
              className="button button--primary"
              type="submit"
              disabled={busy || !feedback.trim()}
            >
              {sending === "changes" ? "Sending…" : "Send changes"}
            </button>
            <button
              className="button button--ghost"
              type="button"
              disabled={busy}
              onClick={() => {
                focusAfterEdit.current = "button";
                setEditing(false);
              }}
            >
              Cancel
            </button>
          </div>
          <p className="transcript-plan__hint">
            {grok
              ? "Grok gets your notes and keeps planning."
              : "Your notes go back in Plan mode, so the agent revises the plan before changing anything."}
          </p>
        </form>
      ) : pending ? (
        <div className="transcript-plan__decision">
          <div className="transcript-plan__actions">
            <button
              className="button button--primary"
              type="button"
              disabled={busy}
              onClick={() => {
                if (onApprove) void decide("approve", onApprove);
              }}
            >
              {sending === "approve" ? "Approving…" : "Approve"}
            </button>
            <button
              ref={requestChangesRef}
              className="button button--secondary"
              type="button"
              disabled={busy}
              onClick={() => {
                focusAfterEdit.current = "input";
                setEditing(true);
              }}
            >
              Request changes
            </button>
          </div>
          <p className="transcript-plan__hint">
            {grok
              ? "Grok is waiting. Approve lets it leave plan mode and start the work."
              : "Approve starts a turn that implements this plan."}
          </p>
        </div>
      ) : null}
    </aside>
  );
}
