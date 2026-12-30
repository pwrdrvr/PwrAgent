import { isDreamingBuilderKey } from "./dreaming-builder";
import { mergeHoldingDependencies, useThreadDependencyList } from "../thread-dependencies/useThreadDependencyList";
import { conditionName } from "../thread-dependencies/dependency-labels";
import { getDesktopApi } from "../../lib/desktop-api";
import { TodoDispatchFacts, useTodoDispatchTarget } from "./TodoDispatchFacts";
import { TodoPullRequestChip, useTodoLivePullRequest } from "./TodoPullRequestChip";
import { todoDispatchPickKey, useTodoDispatchContext, type TodoDispatchChoices } from "./TodoDispatchProvider";
import {
  Fragment,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentType,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type Ref,
} from "react";
import type { PrMergeQueueStatus } from "@pwragent/shared/contracts/navigation";
import {
  describeInitialContinueAfterCondition,
  type ResolvedInitialThreadContinueAfter,
} from "@pwragent/shared/contracts/thread-dependencies";
import type { ThreadReviewItem } from "@pwragent/shared/contracts/thread-reviews";
import type {
  ThreadTodo,
  ThreadTodoCiApproval,
  ThreadTodoItem,
  ThreadTodoKind,
  ThreadTodoMergeMethod,
  ThreadTodoMergeMethodPreferences,
  ThreadTodoModelSettings,
  ThreadTodoResolution,
} from "@pwragent/shared/contracts/thread-todos";
import { pullRequestMergeMethods } from "@pwragent/shared/pull-request-merge-offer";
import { resolveLifecycleState } from "@pwragent/shared/pull-request-rollup";
import {
  describeMergeQueueRemoval,
  describeMergeQueueState,
  isMergeQueueActive,
  mergeQueueNoun,
} from "@pwragent/shared/pr-merge-queue";
import {
  resolveThreadTodoMergeMethod,
  THREAD_TODO_MERGE_METHOD_LABELS,
  resolveThreadTodoModelSettings,
  threadTodoBlockingItems,
  threadTodoCiDeploymentReviewRequest,
  threadTodoItemNoun,
  threadTodoItemProgress,
  threadTodoOpenItems,
  threadTodoPrerequisites,
  threadTodoProjectIsChoosable,
  threadTodoSteps,
} from "@pwragent/shared/contracts/thread-todos";
import {
  ArrowUpIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  CloseIcon,
  CopyIcon,
  HandoffIcon,
  MergeIcon,
  MergeQueueIcon,
  ReviewIcon,
  type IconProps,
} from "../../icons";
import { copyText } from "../../lib/copy-text";
import { openExternalUrl } from "../../lib/open-external-url";
import { confirmCiApprovalText, threadTodoCiApprovals, threadTodoCiApprovalTitle } from "./thread-todo-ci-approval";
import { formatExecutionModeLabel } from "../../lib/execution-mode";
import {
  ChipContextMenu,
  type ChipContextMenuItem,
  type ChipContextMenuPosition,
} from "../chrome/ChipContextMenu";
import { TodoProjectPicker } from "./TodoProjectPicker";
import { TodoMessageDestination } from "./TodoMessageDestination";
import { ThreadMarkdown } from "../thread-detail/ThreadMarkdown";
import { TodoSplitButton, type TodoSplitMenuEntry } from "./TodoSplitButton";
import type {
  ThreadTodoDoHereOptions,
  ThreadTodoInstance,
  ThreadTodoLocalMachine,
  ThreadTodoProjectMenu,
  ThreadTodoResolveOptions,
  ThreadTodoRunOptions,
} from "./thread-todos-view";
import {
  ReviewAutoFixLine,
  SettledFindingLabel,
  orderReviewItems,
  useReviewAutoFix,
  useTrackedReview,
} from "./review-tracking";
import {
  autoFixReviewFindingsPrompt,
  fixReviewFindingsPrompt,
} from "../../../../shared/review-fix-prompts";
import {
  copyTodoMarkdown,
  threadTodoMarkdown,
  threadTodoStepsMarkdown,
  threadTodosMarkdown,
} from "./thread-todo-copy";
import { PendingSpinner } from "../../components/PendingSpinner";
import { useTodoSendingHere } from "./sending-here-todos";
import { reviewCouldNotRunReasonLabel } from "@pwragent/shared/review-output";

const KIND_ICONS: Record<ThreadTodoKind, ComponentType<IconProps> | undefined> = {
  reminder: undefined,
  review: ReviewIcon,
  merge: MergeIcon,
  handoff: HandoffIcon,
};


const COPIED_MS = 1_500;

/** Steps a resting card shows; the toggle opens the rest. */
const RESTING_STEP_ROWS = 3;

export type ThreadTodoCardHandlers = {
  /** Merge or start-thread, in the main process. */
  onRun: (todo: ThreadTodo, options?: ThreadTodoRunOptions) => void;
  /**
   * Opens the composer's `/review` flow; the card resolves once it starts,
   * with `options` as the card's open-steps answer.
   */
  onStartReview?: (todo: ThreadTodo, options?: ThreadTodoResolveOptions) => void;
  /** Which card's review the composer is setting up, and how to show it. */
  reviewSetup?: ThreadTodoReviewSetup;
  onResolve: (
    todo: ThreadTodo,
    status: "done" | "dismissed",
    resolution?: ThreadTodoResolution,
    options?: ThreadTodoResolveOptions,
  ) => void;
  /**
   * Sends a handoff's prompt, or the review card's `prompt`, to the card's
   * own thread as a reply. Only the thread on screen can take one, so other
   * surfaces leave it out.
   */
  onDoHere?: (
    todo: ThreadTodo,
    options?: ThreadTodoDoHereOptions,
  ) => void | Promise<unknown>;
  /** Ticks or unticks one step. */
  onSetItemChecked: (todo: ThreadTodo, item: ThreadTodoItem, checked: boolean) => void;
  /** Shows a review card's review in its thread's transcript. */
  onShowReview?: (todo: ThreadTodo) => void;
  /**
   * Approves a CI approval card's GitHub deployment gate on the card's
   * owner. Absent, the card offers Review on GitHub alone.
   */
  onReviewCiDeployment?: (todo: ThreadTodo, approval: ThreadTodoCiApproval) => void;
};

/**
 * The to-do card whose Start review opened the composer's review panel.
 * That card waits on the panel rather than opening it a second time; Cancel
 * in the panel clears `todoId`. Where its Start review was, the card offers
 * the panel's Start review (`start`) while that button is enabled and on
 * screen, so a second click in the same spot starts the review as set up,
 * and Show otherwise.
 */
export type ThreadTodoReviewSetup = {
  todoId?: string;
  /** Runs the panel's Start review; its label is the panel's. */
  start?: { label: string; run: () => void };
  onShow: (todo: ThreadTodo) => void;
  /**
   * Cards whose review waits in a thread's queue. Each says its review is
   * queued until it starts, rather than offering Start review again.
   */
  queuedTodoIds?: ReadonlySet<string>;
};

export type ThreadTodoCardProps = ThreadTodoCardHandlers & {
  cardRef?: Ref<HTMLElement>;
  todo: ThreadTodo;
  running: boolean;
  /** The owning thread has an active turn; another repair must wait. */
  threadRunning?: boolean;
  mergeMethods?: ThreadTodoMergeMethodPreferences;
  instances?: ThreadTodoInstance[];
  /** This window's own machine, which a peer's card can start on. */
  localMachine?: ThreadTodoLocalMachine;
  /** Changes the project the card's action runs in. */
  projectMenu?: ThreadTodoProjectMenu;
  pager?: {
    position: number;
    total: number;
    onPrevious: () => void;
    onNext: () => void;
  };
  onCollapse?: () => void;
  /**
   * The cards shown with this one, in order: the right-click menu offers to
   * copy them all when there is more than one.
   */
  copyAllTodos?: readonly ThreadTodo[];
  now?: number;
};

type MergeConfirmation = {
  method: ThreadTodoMergeMethod;
  /** A pick from the menu, remembered for the card's project. */
  remember: boolean;
};

/** Something that would complete the card while steps are still open. */
type OpenStepsConfirmation = {
  /** "Mark done anyway?" */
  question: string;
  /** The confirming button: what goes ahead. */
  label: string;
  startNewThread?: boolean;
  /** Handler that must stay present for this confirmation to remain valid. */
  requiresHandler?: "do_here" | "start_review";
  proceed: () => void;
};

/**
 * One to-do. Its anatomy is the notice toast's: the title row carries the
 * kind glyph, age and the icon tools; the pager leads the footer and the
 * card's own action trails it, the way out last.
 *
 * A card with steps is done when every blocking step is checked
 * (threadTodoBlockingItems). Checking the last step never resolves the card
 * by itself: Done, or the card's action, stays the operator's click.
 * Anything that would complete the card while blocking steps are open asks
 * first ("2 steps still open"), and only a confirmed click sends
 * `allowOpenItems`. Dismiss never asks.
 *
 * A start_thread card's plain steps are the new thread's plan, so only its
 * prerequisites ask; the steps go along with the thread.
 */
export function ThreadTodoCard(props: ThreadTodoCardProps) {
  return props.todo.reviewId ? <TrackedReviewCard {...props} /> : <ActionThreadTodoCard {...props} />;
}

/** Rows a review card shows before "Show N more". */
const REVIEW_CARD_ROWS = 4;

/**
 * A finding's priority and title; the title's tooltip shows it unclipped.
 * A review that ranks nothing has no priority column at all.
 */
function ReviewTodoFindingLabel(props: { item: ThreadReviewItem; ranked: boolean }) {
  const { item } = props;
  const priority = typeof item.priority === "number" && item.priority >= 0 && item.priority <= 3
    ? item.priority
    : undefined;
  return (
    <>
      {props.ranked ? (
        <span
          className={`review-todo__priority${priority === undefined ? "" : ` review-todo__priority--p${priority}`}`}
        >
          {priority === undefined ? "–" : `P${priority}`}
        </span>
      ) : null}
      <span className="review-todo__finding-title tooltip-target" data-tooltip={item.title}>
        {item.title}
      </span>
    </>
  );
}

/**
 * A completed review still waiting on its findings, one row per finding.
 * A row carries no mark at rest, so nothing on it reads as a step's
 * checkbox; its chips appear on hover or focus. Auto-fix sends every open
 * finding to the agent in this thread, which decides what to fix; the menu's
 * Fix all asks for every one. A selection sends only the selected findings.
 */
function TrackedReviewCard(props: ThreadTodoCardProps) {
  const { todo } = props;
  const tracking = useTrackedReview(todo, { id: todo.reviewId });
  const autoFix = useReviewAutoFix(todo);
  const autoFixRun = todo.reviewId ? autoFix.status?.runs[todo.reviewId] : undefined;
  // A fix sent from this card answers the failure it was showing. The owner
  // drops the failure once a finding is settled; until then it stays hidden
  // here. Matched by the failure's own time, so no clocks are compared.
  const [answeredFailureAt, setAnsweredFailureAt] = useState<number>();
  const [expanded, setExpanded] = useState(false);
  // One hand-off per click: a second click before the send settles would
  // queue the same reply again.
  const [sendingFromCard, setSending] = useState(false);
  const sendingRef = useRef(false);
  // Still true after the operator leaves the thread and comes back mid-send.
  const sendingHere = useTodoSendingHere(todo.id);
  const sending = sendingFromCard || sendingHere;
  const [sendError, setSendError] = useState<string>();
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const titleId = `thread-todo-title-${todo.id}`;
  const review = tracking.review;
  const items = review ? orderReviewItems(review.items) : [];
  const copying = useTodoCopy(todo, {
    markdown: () => threadTodoMarkdown(
      review ? { ...todo, detail: todo.detail ?? review.summary } : todo,
      items,
    ),
    copyAllTodos: props.copyAllTodos,
  });
  const openItems = items.filter((item) => item.status === "open");
  // A selection that has since settled no longer counts.
  const selectedItems = openItems.filter((item) => selected.has(item.id));
  const toggleSelected = (id: string) => setSelected((current) => {
    const next = new Set(current);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  const shown = expanded ? items : items.slice(0, REVIEW_CARD_ROWS);
  // A review whose reviewer ranks nothing shows no "–" placeholders.
  const ranked = items.some((item) => typeof item.priority === "number");
  const hidden = items.length - shown.length;
  const onDoHere = props.onDoHere;
  const busy = tracking.busy || sending;
  const working = props.running || props.threadRunning === true;
  const fixDisabled = busy || working;
  // Auto-fix lets this thread's agent decide each finding; Fix asks for all
  // of them to be fixed.
  const fix = onDoHere
    ? (findings: ThreadReviewItem[], mode: "auto-fix" | "fix" = "fix") => {
        if (sendingRef.current || fixDisabled) return;
        sendingRef.current = true;
        setSending(true);
        setSendError(undefined);
        void (async () => {
          try {
            const prompt = mode === "auto-fix"
              ? autoFixReviewFindingsPrompt(todo.title, findings, review?.context)
              : fixReviewFindingsPrompt(todo.title, findings, review?.context);
            const failureAt = autoFixRun?.phase === "failed" ? autoFixRun.at : undefined;
            const sent = await onDoHere(todo, { prompt, reviewFix: true });
            if (sent === false) {
              setSendError("The thread did not accept the repair request. Try again.");
              return;
            }
            if (failureAt !== undefined) setAnsweredFailureAt(failureAt);
            // Only what was sent leaves the selection; Fix now on one row
            // keeps the others the operator picked.
            setSelected((current) => {
              const next = new Set(current);
              for (const finding of findings) next.delete(finding.id);
              return next;
            });
          } catch (error) {
            setSendError(error instanceof Error ? error.message : String(error));
          } finally {
            sendingRef.current = false;
            setSending(false);
          }
        })();
      }
    : undefined;

  // Settled of total, the way a card with steps counts checked steps.
  const progress = items.length > 0
    ? { checked: items.length - openItems.length, total: items.length }
    : undefined;
  // The explanation is the transcript's to show; the card repeats it only
  // when there is no list to read instead. Until the review loads, the
  // card's own detail stands in, clamped the same way.
  const explanation = review
    ? items.length === 0 ? review.summary : undefined
    : todo.detail;

  const renderAction = () => {
    if (!review || review.status !== "open") return null;
    // A review that never ran has nothing to mark handled: run it again, or
    // dismiss it from the header. The new review replaces this card.
    if (review.couldNotRun) {
      if (!props.onStartReview) return null;
      const pullRequest = review.context?.pullRequest?.url;
      return (
        <button
          type="button"
          className="button button--primary thread-todo-card__button"
          disabled={busy || working}
          onClick={() => props.onStartReview?.({
            ...todo,
            action: { type: "start_review", ...(pullRequest ? { pullRequest } : {}) },
          })}
        >
          <ReviewIcon size={12} />
          Run again
        </button>
      );
    }
    if (openItems.length === 0) {
      return (
        <button
          type="button"
          className="button button--primary thread-todo-card__button"
          disabled={tracking.busy}
          onClick={() => void tracking.update({ status: "handled" })}
        >
          <CheckIcon size={12} />
          Mark handled
        </button>
      );
    }
    if (!fix) return null;
    if (sending || working) {
      return (
        <button
          type="button"
          className="button button--primary thread-todo-card__button"
          disabled
          aria-busy
        >
          <PendingSpinner pairing="paired" size="sm" />
          {sending ? "Sending…" : "Working…"}
        </button>
      );
    }
    // The label runs Auto-fix, unless the operator picked findings: a pick is
    // an explicit choice to fix those. The menu holds the other sends.
    const picked = selectedItems.length;
    const fixAll: TodoSplitMenuEntry = {
      kind: "item", id: "fix-all", label: `Fix all ${openItems.length}`,
      disabled: fixDisabled, onSelect: () => fix(openItems),
    };
    const entries: TodoSplitMenuEntry[] = picked > 0
      ? [
          { kind: "item", id: "fix-selected", label: `Fix ${picked} selected`, checked: true,
            disabled: fixDisabled, onSelect: () => fix(selectedItems) },
          { kind: "item", id: "auto-fix-selected", label: `Auto-fix ${picked} selected`,
            disabled: fixDisabled, onSelect: () => fix(selectedItems, "auto-fix") },
          fixAll,
        ]
      : [
          { kind: "item", id: "auto-fix", label: "Auto-fix", checked: true,
            disabled: fixDisabled, onSelect: () => fix(openItems, "auto-fix") },
          fixAll,
        ];
    return (
      <TodoSplitButton
        label={picked > 0 ? `Fix ${picked} selected` : "Auto-fix"}
        Icon={ArrowUpIcon}
        disabled={fixDisabled}
        menuLabel="Review fix options"
        entries={entries}
        onClick={() => (picked > 0 ? fix(selectedItems) : fix(openItems, "auto-fix"))}
      />
    );
  };

  return (
    <article
      className="thread-todo-card"
      data-kind={todo.kind}
      data-todo-id={todo.id}
      aria-labelledby={titleId}
      ref={props.cardRef}
      tabIndex={props.cardRef ? -1 : undefined}
      onMouseDown={copying.onMouseDown}
      onContextMenu={copying.onContextMenu}
    >
      <ThreadTodoCardHead
        todo={todo}
        titleId={titleId}
        copying={copying}
        onCollapse={props.onCollapse}
        onOpen={props.onShowReview ? () => props.onShowReview?.(todo) : undefined}
        openLabel="Show review in transcript"
        dismissLabel="Dismiss review"
        dismissDisabled={props.running}
        onDismiss={() => props.onResolve(todo, "dismissed")}
      />
      <ThreadTodoCardMeta todo={todo} now={props.now} progress={progress} />
      <div className="thread-todo-card__body">
        {review ? (
          <ReviewAutoFixLine
            run={autoFixRun?.phase === "failed" && autoFixRun.at === answeredFailureAt ? undefined : autoFixRun}
            openCount={review.status === "open" ? openItems.length : 0}
            nextStep={todo.reviewId ? autoFix.status?.nextSteps?.[todo.reviewId] : undefined}
          />
        ) : null}
        {review?.couldNotRun ? (
          <p className="review-todo__summary" data-status="could-not-run">
            <span className="review-todo__count">{reviewCouldNotRunReasonLabel(review.couldNotRun.reason)}</span>
          </p>
        ) : review && items.length === 0 ? (
          <p className="review-todo__summary">
            <span className="review-todo__count">No findings to settle</span>
          </p>
        ) : null}
        {explanation ? (
          <p className="review-todo__summary">
            <span className="review-todo__explanation">{explanation}</span>
          </p>
        ) : null}
        {shown.length > 0 && review ? (
          <ul
            className="review-todo__findings"
            aria-label="Findings"
            data-unranked={ranked ? undefined : "true"}
          >
            {shown.map((item) => {
              const isSelected = item.status === "open" && selected.has(item.id);
              // The card labels each finding by its own outcome.
              const settled = item.status === "open" ? undefined : item.status;
              return (
                <li
                  key={item.id}
                  className="review-todo__finding"
                  data-status={item.status}
                  data-selected={isSelected ? "true" : undefined}
                >
                  <ReviewTodoFindingLabel item={item} ranked={ranked} />
                  <span className="review-todo__state">
                    {isSelected ? "Selected" : null}
                    {settled ? <SettledFindingLabel status={settled} size={11} /> : null}
                  </span>
                  <span className="review-todo__chips">
                    {item.status === "open" ? (
                      <>
                        <button
                          type="button"
                          className="review-todo__chip"
                          aria-pressed={isSelected}
                          aria-label={`${isSelected ? "Selected" : "Select"} finding: ${item.title}`}
                          onClick={() => toggleSelected(item.id)}
                        >
                          {isSelected ? "Selected" : "Select"}
                        </button>
                        {fix ? (
                          <button
                            type="button"
                            className="review-todo__chip"
                            aria-label={`Fix now: ${item.title}`}
                            disabled={fixDisabled}
                            onClick={() => fix([item])}
                          >
                            Fix now
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="review-todo__chip"
                          aria-label={`Decline finding: ${item.title}`}
                          disabled={busy}
                          onClick={() => void tracking.update({ itemId: item.id, status: "declined" })}
                        >
                          Decline
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="review-todo__chip"
                        aria-label={`Reopen finding: ${item.title}`}
                        disabled={busy}
                        onClick={() => void tracking.update({ itemId: item.id, status: "open" })}
                      >
                        Reopen
                      </button>
                    )}
                  </span>
                </li>
              );
            })}
          </ul>
        ) : null}
        {hidden > 0 || expanded ? (
          <button
            type="button"
            className="review-todo__more"
            aria-expanded={expanded}
            onClick={() => setExpanded((current) => !current)}
          >
            {expanded ? "Show fewer" : `Show ${hidden} more`}
          </button>
        ) : null}
        {tracking.error ? (
          <p className="thread-todo-card__error" role="alert">{tracking.error}</p>
        ) : null}
        {sendError ? (
          <p className="thread-todo-card__error" role="alert">{sendError}</p>
        ) : null}
      </div>
      <div className="thread-todo-card__footer">
        {props.pager ? <ThreadTodoCardPager pager={props.pager} /> : null}
        <div className="thread-todo-card__actions">{renderAction()}</div>
      </div>
      {copying.menu}
    </article>
  );
}

/**
 * The title row every card shares: kind glyph, title, then the tools. The
 * counts sit on the row below, so the title keeps the width.
 */
function ThreadTodoCardHead(props: {
  todo: ThreadTodo;
  title?: string;
  titleId: string;
  copying: TodoCopying;
  onCollapse?: () => void;
  /** Makes the title a link to what the card stands for. */
  onOpen?: () => void;
  openLabel?: string;
  dismissLabel: string;
  dismissDisabled: boolean;
  onDismiss: () => void;
}) {
  const { todo, copying } = props;
  const title = props.title ?? todo.title;
  const KindIcon = KIND_ICONS[todo.kind];
  return (
    <div className="thread-todo-card__head">
      <span className="thread-todo-card__kind" aria-hidden="true">
        {KindIcon ? <KindIcon size={13} /> : <span className="thread-todo-card__ring" />}
      </span>
      <h3 id={props.titleId} className="thread-todo-card__title">
        {props.onOpen ? (
          <button
            type="button"
            className="thread-todo-card__title-link tooltip-target"
            data-tooltip={props.openLabel}
            aria-label={`${props.openLabel}: ${title}`}
            onClick={props.onOpen}
          >
            {title}
          </button>
        ) : title}
      </h3>
      <div className="thread-todo-card__tools">
        <button
          ref={copying.buttonRef}
          type="button"
          className="thread-todo-card__icon-button"
          aria-label={copying.copied ? "To-do copied" : "Copy to-do"}
          title={copying.copied ? "Copied" : "Copy to-do"}
          onClick={copying.copyCard}
        >
          {copying.copied ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
        </button>
        {props.onCollapse ? (
          <button
            type="button"
            className="thread-todo-card__icon-button"
            aria-label="Collapse to-dos"
            title="Collapse to-dos"
            onClick={props.onCollapse}
          >
            <ChevronUpIcon size={13} />
          </button>
        ) : null}
        <button
          type="button"
          className="thread-todo-card__icon-button"
          aria-label={props.dismissLabel}
          title="Dismiss"
          disabled={props.dismissDisabled}
          onClick={props.onDismiss}
        >
          <CloseIcon size={13} />
        </button>
      </div>
    </div>
  );
}

/**
 * The row under the title: the card's project on the left, its progress and
 * age on the right.
 */
function ThreadTodoCardMeta(props: {
  todo: ThreadTodo;
  now?: number;
  /** Checked steps of a card with a checklist. */
  progress?: { checked: number; total: number };
  project?: ReactNode;
}) {
  return (
    <div className="thread-todo-card__meta">
      {props.project}
      <span className="thread-todo-card__stats">
        {props.progress ? (
          <span className="thread-todo-card__progress">
            {props.progress.checked} of {props.progress.total}
          </span>
        ) : null}
        <span className="thread-todo-card__age">
          {formatTodoAge(props.todo.createdAt, props.now)}
        </span>
      </span>
    </div>
  );
}

function ThreadTodoCardPager(props: { pager: NonNullable<ThreadTodoCardProps["pager"]> }) {
  const { pager } = props;
  if (pager.total <= 1) return null;
  return (
    <nav className="thread-todo-card__pager" aria-label="To-do pages">
      <button
        type="button"
        className="thread-todo-card__icon-button"
        aria-label="Previous to-do"
        disabled={pager.position <= 1}
        onClick={pager.onPrevious}
      >
        <ChevronLeftIcon size={13} />
      </button>
      <span className="thread-todo-card__position">
        {pager.position}/{pager.total}
      </span>
      <button
        type="button"
        className="thread-todo-card__icon-button"
        aria-label="Next to-do"
        disabled={pager.position >= pager.total}
        onClick={pager.onNext}
      >
        <ChevronRightIcon size={13} />
      </button>
    </nav>
  );
}

function ActionThreadTodoCard(props: ThreadTodoCardProps) {
  const { todo } = props;
  const sendingHere = useTodoSendingHere(todo.id);
  const running = props.running || sendingHere;
  const ciApprovals = todo.action ? [] : threadTodoCiApprovals(todo);
  const ciTitle = threadTodoCiApprovalTitle(ciApprovals);
  const dispatch = useTodoDispatchContext();
  const [localMessageChoices, setLocalMessageChoices] = useState<TodoDispatchChoices>({});
  const messageChoices = dispatch.provided
    ? dispatch.choices.get(todoDispatchPickKey(todo)) ?? {} : localMessageChoices;
  const chooseMessage = (update: Partial<TodoDispatchChoices>) => {
    dispatch.choose(todo, (current) => ({ ...current, ...update }));
    setLocalMessageChoices((current) => ({ ...current, ...update }));
  };
  const action = todo.action;
  const dreamingBuilder = isDreamingBuilderKey(todo.key);
  const canStartFromMessage = !todo.federationTarget
    || props.instances?.some((instance) => instance.instanceId === todo.federationTarget?.instanceId && instance.startFromMessage) === true;
  const startNewThread = action?.type === "send_message" && messageChoices.dispatchMode === "new_thread";
  const startRequiresUpdate = startNewThread && !canStartFromMessage;
  const pinned = action?.type === "start_thread" && Boolean(action.directorDestination);
  const sendingMessage = action?.type === "send_message" && !startNewThread
    || action?.type === "start_thread" && !pinned && !dreamingBuilder && messageChoices.dispatchMode === "message";
  const startsThread = !sendingMessage && (action?.type === "start_thread" || startNewThread);
  const [localPick, setLocalPick] = useState<ThreadTodoModelSettings>();
  const selection = resolveThreadTodoModelSettings({
    thread: todo.dispatchDefaults?.thread ?? { backend: todo.backend },
    action: todo.action,
    lastDispatch: todo.dispatchDefaults?.lastDispatch,
    pick: dispatch.picks.get(todoDispatchPickKey(todo)) ?? localPick,
  });
  const pickModel = (settings: ThreadTodoModelSettings) => {
    dispatch.pick(todo, settings);
    setLocalPick(settings);
  };
  const target = useTodoDispatchTarget({
    todo,
    startNewThread: startNewThread && canStartFromMessage,
    ...(props.instances ? { instances: props.instances } : {}),
    ...(props.localMachine ? { localMachine: props.localMachine } : {}),
    ownerSelection: selection,
    pickOwnerModel: pickModel,
  });
  // The destination offers neither the card's access nor a fallback, or the
  // chosen machine cannot start this card (missing project or no provider):
  // hold Start until the operator fixes it or picks another machine.
  const missingBuilderAccess = dreamingBuilder && action?.type === "start_thread" && !action.executionMode;
  const dispatchBlocksStart = startsThread && (
    missingBuilderAccess || target.startBlockedReason !== undefined
    || target.access?.resolved.status === "refused"
    || target.access?.pending === true
  );
  const [confirmingMerge, setConfirmingMerge] = useState<MergeConfirmation>();
  const [confirmingApproval, setConfirmingApproval] = useState<ThreadTodoCiApproval>();
  const canApprove = (approval: ThreadTodoCiApproval): boolean =>
    props.onReviewCiDeployment !== undefined && threadTodoCiDeploymentReviewRequest(todo, approval) !== undefined;
  const [confirmingSteps, setConfirmingSteps] = useState<OpenStepsConfirmation>();
  const confirmCancelRef = useRef<HTMLButtonElement>(null);
  const actionsRef = useRef<HTMLDivElement>(null);
  const wasConfirmingRef = useRef(false);
  const confirmTextId = useId();
  const [promptExpanded, setPromptExpanded] = useState(false);
  const promptId = useId();
  const resting = useRestingCard(todo);
  const copying = useTodoCopy(todo, {
    markdown: () => threadTodoMarkdown(todo),
    copyAllTodos: props.copyAllTodos,
  });
  const [copied, setCopied] = useState(false);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(copiedTimerRef.current), []);
  const messageTarget = messageChoices.messageTarget ?? (action?.type === "send_message" ? action.target : undefined);
  // A request for the thread that raised the card can be sent as a reply.
  const targetsOwnThread = sendingMessage && messageTarget !== undefined
    && messageTarget.backend === todo.backend && messageTarget.threadId === todo.threadId
    && (!messageTarget.instanceId || messageTarget.instanceId === todo.federationTarget?.instanceId);
  const canSendMessage = !todo.federationTarget
    || props.instances?.some((instance) => instance.instanceId === todo.federationTarget?.instanceId && instance.messageTarget);
  // Continue After waits that hold this merge, from the owner's own merge
  // check: this thread's, and those on other threads with the PR attached.
  // Main refuses the merge either way; the card says why before it is tried.
  const mergeHolds = useThreadDependencyList(
    todo.backend, todo.threadId, todo.federationTarget, getDesktopApi(),
    action?.type === "merge_pull_request" && todo.status === "open",
    action?.type === "merge_pull_request" ? action.pullRequest : undefined,
  );
  const blockingMergeHolds = mergeHoldingDependencies(mergeHolds.data);
  // A base branch with a merge queue takes no direct merge: the card adds the
  // PR to the queue, with the queue's own method, and follows it there.
  const mergePullRequest = useTodoLivePullRequest(
    todo,
    action?.type === "merge_pull_request" && todo.status === "open" ? action.pullRequest : undefined,
  );
  const mergePrLifecycle = mergePullRequest ? resolveLifecycleState(mergePullRequest) : undefined;
  const mergePrTerminal = mergePrLifecycle === "merged" || mergePrLifecycle === "closed";
  const mergeQueue = mergePullRequest?.mergeQueue && mergePullRequest.mergeQueue.state !== "merged_by_queue"
    && !mergePrTerminal
    ? mergePullRequest.mergeQueue
    : undefined;
  const mergeHeld = blockingMergeHolds.length > 0;
  const mergeConfirmationUnavailable = mergeHeld || mergePrTerminal || mergePullRequest?.viewerCanMerge === false;
  useEffect(() => {
    if (mergeConfirmationUnavailable) setConfirmingMerge(undefined);
  }, [mergeConfirmationUnavailable]);
  const activeMergeConfirmation = mergeConfirmationUnavailable ? undefined : confirmingMerge;
  const titleId = `thread-todo-title-${todo.id}`;
  const prompt = action?.type === "start_thread" || action?.type === "send_message" ? action.prompt : undefined;
  const hasFacts = action?.type === "merge_pull_request" || action?.type === "add_forge_hands_off_rule";
  const runningLabel = ciTitle ? "Approving…"
    : sendingMessage || sendingHere ? "Sending…"
    : action?.type === "merge_pull_request"
      ? mergeQueue
        ? mergeQueue.kind === "merge_train" ? "Adding to merge train…" : "Adding to queue…"
        : "Merging…"
    : action?.type === "add_forge_hands_off_rule" ? "Adding rule…"
    : action?.type === "mark_dependency_done" ? "Releasing wait…"
    : "Starting…";
  const progress = threadTodoItemProgress(todo);
  const prerequisites = threadTodoPrerequisites(todo);
  const blocking = threadTodoBlockingItems(todo);
  const openSteps = blocking.length;
  const openStepsText = `${openSteps} ${threadTodoItemNoun(blocking)} still open.`;
  const confirmationHandlerWithdrawn =
    (confirmingSteps?.requiresHandler === "do_here" && !props.onDoHere)
    || (confirmingSteps?.requiresHandler === "start_review" && !props.onStartReview);
  // Ticking the last step while the question is up answers it: the card
  // goes back to its buttons instead of asking about "0 steps". Likewise,
  // locking the thread withdraws same-thread handlers so a stale confirmation
  // cannot invoke them.
  const stepsConfirmation = openSteps > 0 && !confirmationHandlerWithdrawn
    ? confirmingSteps
    : undefined;
  const confirmationRequiresUpdate = stepsConfirmation?.startNewThread === true && !canStartFromMessage;
  useEffect(() => {
    if (openSteps === 0 || confirmationHandlerWithdrawn) setConfirmingSteps(undefined);
  }, [openSteps, confirmationHandlerWithdrawn]);

  // The click that asked unmounts with the buttons it sat among, so focus
  // moves to Cancel; when the question goes away and took focus with it,
  // focus returns to the card's buttons rather than the document.
  useEffect(() => {
    if (stepsConfirmation) {
      wasConfirmingRef.current = true;
      confirmCancelRef.current?.focus();
    } else if (wasConfirmingRef.current) {
      wasConfirmingRef.current = false;
      if (!document.activeElement || document.activeElement === document.body) {
        // Prefer the primary action. The menu still works while a start is blocked.
        const primary = actionsRef.current?.querySelector<HTMLButtonElement>("button:not([aria-haspopup]):not(:disabled)");
        (primary ?? actionsRef.current?.querySelector<HTMLButtonElement>("button[aria-haspopup]"))?.focus();
      }
    }
  }, [stepsConfirmation]);

  /**
   * Runs `complete` now when no blocking step is open; otherwise asks first
   * and runs it with `allowOpenItems` once the operator confirms.
   */
  const completeCard = (
    confirmation: Omit<OpenStepsConfirmation, "proceed">,
    complete: (allowOpenItems: boolean) => void,
  ): void => {
    if (openSteps === 0) {
      // A start_thread card's open steps do not block here. A federation
      // peer on an older version blocks on every open step, so the
      // override goes along to a peer's card. A local card's owner applies
      // the same rule as this card, and still refuses a prerequisite added
      // since it rendered.
      complete(
        todo.federationTarget !== undefined && threadTodoOpenItems(todo).length > 0,
      );
      return;
    }
    setConfirmingSteps({ ...confirmation, proceed: () => complete(true) });
  };
  const markDone = (resolution?: ThreadTodoResolution): void =>
    completeCard(
      { question: "Mark it done anyway?", label: "Done anyway" },
      (allowOpenItems) => props.onResolve(todo, "done", resolution, resolveOptions(allowOpenItems)),
    );
  const runAction = (options?: ThreadTodoRunOptions): void =>
    completeCard(
      {
        question: sendingMessage ? "Send the request anyway?" : "Start the thread anyway?",
        label: sendingMessage ? "Send request" : "Start thread",
        startNewThread,
      },
      (allowOpenItems) => {
        if (missingBuilderAccess) return;
        if (sendingMessage && (!messageTarget || !canSendMessage)) return;
        // Freeze the attempted settings too: a failed start's Retry uses them
        // even if another card changes the thread's memory in the meantime.
        if (startsThread && target.onOwner) pickModel(selection.settings);
        props.onRun(todo, {
          ...(sendingMessage ? { messageTarget } : startsThread ? target.runOptions() : {}),
          ...(startNewThread ? { startNewThread: true } : {}),
          ...options,
          ...(allowOpenItems ? { allowOpenItems } : {}),
        });
      },
    );

  const copyPrompt = (): void => {
    if (!prompt) return;
    void copyTodoMarkdown(prompt).then(() => {
      clearTimeout(copiedTimerRef.current);
      setCopied(true);
      copiedTimerRef.current = setTimeout(() => setCopied(false), COPIED_MS);
    }).catch((error: unknown) => {
      console.warn("Copying the handoff prompt failed.", error);
    });
  };

  const renderAction = () => {
    if (stepsConfirmation) {
      return (
        <>
          <button
            ref={confirmCancelRef}
            type="button"
            className="button thread-todo-card__button thread-todo-card__button--quiet"
            aria-describedby={confirmTextId}
            onClick={() => setConfirmingSteps(undefined)}
          >
            Cancel
          </button>
          <button
            type="button"
            className="button button--primary thread-todo-card__button"
            aria-describedby={confirmTextId}
            disabled={confirmationRequiresUpdate}
            onClick={() => {
              const confirmation = stepsConfirmation;
              setConfirmingSteps(undefined);
              confirmation.proceed();
            }}
          >
            {stepsConfirmation.label}
          </button>
        </>
      );
    }
    if (running) {
      return (
        <span className="thread-todo-card__button thread-todo-card__button--busy" role="status">
          <PendingSpinner pairing="paired" size="sm" />
          {runningLabel}
        </span>
      );
    }
    const done = (
      <button
        type="button"
        className="button thread-todo-card__button thread-todo-card__button--quiet"
        onClick={() => markDone()}
      >
        {ciTitle ? "Mark done" : "Done"}
      </button>
    );
    switch (action?.type) {
      case undefined:
        if (ciTitle && confirmingApproval) {
          return (
            <>
              <button
                type="button"
                className="button thread-todo-card__button thread-todo-card__button--quiet"
                aria-describedby={confirmTextId}
                onClick={() => setConfirmingApproval(undefined)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="button button--primary thread-todo-card__button"
                aria-describedby={confirmTextId}
                onClick={() => {
                  const approval = confirmingApproval;
                  setConfirmingApproval(undefined);
                  props.onReviewCiDeployment?.(todo, approval);
                }}
              >
                <CheckIcon size={12} />
                Approve
              </button>
            </>
          );
        }
        if (ciTitle) return (
          <>
            {done}
            {ciApprovals.map((approval) => (
              <Fragment key={approval.url}>
                <button
                  type="button"
                  className={`button thread-todo-card__button${canApprove(approval) ? "" : " button--primary"}`}
                  onClick={() => openExternalUrl(approval.url)}
                >
                  {ciApprovals.length === 1 ? "Review on GitHub" : `Review run #${approval.runId} on GitHub`}
                </button>
                {canApprove(approval) ? (
                  <button
                    type="button"
                    className="button button--primary thread-todo-card__button"
                    onClick={() => setConfirmingApproval(approval)}
                  >
                    <CheckIcon size={12} />
                    {/* A refusal shows above; "Retry approval" would wrap the 340px footer. */}
                    {ciApprovals.length === 1 ? "Approve" : `Approve run #${approval.runId}`}
                  </button>
                ) : null}
              </Fragment>
            ))}
          </>
        );
        return (
          <button
            type="button"
            className="button thread-todo-card__button"
            onClick={() => markDone()}
          >
            <CheckIcon size={12} />
            Done
          </button>
        );
      case "start_review":
        if (props.reviewSetup?.todoId === todo.id) {
          const reviewSetup = props.reviewSetup;
          const start = reviewSetup.start;
          return (
            <>
              <span role="status" className="thread-todo-card__waiting">
                <span className="thread-todo-card__waiting-dot" aria-hidden="true" />
                <span className="thread-todo-card__waiting-text">
                  {start ? "Ready to start" : "Finish setup in the composer"}
                </span>
              </span>
              {done}
              {start ? (
                <button
                  type="button"
                  className="button button--primary thread-todo-card__button"
                  onClick={start.run}
                >
                  <ReviewIcon size={12} />
                  {start.label}
                </button>
              ) : (
                <button
                  type="button"
                  className="button thread-todo-card__button"
                  aria-label={`Show review setup for ${todo.title}`}
                  onClick={() => reviewSetup.onShow(todo)}
                >
                  <ChevronDownIcon size={12} />
                  Show
                </button>
              )}
            </>
          );
        }
        if (props.reviewSetup?.queuedTodoIds?.has(todo.id)) {
          return (
            <>
              <span role="status" className="thread-todo-card__waiting">
                <span className="thread-todo-card__waiting-dot" aria-hidden="true" />
                <span className="thread-todo-card__waiting-text">Review queued</span>
              </span>
              {done}
            </>
          );
        }
        return (
          <>
            {done}
            <button
              type="button"
              className="button button--primary thread-todo-card__button"
              disabled={!props.onStartReview}
              onClick={() => completeCard(
                { question: "Start the review anyway?", label: "Start review", requiresHandler: "start_review" },
                (allowOpenItems) => props.onStartReview?.(todo, resolveOptions(allowOpenItems)),
              )}
            >
              <ReviewIcon size={12} />
              Start review
            </button>
          </>
        );
      case "merge_pull_request": {
        if (mergePrTerminal) {
          return (
            <>
              {done}
              <span role="status" className="thread-todo-card__hint">
                {mergePrLifecycle === "merged" ? "Pull request already merged" : "Pull request closed"}
              </span>
            </>
          );
        }
        if (mergePullRequest?.viewerCanMerge === false) {
          return (
            <>
              {done}
              <span role="status" className="thread-todo-card__hint">
                No merge permission on this repository
              </span>
            </>
          );
        }
        // An owner that cannot answer still refuses a held merge itself.
        if (mergeHeld || (!mergeHolds.ready && !mergeHolds.error)) return <span role="status" className="thread-todo-card__hint">{mergeHeld
          ? `Merge waits for ${blockingMergeHolds.flatMap((dependency) => dependency.conditions.map(conditionName)).join("; ")}`
          : "Checking what merging waits for…"}</span>;
        if (activeMergeConfirmation) {
          return (
            <>
              <button
                type="button"
                className="button thread-todo-card__button thread-todo-card__button--quiet"
                aria-describedby={confirmTextId}
                onClick={() => setConfirmingMerge(undefined)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="button button--primary thread-todo-card__button"
                aria-describedby={confirmTextId}
                onClick={() => {
                  const confirmation = activeMergeConfirmation;
                  setConfirmingMerge(undefined);
                  // The confirmation text already says how many steps are
                  // open, so this one click is the override too.
                  props.onRun(todo, {
                    mergeMethod: confirmation.method,
                    ...(confirmation.remember ? { rememberMergeMethod: true } : {}),
                    ...(openSteps > 0 ? { allowOpenItems: true } : {}),
                  });
                }}
              >
                {mergeQueue ? <MergeQueueIcon size={12} /> : <MergeIcon size={12} />}
                {mergeQueue
                  ? mergeQueue.kind === "merge_train" ? "Add to merge train" : "Add to queue"
                  : THREAD_TODO_MERGE_METHOD_LABELS[activeMergeConfirmation.method].verb}
              </button>
            </>
          );
        }
        // The live PR knows which methods its repository allows; a pick it
        // refuses gives way to the first one it takes, as main's does.
        const offered = pullRequestMergeMethods(mergePullRequest ?? { url: action.pullRequest });
        const resolved = resolveThreadTodoMergeMethod(todo, props.mergeMethods);
        const method = offered.includes(resolved) ? resolved : offered[0] ?? resolved;
        if (mergeQueue) {
          // The queue's ruleset picks the method, so there is no method menu.
          const inQueue = isMergeQueueActive(mergeQueue);
          return (
            <>
              {done}
              <button
                type="button"
                className="button button--primary thread-todo-card__button"
                disabled={inQueue}
                onClick={() => setConfirmingMerge({ method, remember: false })}
              >
                <MergeQueueIcon size={12} />
                {inQueue ? `In ${mergeQueueNoun(mergeQueue.kind)}`
                  : todo.error ? "Retry"
                  : mergeQueue.state === "removed" ? `Add to ${mergeQueueNoun(mergeQueue.kind)} again`
                  : `Add to ${mergeQueueNoun(mergeQueue.kind)}`}
              </button>
            </>
          );
        }
        return (
          <>
            {done}
            <TodoSplitButton
              label={todo.error ? "Retry merge" : THREAD_TODO_MERGE_METHOD_LABELS[method].button}
              Icon={MergeIcon}
              menuLabel="Merge options"
              onClick={() => setConfirmingMerge({ method, remember: false })}
              entries={offered.map((option) => ({
                kind: "item",
                id: option,
                label: THREAD_TODO_MERGE_METHOD_LABELS[option].menu,
                checked: option === method,
                onSelect: () => setConfirmingMerge({ method: option, remember: true }),
              }))}
            />
          </>
        );
      }
      case "add_forge_hands_off_rule":
        return (
          <>
            {done}
            <button
              type="button"
              className="button button--primary thread-todo-card__button"
              onClick={() => completeCard(
                { question: "Add the rule anyway?", label: "Add rule" },
                (allowOpenItems) => props.onRun(todo, resolveOptions(allowOpenItems)),
              )}
            >
              {todo.error ? "Retry" : "Add rule"}
            </button>
          </>
        );
      case "mark_dependency_done":
        // It resumes the waiting thread without what was asked, so it is never
        // the primary action, and no quiet "Done" sits beside it. The
        // header's Dismiss hides the card.
        return (
          <button
            type="button"
            className="button button--secondary thread-todo-card__button"
            onClick={() => props.onRun(todo, resolveOptions(false))}
          >
            {todo.error ? "Retry" : "Release wait"}
          </button>
        );
      case "start_thread":
      case "send_message": {
        const entries: TodoSplitMenuEntry[] = [];
        if (!pinned && !dreamingBuilder && todo.ownerKind !== "project" && canSendMessage && dispatch.api?.getNavigationQueryPage) {
          entries.push({
            kind: "item", id: "message", label: "Send to thread…", checked: sendingMessage,
            onSelect: () => chooseMessage({ dispatchMode: "message" }),
          });
        }
        if (sendingMessage && (action.type === "start_thread" || canStartFromMessage)) {
          entries.push({
            kind: "item", id: "new-thread", label: "Start a new thread", checked: false,
            onSelect: () => chooseMessage({ dispatchMode: "new_thread" }),
          });
        }
        const doHere = dreamingBuilder || todo.ownerKind === "project" ? undefined : props.onDoHere;
        const runHere = doHere ? () => completeCard(
          { question: "Send it here anyway?", label: "Do it here", requiresHandler: "do_here" },
          (allowOpenItems) => void doHere(todo, resolveOptions(allowOpenItems)),
        ) : undefined;
        if (runHere && !targetsOwnThread) {
          entries.push({ kind: "item", id: "here", label: "Do it here", onSelect: runHere });
        }
        if (entries.length > 0) {
          entries.push({ kind: "separator", id: "separator" });
        }
        entries.push({
          kind: "item",
          id: "elsewhere",
          label: "Handled elsewhere",
          onSelect: () => markDone("handled_elsewhere"),
        });
        return (
          runHere && targetsOwnThread ? (
            <TodoSplitButton
              label="Do it here"
              Icon={HandoffIcon}
              menuLabel="Handoff options"
              onClick={runHere}
              entries={entries}
            />
          ) : (
            <TodoSplitButton
              label={sendingMessage ? "Send request" : todo.error ? "Retry" : "Start thread"}
              // Without Do it here, a send to the card's own thread is refused.
              disabled={startRequiresUpdate || dispatchBlocksStart
                || (sendingMessage && (!messageTarget || !canSendMessage || targetsOwnThread))}
              Icon={HandoffIcon}
              menuLabel="Handoff options"
              onClick={() => runAction()}
              entries={entries}
            />
          )
        );
      }
    }
  };

  // Under what it opens: the step window when steps are hidden, else the
  // description. Below the whole body it read as the prompt's control.
  const toggleLabel = resting.toggleLabel ?? (ciTitle ? "Show details" : undefined);
  const restingToggle = toggleLabel ? (
    <button
      type="button"
      className="thread-todo-card__more"
      aria-expanded={resting.expanded}
      aria-controls={resting.bodyId}
      ref={resting.toggleRef}
      onClick={resting.toggle}
    >
      {resting.expanded ? <ChevronUpIcon size={11} /> : <ChevronDownIcon size={11} />}
      {toggleLabel}
      {/* The space sits outside the span, where the accessible name keeps it. */}
      {resting.toggleDetail ? " " : null}
      {resting.toggleDetail ? (
        <span className="thread-todo-card__more-detail">{resting.toggleDetail}</span>
      ) : null}
    </button>
  ) : null;

  return (
    <article
      className="thread-todo-card"
      data-kind={todo.kind}
      data-todo-id={todo.id}
      data-review-setup={props.reviewSetup?.todoId === todo.id && todo.action?.type === "start_review" ? "" : undefined}
      aria-labelledby={titleId}
      ref={props.cardRef}
      tabIndex={props.cardRef ? -1 : undefined}
      onMouseDown={copying.onMouseDown}
      onContextMenu={copying.onContextMenu}
    >
      <ThreadTodoCardHead
        todo={todo}
        title={ciTitle}
        titleId={titleId}
        copying={copying}
        onCollapse={props.onCollapse}
        dismissLabel={`Dismiss to-do: ${ciTitle ?? todo.title}`}
        dismissDisabled={running}
        onDismiss={() => props.onResolve(todo, "dismissed")}
      />
      <ThreadTodoCardMeta
        todo={todo}
        now={props.now}
        progress={progress}
        project={(
          // A review or a merge is fixed to the card's own thread and repository.
          <TodoProjectPicker
            todo={todo}
            menu={!dreamingBuilder && threadTodoProjectIsChoosable(todo) ? props.projectMenu : undefined}
            disabled={running}
          />
        )}
      />

      {missingBuilderAccess && <p role="alert">Access not set. Run Dreaming again to refresh this proposal.</p>}
      {ciTitle || todo.detail || progress || prerequisites.length > 0 || hasFacts || prompt || todo.error
        || action?.type === "start_thread" ? (
        <div
          id={resting.bodyId}
          className={`thread-todo-card__body${resting.expanded ? " is-expanded" : ""}`}
        >
          {ciTitle ? <CiApprovalRunDetails approvals={ciApprovals} /> : null}
          {ciTitle && resting.expanded ? (
            <p className="thread-todo-card__detail">{todo.title}</p>
          ) : null}
          {todo.detail && (!ciTitle || resting.expanded) ? (
            <p
              ref={resting.detailRef}
              className={`thread-todo-card__detail${resting.expanded ? "" : " is-clamped"}`}
            >
              {todo.detail}
            </p>
          ) : null}
          {resting.toggleAfter === "detail" ? restingToggle : null}
          {prerequisites.length > 0 ? (
            <>
              <p className="thread-todo-card__group-label" aria-hidden="true">
                Before you start
              </p>
              <ThreadTodoChecklist
                todo={todo}
                label="Before you start"
                items={prerequisites}
                progress={{
                  checked: prerequisites.filter((item) => item.checked).length,
                  total: prerequisites.length,
                }}
                onSetItemChecked={props.onSetItemChecked}
              />
            </>
          ) : null}
          {resting.steps.length > 0 && (action?.type === "start_thread" || action?.type === "send_message") ? (
            <>
              <p className="thread-todo-card__group-label" aria-hidden="true">
                Plan for the new thread
              </p>
              <ThreadTodoPlan items={resting.steps} />
            </>
          ) : resting.steps.length > 0 && progress ? (
            <ThreadTodoChecklist
              todo={todo}
              label="Steps"
              items={resting.steps}
              progress={progress}
              onSetItemChecked={props.onSetItemChecked}
            />
          ) : null}
          {resting.toggleAfter === "steps" ? restingToggle : null}
          {sendingMessage ? (
            <TodoMessageDestination todo={todo} target={messageTarget} localMachine={props.localMachine}
              disabled={running} onSelect={(next) => chooseMessage({ messageTarget: next })} />
          ) : startsThread ? (
            <TodoDispatchFacts
              todo={todo}
              target={target}
              {...(action?.type === "start_thread" && action.executionMode
                ? { access: formatExecutionModeLabel(action.executionMode) } : {})}
              disabled={running || startRequiresUpdate}
            />
          ) : action?.type === "merge_pull_request" ? (
            <dl className="thread-todo-card__facts">
              <div className="thread-todo-card__fact thread-todo-card__fact--pr">
                <dt>PR</dt>
                <dd>
                  <TodoPullRequestChip todo={todo} pullRequest={action.pullRequest} />
                </dd>
              </div>
            </dl>
          ) : action?.type === "add_forge_hands_off_rule" ? (
            // The exact rule the click saves, not the agent's description of it.
            <dl className="thread-todo-card__facts">
              <div className="thread-todo-card__fact">
                <dt>Repository</dt>
                <dd>{action.repository}</dd>
              </div>
              <div className="thread-todo-card__fact">
                <dt>Label</dt>
                <dd>{action.label ?? "Any PR"}</dd>
              </div>
            </dl>
          ) : null}
          {action?.type === "start_thread" && action.continueAfter ? (
            <ThreadTodoContinueAfter
              continueAfter={action.continueAfter}
              expanded={resting.expanded}
              continuationRef={resting.continuationRef}
              note={
                sendingMessage
                  ? "Not registered when sending to an existing thread."
                  : !target.onOwner
                    ? "Registered only when starting on this card's own PwrAgent."
                    : undefined
              }
            />
          ) : null}
          {sendingMessage && !canSendMessage ? (
            <p role="status">Update the card's PwrAgent owner to send requests to existing threads.</p>
          ) : null}
          {startRequiresUpdate || confirmationRequiresUpdate ? (
            <p role="status">Update the card's PwrAgent owner to start a new thread from this handoff.</p>
          ) : null}
          {prompt ? (
            <div className="thread-todo-card__prompt-block">
              <div
                className={`thread-todo-card__prompt${promptExpanded ? " is-expanded" : ""}`}
              >
                <div
                  id={promptId}
                  role="region"
                  aria-label="Proposed prompt"
                  className="thread-todo-card__prompt-text"
                  tabIndex={promptExpanded ? 0 : undefined}
                  inert={!promptExpanded}
                >
                  <ThreadMarkdown text={prompt} />
                </div>
                <button
                  type="button"
                  className="thread-todo-card__more"
                  aria-expanded={promptExpanded}
                  aria-controls={promptId}
                  aria-label={promptExpanded ? "Show less of the proposed prompt" : "Show prompt in full"}
                  onClick={() => setPromptExpanded((current) => !current)}
                >
                  {promptExpanded ? <ChevronUpIcon size={11} /> : <ChevronDownIcon size={11} />}
                  {promptExpanded ? "Show less" : "Show prompt"}
                </button>
              </div>
              <button
                type="button"
                className="thread-todo-card__icon-button thread-todo-card__copy"
                aria-label={copied ? "Prompt copied" : "Copy prompt"}
                title={copied ? "Copied" : "Copy prompt"}
                onClick={copyPrompt}
              >
                {copied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
              </button>
            </div>
          ) : null}
          {todo.error && !(mergeHeld && todo.error.startsWith("Merge held:")) ? (
            <p className="thread-todo-card__error" role="alert">{todo.error.startsWith("Merge held:")
              ? "The previous merge attempt was held. You can retry once the wait is marked done."
              : todo.error}</p>
          ) : null}
        </div>
      ) : null}

      {mergeQueue && action?.type === "merge_pull_request" ? (
        <p
          role="status"
          className={`thread-todo-card__queue${mergeQueue.state === "removed" ? " is-removed" : ""}`}
        >
          {mergeQueueLine(mergeQueue, mergePullRequest?.baseRefName)}
        </p>
      ) : null}

      <div className="thread-todo-card__footer">
        {props.pager ? <ThreadTodoCardPager pager={props.pager} /> : null}
        <div ref={actionsRef} className="thread-todo-card__actions">{renderAction()}</div>
      </div>
      {/* A confirmation's question opens under the buttons. The stack hangs
          from the top, so text above them would push the button that goes
          ahead out from under the pointer that just pressed the first step. */}
      {confirmingApproval && ciTitle ? (
        <p id={confirmTextId} className="thread-todo-card__confirm">
          {confirmCiApprovalText(confirmingApproval, todo.federationTarget !== undefined)}
        </p>
      ) : activeMergeConfirmation && action?.type === "merge_pull_request" ? (
        <p id={confirmTextId} className="thread-todo-card__confirm">
          {openSteps > 0 ? `${openStepsText} ` : ""}
          {mergeQueue
            ? confirmQueueText(action.pullRequest, mergeQueue.kind, mergePullRequest?.baseRefName, todo.targetProject?.label)
            : confirmMergeText(action.pullRequest, activeMergeConfirmation.method, todo.targetProject?.label)}
        </p>
      ) : null}
      {stepsConfirmation ? (
        <p id={confirmTextId} className="thread-todo-card__confirm">
          {openStepsText} {stepsConfirmation.question}
        </p>
      ) : null}
      {copying.menu}
    </article>
  );
}

function ThreadTodoContinueAfter(props: {
  continueAfter: ResolvedInitialThreadContinueAfter;
  expanded: boolean;
  continuationRef: Ref<HTMLParagraphElement>;
  note?: string;
}) {
  const { continueAfter, expanded, continuationRef, note } = props;
  const qualifiers = [
    continueAfter.conditions.length > 1 && continueAfter.mode === "any" ? "any" : undefined,
    continueAfter.deliver === "operator" ? "reminds you" : undefined,
    continueAfter.holdMerge ? "holds merge" : undefined,
  ].filter(Boolean);
  return (
    <div className="thread-todo-continue-after">
      <p className="thread-todo-card__group-label">
        Continue after{qualifiers.length > 0 ? ` · ${qualifiers.join(" · ")}` : ""}
      </p>
      <ul className="thread-todo-continue-after__conditions">
        {continueAfter.conditions.map((condition, index) => (
          <li key={`${condition.backend}:${condition.threadId}:${condition.when}:${index}`}>
            {describeInitialContinueAfterCondition(condition)}
          </li>
        ))}
      </ul>
      <p
        ref={continuationRef}
        className={`thread-todo-continue-after__continuation${expanded ? "" : " is-clamped"}`}
      >
        {continueAfter.continuation}
      </p>
      {note ? (
        <p className="thread-todo-continue-after__note">
          {note}
        </p>
      ) : null}
    </div>
  );
}

function CiApprovalRunDetails({ approvals }: { approvals: readonly ThreadTodoCiApproval[] }) {
  return approvals.map((approval) => (
    <div key={approval.url}>
      {approvals.length > 1 || approval.environments.length > 1 ? (
        <p className="thread-todo-card__detail">{approval.environments.join(", ")}</p>
      ) : null}
      <p className="thread-todo-card__detail">{[approval.repository, approval.ref].filter(Boolean).join(" · ")}</p>
      <p className="thread-todo-card__detail">{[`Run #${approval.runId}`, approval.attempt ? `attempt ${approval.attempt}` : undefined, approval.headSha?.slice(0, 12)].filter(Boolean).join(" · ")}</p>
    </div>
  ));
}

type TodoCopying = ReturnType<typeof useTodoCopy>;

/**
 * The card's Copy tool and its right-click menu. Both copy the stored card
 * as Markdown, never the DOM, so a resting card's step window does not cut
 * what lands on the clipboard. Any copy flashes the tool's check.
 */
function useTodoCopy(
  todo: ThreadTodo,
  options: { markdown: () => string; copyAllTodos?: readonly ThreadTodo[] },
) {
  const [copied, setCopied] = useState(false);
  const [menu, setMenu] = useState<{
    position: ChipContextMenuPosition;
    items: ChipContextMenuItem[];
    returnFocusTo: HTMLElement;
  }>();
  const timerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const buttonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => () => clearTimeout(timerRef.current), []);

  const copy = (text: string, markdown = false): void => {
    void (markdown ? copyTodoMarkdown(text) : copyText(text)).then(() => {
      clearTimeout(timerRef.current);
      setCopied(true);
      timerRef.current = setTimeout(() => setCopied(false), COPIED_MS);
    }).catch((error: unknown) => {
      console.warn("Copying the to-do failed.", error);
    });
  };

  return {
    copied,
    buttonRef,
    copyCard: () => copy(options.markdown(), true),
    /**
     * A right press selects the word under the pointer on macOS, which
     * would replace a selection the operator made in order to copy it.
     */
    onMouseDown: (event: ReactMouseEvent<HTMLElement>): void => {
      if (event.button !== 2 || !inCard(event) || isTextField(event.target)) return;
      event.preventDefault();
    },
    onContextMenu: (event: ReactMouseEvent<HTMLElement>): void => {
      // The project picker's search box keeps the native text menu.
      if (!inCard(event) || isTextField(event.target)) return;
      event.preventDefault();
      const card = event.currentTarget;
      const items: ChipContextMenuItem[] = [];
      const selection = selectedTextWithin(card);
      if (selection) {
        items.push({ label: "Copy selection", action: () => copy(selection) });
      }
      const steps = threadTodoSteps(todo);
      const stepId = event.target instanceof Element
        ? event.target.closest("[data-todo-item-id]")?.getAttribute("data-todo-item-id")
        : undefined;
      // A prerequisite copies as a step too; the counts below are steps only.
      const step = todo.items?.find((item) => item.id === stepId);
      if (step) {
        items.push({ label: "Copy step", action: () => copy(step.text) });
      }
      items.push({
        label: "Copy to-do",
        aside: steps.length > 0 ? `${steps.length} ${steps.length === 1 ? "step" : "steps"}` : undefined,
        separated: items.length > 0,
        action: () => copy(options.markdown(), true),
      });
      const openSteps = steps.filter((item) => !item.checked);
      // With nothing ticked it would copy the same list as Copy to-do.
      if (openSteps.length > 0 && openSteps.length < steps.length) {
        items.push({
          label: "Copy open steps",
          aside: String(openSteps.length),
          action: () => copy(threadTodoStepsMarkdown(openSteps), true),
        });
      }
      const all = options.copyAllTodos;
      if (all && all.length > 1) {
        items.push({
          label: "Copy all to-dos",
          aside: String(all.length),
          action: () => copy(threadTodosMarkdown(all), true),
        });
      }
      setMenu({
        position: { x: event.clientX, y: event.clientY },
        items,
        returnFocusTo: buttonRef.current ?? card,
      });
    },
    menu: menu ? (
      <ChipContextMenu
        items={menu.items}
        position={menu.position}
        returnFocusTo={menu.returnFocusTo}
        onClose={() => setMenu(undefined)}
      />
    ) : null,
  };
}

/**
 * The event happened in the card's own DOM. React bubbles a portal's events
 * through the card too, and the menu is one.
 */
function inCard(event: ReactMouseEvent<HTMLElement>): boolean {
  return event.target instanceof Node && event.currentTarget.contains(event.target);
}

function isTextField(target: EventTarget): boolean {
  return target instanceof Element
    && target.closest("input:not([type='checkbox']), textarea, [contenteditable='true']") !== null;
}

/** Text the operator selected inside the card, when both ends are in it. */
function selectedTextWithin(card: HTMLElement): string | undefined {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed) return undefined;
  if (!card.contains(selection.anchorNode) || !card.contains(selection.focusNode)) {
    return undefined;
  }
  return selection.toString().trim() || undefined;
}

/**
 * Where a resting card's step window starts: the first open step, moved
 * back so the window stays full near the end of the list.
 */
function restingStepStart(items: ThreadTodoItem[]): number {
  const firstOpen = items.findIndex((item) => !item.checked);
  return Math.max(0, Math.min(firstOpen < 0 ? 0 : firstOpen, items.length - RESTING_STEP_ROWS));
}

/**
 * A card's resting height. Until the operator opens it, the description is
 * clamped to three lines and the checklist shows a window of steps from the
 * first open one; a toggle under those opens the rest. A tick inside
 * the window leaves it in place, so a mis-click can be undone where it
 * happened, and the window moves on once every step in it is checked.
 *
 * A start-thread card's steps are the new thread's plan, which nothing on
 * this card ticks. They stay behind the toggle, which says they are there.
 */
function useRestingCard(todo: ThreadTodo) {
  // Prerequisites always show in full above the window; they are few, and
  // they are what holds the card back.
  const items = threadTodoSteps(todo);
  const plan = todo.action?.type === "start_thread" || todo.action?.type === "send_message";
  const continueAfterContinuation = todo.action?.type === "start_thread"
    ? todo.action.continueAfter?.continuation
    : undefined;
  const [expanded, setExpanded] = useState(false);
  const [anchor, setAnchor] = useState(() => restingStepStart(items));
  const [detailCut, setDetailCut] = useState(false);
  const [continuationCut, setContinuationCut] = useState(false);
  const detailRef = useRef<HTMLParagraphElement>(null);
  const continuationRef = useRef<HTMLParagraphElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const revealToggleRef = useRef(false);
  const bodyId = useId();

  let start = Math.max(0, Math.min(anchor, items.length - RESTING_STEP_ROWS));
  const inWindow = items.slice(start, start + RESTING_STEP_ROWS);
  if (inWindow.every((item) => item.checked) && items.some((item) => !item.checked)) {
    start = restingStepStart(items);
    if (start !== anchor) setAnchor(start);
  }
  const hiddenSteps = expanded ? 0 : plan ? items.length : Math.max(0, items.length - RESTING_STEP_ROWS);

  // Measured, not guessed from the length: the clamp cuts at the card's
  // width, which the rail and the transcript corner set differently.
  useLayoutEffect(() => {
    const detail = detailRef.current;
    const continuation = continuationRef.current;
    if (expanded || (!detail && !continuation)) return;
    const measure = () => {
      setDetailCut(detail ? detail.scrollHeight > detail.clientHeight + 1 : false);
      setContinuationCut(continuation ? continuation.scrollHeight > continuation.clientHeight + 1 : false);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    if (detail) observer.observe(detail);
    if (continuation) observer.observe(continuation);
    return () => observer.disconnect();
  }, [expanded, todo.detail, continueAfterContinuation]);

  // Opening grows the text above the toggle, and the body starts at its
  // top. A keyboard user's focus stays on the toggle, so scroll it just
  // into view: in the body, and in the rail panel when the card sits there.
  // Its scroll margin leaves room for the focus ring. A click keeps the top
  // of the text in view instead.
  useLayoutEffect(() => {
    if (!revealToggleRef.current) return;
    revealToggleRef.current = false;
    toggleRef.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [expanded]);

  const toggleLabel = expanded
    ? "Show less"
    : plan && hiddenSteps > 0
      ? "Show more"
      : hiddenSteps > 0
        ? `Show all ${items.length} steps`
        : (detailCut || continuationCut) ? "Show more" : undefined;
  const toggleDetail = plan && hiddenSteps > 0 ? `· ${items.length}-step plan` : undefined;
  // Set by the step count alone, not by whether the card is open, so Show
  // less sits where Show more was. A plan opens under the description.
  const toggleAfter: "steps" | "detail" = !plan && items.length > RESTING_STEP_ROWS ? "steps" : "detail";

  return {
    expanded,
    bodyId,
    detailRef,
    continuationRef,
    steps: expanded ? items : plan ? [] : items.slice(start, start + RESTING_STEP_ROWS),
    toggleLabel,
    toggleDetail,
    toggleAfter,
    toggleRef,
    toggle: (event: ReactMouseEvent<HTMLButtonElement>) => {
      // Enter and Space dispatch a click with no pointer presses.
      revealToggleRef.current = event.detail === 0;
      setExpanded((current) => !current);
    },
  };
}

/** The override only when the operator confirmed it; nothing otherwise. */
function resolveOptions(allowOpenItems: boolean): ThreadTodoResolveOptions | undefined {
  return allowOpenItems ? { allowOpenItems } : undefined;
}

/**
 * The card's steps. Each is a real checkbox, drawn over: the hidden input
 * keeps the native name, state and Space key, and the box beside it is what
 * shows. A tick is not optimistic; the box follows the stored card.
 */
function ThreadTodoChecklist(props: {
  todo: ThreadTodo;
  /** The list's accessible name, before its count. */
  label: string;
  items: ThreadTodoItem[];
  progress: { checked: number; total: number };
  onSetItemChecked: ThreadTodoCardHandlers["onSetItemChecked"];
}) {
  const { todo, onSetItemChecked } = props;
  return (
    <ul
      className="thread-todo-checklist"
      aria-label={`${props.label}, ${props.progress.checked} of ${props.progress.total} checked`}
    >
      {props.items.map((item) => (
        <li key={item.id} className="thread-todo-checklist__item" data-todo-item-id={item.id}>
          <label
            className={`thread-todo-checklist__label${item.checked ? " is-checked" : ""}`}
          >
            <input
              type="checkbox"
              className="thread-todo-checklist__input"
              checked={item.checked}
              onChange={(event) => {
                onSetItemChecked(todo, item, event.currentTarget.checked);
              }}
            />
            <span
              aria-hidden="true"
              className={`thread-todo-checklist__box${item.checked ? " is-checked" : ""}`}
            />
            <span className="thread-todo-checklist__text">{item.text}</span>
          </label>
        </li>
      ))}
    </ul>
  );
}

/**
 * A start-thread card's steps: the plan the new thread is asked to carry
 * out. The start closes this card, so nothing here can be ticked; the new
 * thread gets the steps as its own `plan` card and ticks them there.
 */
function ThreadTodoPlan(props: { items: ThreadTodoItem[] }) {
  return (
    <ol className="thread-todo-plan" aria-label="Plan for the new thread">
      {props.items.map((item) => (
        <li
          key={item.id}
          className={`thread-todo-plan__step${item.checked ? " is-checked" : ""}`}
          data-todo-item-id={item.id}
        >
          {item.text}
        </li>
      ))}
    </ol>
  );
}

function confirmMergeText(
  pullRequest: string,
  method: ThreadTodoMergeMethod,
  projectLabel: string | undefined,
): string {
  const target = /^\d+$/.test(pullRequest) ? `#${pullRequest}` : "this pull request";
  const where = projectLabel ? ` in ${projectLabel}` : "";
  return `${THREAD_TODO_MERGE_METHOD_LABELS[method].verb} ${target}${where}? This cannot be undone here.`;
}

function confirmQueueText(
  pullRequest: string,
  kind: PrMergeQueueStatus["kind"],
  baseRef: string | undefined,
  projectLabel: string | undefined,
): string {
  const target = /^\d+$/.test(pullRequest) ? `#${pullRequest}` : "this pull request";
  const where = projectLabel ? ` in ${projectLabel}` : "";
  return `Add ${target}${where} to the ${mergeQueueNoun(kind)}${baseRef ? ` for ${baseRef}` : ""}?`;
}

/** What the queue means for this card, under its facts. */
function mergeQueueLine(queue: PrMergeQueueStatus, baseRef: string | undefined): string {
  const noun = mergeQueueNoun(queue.kind);
  if (queue.state === "removed") {
    return `Removed from the ${noun}. ${describeMergeQueueRemoval(queue) ?? ""}`.trim();
  }
  if (isMergeQueueActive(queue)) {
    const state = describeMergeQueueState(queue) ?? `in ${noun}`;
    return `${state.charAt(0).toUpperCase()}${state.slice(1)}.`;
  }
  const base = baseRef ?? "The base branch";
  return `${base} requires a ${noun}. The queue tests the PR again and merges it with its own method.`;
}

export function formatTodoAge(createdAt: number, now = Date.now()): string {
  const minutes = Math.max(0, Math.round((now - createdAt) / 60_000));
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}
