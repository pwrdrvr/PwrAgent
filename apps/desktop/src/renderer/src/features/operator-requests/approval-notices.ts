import { getDesktopApi } from "../../lib/desktop-api";
import { useThreadLinks } from "../../lib/thread-links";
import { SELF_APPROVAL_WARNING, useSetupApprovals } from "../../lib/useSetupProposals";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { SubmitServerRequestRequest } from "@pwragent/shared/contracts/agent";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import {
  computeSetupTiming,
  formatSetupLocalDeadline,
  formatSetupRemainingTime,
} from "../../components/personas/setup-timing";
import { operatorTodoItemKey } from "@pwragent/shared/contracts/operator-requests";
import {
  threadTodoCiDeploymentReviewRequest,
  threadTodoThreadKey,
  type ThreadTodo,
  type ThreadTodoCiApproval,
} from "@pwragent/shared/contracts/thread-todos";
import {
  extractPendingRequestApprovalWarnings,
  readPendingRequestBlockedPath,
  readPendingRequestBypassSandbox,
  readPendingRequestDistinctReason,
  readPendingRequestNetworkTarget,
  SANDBOX_BYPASS_APPROVAL_WARNING,
  splitPendingRequestWarnings,
} from "@pwragent/shared/pending-request-response";
import { openExternalUrl } from "../../lib/open-external-url";
import type { AppNoticeToastNotice } from "../notifications/AppNoticeToast";
import { approvalDisplayCommand } from "@pwragent/shared/approval-display-command";
import { cleanComposerErrorMessage } from "../composer/composer-error-message";
import type { TodoSplitMenuEntry } from "../thread-todos/TodoSplitButton";
import { ciApprovalCheckText, threadTodoCiApprovals } from "../thread-todos/thread-todo-ci-approval";
import {
  APPROVAL_STILL_OPEN_MESSAGE,
  approvalChoices,
  type ApprovalChoice,
} from "@pwragent/shared/approval-choices";
import { operatorWaitLabel, type OperatorWait } from "@pwragent/shared/operator-waits";

const APPROVAL_NOTICE_PREFIX = "operator-approval:";
const NO_TODOS: readonly ThreadTodo[] = [];
const NO_IDS: ReadonlySet<string> = new Set();

/** Shown when the request leaves the thread open in its own card and To-dos. */
export const APPROVAL_NOTICE_HIDE_LABEL =
  "Hide notice. The request stays open in its thread and To-dos.";

/** The waits that get a card: approvals, which pause their turn on a yes or no. */
export function isApprovalNoticeWait(wait: Pick<OperatorWait, "kind">): boolean {
  return wait.kind === "approval" || wait.kind === "mcp-approval";
}

export function approvalNoticeId(waitKey: string): string {
  return `${APPROVAL_NOTICE_PREFIX}${waitKey}`;
}

/** An answer sent from a notice: in flight, or refused with its reason. */
export type ApprovalNoticeAnswer = { busyLabel: string; error?: string };

export type ApprovalNoticeInput = {
  /** Most urgent first, as the owner queue sorts them. */
  waits: readonly OperatorWait[];
  /** The thread on screen, whose transcript already shows its requests. */
  selectedThreadKey?: string;
  /** Wait keys the operator hid from this window. */
  hiddenKeys: ReadonlySet<string>;
  threadTitleForKey: (threadKey: string) => string;
  onReview: (wait: OperatorWait) => void;
  /**
   * Answers from the notice. Without it the notice offers Review alone, and
   * the operator answers on the thread's card.
   */
  onAnswer?: (wait: OperatorWait, choice: ApprovalChoice) => void;
  /** Answers sent from a notice, by wait key. */
  answers?: ReadonlyMap<string, ApprovalNoticeAnswer>;
  onHide: (wait: OperatorWait) => void;
  /** Hides every approval card, including the thread on screen's. */
  onHideAll: () => void;
};

/**
 * One durable notice per pending approval in a thread that is not on
 * screen. Hiding a notice only closes it: the request stays open, in its
 * thread and in To-dos, until it is answered.
 */
export function buildApprovalNotices(input: ApprovalNoticeInput): AppNoticeToastNotice[] {
  const notices: AppNoticeToastNotice[] = [];
  for (const wait of input.waits) {
    if (!isApprovalNoticeWait(wait)) continue;
    if (wait.threadKey === input.selectedThreadKey) continue;
    if (input.hiddenKeys.has(wait.key)) continue;
    const threadTitle = input.threadTitleForKey(wait.threadKey);
    const answer = input.answers?.get(wait.key);
    const sending = answer !== undefined && answer.error === undefined;
    const onAnswer = input.onAnswer;
    const entries = onAnswer && !sending ? approvalMenuEntries(wait, onAnswer) : [];
    notices.push({
      id: approvalNoticeId(wait.key),
      title: `${wait.kind === "mcp-approval" ? operatorWaitLabel(wait) : "Approval"} needed`,
      ...approvalNoticeText(wait),
      tone: "warning",
      ...(answer
        ? {
            status: answer.error === undefined
              ? { label: answer.busyLabel, state: "progress" as const }
              : { label: answer.error, state: "error" as const },
          }
        : {}),
      autoDismiss: false,
      dismissLabel: APPROVAL_NOTICE_HIDE_LABEL,
      dismissGroup: {
        key: "operator-approvals",
        label: "approval notices",
        actionLabel: "Hide all",
        onDismissAll: input.onHideAll,
      },
      threadLink: {
        backend: wait.backend,
        threadId: wait.threadId,
        title: threadTitle,
        ...(wait.threadTitle?.trim() && threadTitle === wait.threadTitle
          ? { titleOrigin: "owner" as const } : {}),
        ...(wait.federationTarget ? { instanceId: wait.federationTarget.instanceId } : {}),
      },
      // Review stays the default: the card shows the whole request. The
      // chevron answers from here for a request the notice already names.
      actions: [{
        label: "Review",
        tone: "primary",
        onClick: () => input.onReview(wait),
        ...(entries.length > 0
          ? { menu: { label: "Approval options", entries } }
          : {}),
      }],
      onDismiss: () => input.onHide(wait),
    });
  }
  return notices;
}

/** Allow answers first, then decline and cancellation choices below a rule. */
function approvalMenuEntries(
  wait: OperatorWait,
  onAnswer: (wait: OperatorWait, choice: ApprovalChoice) => void,
): TodoSplitMenuEntry[] {
  const choices = approvalChoices(wait);
  if (!choices) return [];
  const all = [
    ...(choices.accept ? [choices.accept] : []),
    ...(choices.decline ? [choices.decline] : []),
    ...choices.alternatives,
  ];
  const item = (choice: ApprovalChoice): TodoSplitMenuEntry => ({
    kind: "item",
    id: choice.id,
    label: choice.label,
    onSelect: () => onAnswer(wait, choice),
  });
  const allows = all.filter((choice) => choice.effect === "allow").map(item);
  const stops = [
    ...all.filter((choice) => choice.effect === "decline"),
    ...all.filter((choice) => choice.effect === "cancel"),
  ].map(item);
  return allows.length > 0 && stops.length > 0
    ? [...allows, { kind: "separator", id: "approval-stops" }, ...stops]
    : [...allows, ...stops];
}

function approvalNoticeText(
  wait: OperatorWait,
): Pick<AppNoticeToastNotice, "message" | "facts"> {
  if (wait.kind === "mcp-approval") {
    return {
      message: wait.title,
      ...(wait.mcp?.serverName
        ? { facts: [{ label: "Server", value: wait.mcp.serverName }] }
        : {}),
    };
  }
  const params = wait.request?.params;
  const warnings = params ? extractPendingRequestApprovalWarnings(params) : [];
  const bypassSandbox = params ? readPendingRequestBypassSandbox(params) : false;
  const blockedPath = params ? readPendingRequestBlockedPath(params) : undefined;
  const networkTarget = params ? readPendingRequestNetworkTarget(params) : undefined;
  const acpMcpToolName = params?.acpMcpToolName;
  if (acpMcpToolName) {
    const promptBody = splitPendingRequestWarnings(params?.prompt).body;
    const distinctReason = params ? readPendingRequestDistinctReason(params) : undefined;
    const message = promptBody || distinctReason || "The agent wants to use an MCP tool.";
    return {
      message,
      facts: [
        { label: "MCP tool", value: acpMcpToolName },
        ...approvalNoticeMetadataFacts({ warnings, bypassSandbox, blockedPath, networkTarget, shownMessage: message }),
      ],
    };
  }
  const command = params ? approvalDisplayCommand(params) : "";
  if (command) {
    const distinctReason = params ? readPendingRequestDistinctReason(params, command) : undefined;
    const message = distinctReason || warnings[0] || "The agent wants to run a command.";
    return {
      message,
      facts: [
        { label: "Command", value: command },
        ...approvalNoticeMetadataFacts({ warnings, bypassSandbox, blockedPath, networkTarget, shownMessage: message }),
      ],
    };
  }
  if (wait.request?.method === "item/fileChange/requestApproval") {
    const distinctReason = params ? readPendingRequestDistinctReason(params) : undefined;
    const message = distinctReason || warnings[0] || "The agent wants to apply file changes.";
    const facts = approvalNoticeMetadataFacts({
      warnings,
      bypassSandbox,
      blockedPath,
      networkTarget,
      shownMessage: message,
    });
    return {
      message,
      ...(facts.length > 0 ? { facts } : {}),
    };
  }
  const distinctReason = params ? readPendingRequestDistinctReason(params) : undefined;
  const message = distinctReason || warnings[0] || wait.title;
  const facts = approvalNoticeMetadataFacts({
    warnings,
    bypassSandbox,
    blockedPath,
    networkTarget,
    shownMessage: message,
  });
  return {
    message,
    ...(facts.length > 0 ? { facts } : {}),
  };
}

function approvalNoticeMetadataFacts(input: {
  warnings: readonly string[];
  bypassSandbox: boolean;
  blockedPath?: string;
  networkTarget?: string;
  shownMessage: string;
}): Array<{ label: string; value: string }> {
  const facts: Array<{ label: string; value: string }> = [];
  const normalizedShown = input.shownMessage.trim().replace(/\s+/g, " ");
  for (const warning of input.warnings) {
    if (warning.trim().replace(/\s+/g, " ") === normalizedShown) {
      continue;
    }
    if (input.bypassSandbox && warning === SANDBOX_BYPASS_APPROVAL_WARNING) {
      facts.push({ label: "Sandbox", value: "Outside sandbox" });
    } else {
      facts.push({ label: "Warning", value: warning });
    }
  }
  if (input.blockedPath) {
    facts.push({ label: "Path", value: input.blockedPath });
  }
  if (input.networkTarget) {
    facts.push({ label: "Network", value: input.networkTarget });
  }
  return facts;
}

/**
 * The notice's in-app review: Approve asks first, in the notice, then sends
 * what the card shows to its owner. Absent, the notice offers GitHub alone.
 */
type CiApprovalNoticeReview = {
  confirming: boolean;
  running: boolean;
  /** A refusal before GitHub was asked; GitHub's own stays on the card. */
  error?: string;
  onConfirm: () => void;
  onCancel: () => void;
  onApprove: () => void;
};

const CI_APPROVAL_WAITING = "GitHub holds this run until a reviewer approves it.";
const CI_APPROVAL_RUNNING = "Approving…";
/** Repository, Run, Environments, Ref and Commit. */
const CI_APPROVAL_FACT_ROWS = 5;

/**
 * The question Approve asks. The facts below it name the repository, run,
 * attempt and commit, so the question names only what it opens.
 */
function confirmCiApprovalNoticeText(approval: ThreadTodoCiApproval, remote: boolean): string {
  return `Approve ${approval.environments.join(", ")} for this run? ${ciApprovalCheckText(remote)}`;
}

/**
 * Every text a deployment notice can show before a refusal arrives. A notice
 * that cannot approve never changes state, so a refusal it already carries is
 * sized in full rather than cut to the waiting line.
 */
function ciApprovalNoticeTexts(todo: ThreadTodo, approval: ThreadTodoCiApproval, approvable: boolean): string[] {
  if (approvable) {
    return [CI_APPROVAL_WAITING, confirmCiApprovalNoticeText(approval, todo.federationTarget !== undefined), CI_APPROVAL_RUNNING];
  }
  return todo.error ? [CI_APPROVAL_WAITING, todo.error] : [CI_APPROVAL_WAITING];
}

/**
 * A deployment notice keeps one shape from the gate's arrival to its
 * approval, as the stack's other long-lived notices do. Approve used to
 * widen the card and add three lines of question, and the running
 * state took them away again, so the card's top edge and Approve itself
 * jumped at each click. The card takes the stack's width, its text holds
 * the height of the longest of `texts` (every deployment notice's, so paging
 * does not resize it either), each fact is one line, the button beside
 * Approve is as wide as Review on GitHub or Cancel, whichever it shows, and
 * Approve keeps its slot, disabled, while the approval runs.
 */
function toCiApprovalNotice(
  key: string,
  todo: ThreadTodo,
  approval: ThreadTodoCiApproval,
  titleFor: ApprovalNoticeInput["threadTitleForKey"],
  texts: readonly string[],
  onHide: () => void,
  onHideAll: () => void,
  review?: CiApprovalNoticeReview,
): AppNoticeToastNotice {
  const ownerTitle = todo.threadTitle?.trim();
  const github = { label: "Review on GitHub", onClick: () => openExternalUrl(approval.url) };
  // Confirming swaps this button for Cancel. Both take the wider one's width,
  // so the footer wraps the same way and Approve stays where it was clicked.
  const secondaryLabels = ["Review on GitHub", "Cancel"];
  const refusal = review?.error ?? todo.error;
  return {
    id: approvalNoticeId(key),
    // The one-shot watch saved a milestone. GitHub has the current gate state.
    title: "Deployment approval gate reached",
    message: review?.confirming
      ? confirmCiApprovalNoticeText(approval, todo.federationTarget !== undefined)
      : CI_APPROVAL_WAITING,
    tone: "warning",
    autoDismiss: false,
    facts: [
      { label: "Repository", value: approval.repository },
      { label: "Run", value: `#${approval.runId}${approval.attempt ? `, attempt ${approval.attempt}` : ""}` },
      { label: "Environments", value: approval.environments.join(", ") },
      ...(approval.ref ? [{ label: "Ref", value: approval.ref }] : []),
      ...(approval.headSha ? [{ label: "Commit", value: approval.headSha.slice(0, 12) }] : []),
    ],
    fixedShape: { factRows: CI_APPROVAL_FACT_ROWS, texts },
    // The question outranks an earlier refusal: Approve asks it again.
    ...(review?.running
      ? { status: { label: CI_APPROVAL_RUNNING, state: "progress" as const } }
      : refusal && !review?.confirming ? { status: { label: refusal, state: "error" as const } } : {}),
    threadLink: {
      backend: todo.backend,
      threadId: todo.threadId,
      title: ownerTitle || titleFor(threadTodoThreadKey(todo)),
      ...(ownerTitle ? { titleOrigin: "owner" as const } : {}),
      ...(todo.federationTarget ? { instanceId: todo.federationTarget.instanceId } : {}),
    },
    actions: !review ? [{ ...github, tone: "primary" }]
      : review.running ? [
          { ...github, tone: "secondary", labels: secondaryLabels },
          { label: "Approve", tone: "primary", onClick: () => {}, disabled: true },
        ]
      : review.confirming ? [
          { label: "Cancel", tone: "secondary", onClick: review.onCancel, labels: secondaryLabels },
          { label: "Approve", tone: "primary", onClick: review.onApprove },
        ]
      : [
          { ...github, tone: "secondary", labels: secondaryLabels },
          { label: "Approve", tone: "primary", onClick: review.onConfirm },
        ],
    dismissLabel: "Hide notice. The reminder stays in To-dos.",
    dismissGroup: {
      key: "operator-approvals",
      label: "approval notices",
      actionLabel: "Hide all",
      onDismissAll: onHideAll,
    },
    onDismiss: onHide,
  };
}

/**
 * Approval notices for this window. Hidden cards stay hidden for the
 * window's life; nothing is saved, so a reload shows a pending request again.
 */
export function useApprovalNotices(
  input: Omit<
    ApprovalNoticeInput,
    "hiddenKeys" | "onHide" | "onHideAll" | "onAnswer" | "answers"
  > & {
    ciApprovalTodos?: readonly ThreadTodo[];
    /**
     * Approves a card's deployment gate on its owner. Without it the
     * deployment notices offer Review on GitHub alone.
     */
    reviewCiDeployment?: (todo: ThreadTodo, approval: ThreadTodoCiApproval) => Promise<ThreadTodo | undefined>;
    /** Cards whose action is running in this window, from any surface. */
    runningTodoIds?: ReadonlySet<string>;
    /** Opens the originating thread for a Setup Proposal notice in this window. */
    onReviewThread?: (target: {
      backend: AppServerBackendKind;
      threadId: string;
      instanceId?: string;
    }) => void;
    /**
     * Sends an answer, then re-reads the owner queue before it resolves.
     * Without it the notices offer Review alone.
     */
    respond?: (
      wait: OperatorWait,
      response: SubmitServerRequestRequest["response"],
    ) => Promise<void>;
  },
): AppNoticeToastNotice[] {
  const {
    waits, ciApprovalTodos = NO_TODOS, selectedThreadKey, threadTitleForKey, onReview, onReviewThread, respond,
    reviewCiDeployment, runningTodoIds = NO_IDS,
  } = input;
  const setups = useSetupApprovals();
  const threadLinks = useThreadLinks();
  const [confirmingKey, setConfirmingKey] = useState<string>();
  const [ciErrors, setCiErrors] = useState<ReadonlyMap<string, string>>(() => new Map());
  const ciApprovals = useMemo(() => ciApprovalTodos.flatMap((todo) => threadTodoCiApprovals(todo)
      .map((approval) => ({ key: `${operatorTodoItemKey(todo.id)}:${approval.url}`, todo, approval }))), [ciApprovalTodos]);
  const ciKeys = useMemo(() => new Set(ciApprovals.map((entry) => entry.key)), [ciApprovals]);
  // Each change also drops keys for cards that are gone, as answers do.
  const setCiError = useCallback((key: string, error: string | undefined): void => {
    setCiErrors((current) => {
      if (current.get(key) === error && [...current.keys()].every((entry) => ciKeys.has(entry))) return current;
      const next = new Map([...current].filter(([entry]) => ciKeys.has(entry)));
      if (error === undefined) next.delete(key);
      else next.set(key, error);
      return next;
    });
  }, [ciKeys]);
  const [hiddenKeys, setHiddenKeys] = useState<ReadonlySet<string>>(() => new Set());
  const visibleSetups = useMemo(
    () => setups.filter(({ key, threadKey }) => threadKey !== selectedThreadKey && !hiddenKeys.has(key)),
    [setups, selectedThreadKey, hiddenKeys],
  );
  const [setupClockTick, setSetupClockTick] = useState(0);
  useEffect(() => {
    if (visibleSetups.length === 0) return;
    const now = Date.now();
    let shortestRemaining = Infinity;
    for (const entry of visibleSetups) {
      const timing = computeSetupTiming(entry, now, entry.observedAt);
      if (!timing.expired) shortestRemaining = Math.min(shortestRemaining, timing.remainingMs);
    }
    if (!Number.isFinite(shortestRemaining)) return;
    const stepMs = shortestRemaining <= 65_000 ? 5_000 : 30_000;
    const timer = setTimeout(
      () => setSetupClockTick((value) => value + 1),
      Math.min(stepMs, Math.max(1_000, shortestRemaining)),
    );
    return () => clearTimeout(timer);
  }, [setupClockTick, visibleSetups]);
  const [answers, setAnswers] = useState<ReadonlyMap<string, ApprovalNoticeAnswer>>(
    () => new Map(),
  );
  // Each hide also drops keys for requests that are gone, so the set holds
  // only pending requests.
  const hide = useCallback((keys: readonly string[]): void => {
    setHiddenKeys((current) => {
      const pending = new Set([...waits, ...ciApprovals, ...setups].map((entry) => entry.key));
      const next = new Set([...current, ...keys].filter((key) => pending.has(key)));
      return next.size === current.size && [...next].every((key) => current.has(key))
        ? current
        : next;
    });
  }, [waits, ciApprovals, setups]);
  const onHide = useCallback((wait: OperatorWait): void => hide([wait.key]), [hide]);
  const onHideAll = useCallback((): void => {
    hide([...waits.filter(isApprovalNoticeWait), ...ciApprovals, ...setups].map((entry) => entry.key));
  }, [hide, waits, ciApprovals, setups]);
  // A sent answer keeps its notice busy until `respond` settles. Each change
  // drops keys for requests that are gone.
  const setAnswer = useCallback((key: string, answer: ApprovalNoticeAnswer): void => {
    setAnswers((current) => {
      const pending = new Set(waits.map((wait) => wait.key));
      const next = new Map([...current].filter(([entryKey]) => pending.has(entryKey)));
      next.set(key, answer);
      return next;
    });
  }, [waits]);
  const onAnswer = useMemo(() => respond
    ? (wait: OperatorWait, choice: ApprovalChoice): void => {
        setAnswer(wait.key, { busyLabel: choice.busyLabel });
        Promise.resolve()
          .then(() => respond(wait, choice.buildResponse()))
          .then(() => {
            // `respond` re-reads the queue, so a request that is gone has
            // already taken its card with it. One still listed gets its
            // answers back rather than a busy card that never clears.
            setAnswer(wait.key, {
              busyLabel: choice.busyLabel,
              error: APPROVAL_STILL_OPEN_MESSAGE,
            });
          })
          .catch((cause: unknown) => {
            // Without Electron's "Error invoking remote method …" wrapper.
            const reason = cleanComposerErrorMessage(
              cause instanceof Error ? cause.message : String(cause),
            );
            // Named as a failure, or it reads as the request's own text.
            setAnswer(wait.key, {
              busyLabel: choice.busyLabel,
              error: `Could not answer: ${reason}`,
            });
          });
      }
    : undefined, [respond, setAnswer]);
  return useMemo(() => {
    const shownCiApprovals = ciApprovals.filter(({ key }) => !hiddenKeys.has(key)).map((entry) => ({
      ...entry,
      approvable: reviewCiDeployment !== undefined
        && threadTodoCiDeploymentReviewRequest(entry.todo, entry.approval) !== undefined,
    }));
    const ciTexts = [...new Set(shownCiApprovals.flatMap(({ todo, approval, approvable }) =>
      ciApprovalNoticeTexts(todo, approval, approvable)))];
    return [
      ...buildApprovalNotices({
        waits, selectedThreadKey, hiddenKeys, threadTitleForKey, onReview, onHide, onHideAll,
        ...(onAnswer ? { onAnswer, answers } : {}),
      }),
      ...visibleSetups
        .map(({
          key, threadKey, project, origin, originTitle, selfApprovalRefused,
          federationTarget, ownerLabel, createdAt, expiresAt, ownerNow, observedAt,
        }): AppNoticeToastNotice => {
          const timing = computeSetupTiming({ createdAt, expiresAt, ownerNow }, Date.now(), observedAt);
          const ownerTitle = originTitle?.trim();
          const projectName = project.replace(/^directory:/, "").split(/[\\/]/).filter(Boolean).at(-1);
          return {
            id: approvalNoticeId(key),
            title: "Setup proposal waiting",
            message: [
              federationTarget ? `Configure PwrAgent on ${ownerLabel}` : "Configure PwrAgent on this machine",
              projectName,
              `Local deadline: ${formatSetupLocalDeadline(timing.localDeadlineMs)} (${formatSetupRemainingTime(timing.remainingMs)})`,
              selfApprovalRefused && SELF_APPROVAL_WARNING,
            ].filter(Boolean).join("\n"),
            ...(federationTarget ? { facts: [{ label: "Machine", value: ownerLabel }] } : {}),
            tone: "warning",
            autoDismiss: false,
            dismissLabel: "Hide notice on this screen. The proposal stays open in its thread and is not denied or expired.",
            dismissGroup: {
              key: "operator-approvals", label: "approval notices", actionLabel: "Hide all", onDismissAll: onHideAll,
            },
            threadLink: {
              ...origin,
              title: ownerTitle || threadTitleForKey(threadKey),
              ...(ownerTitle ? { titleOrigin: "owner" as const } : {}),
              ...(federationTarget ? { instanceId: federationTarget.instanceId } : {}),
            },
            actions: [{
              label: "Review", tone: "primary",
              onClick: () => {
                if (onReviewThread) {
                  onReviewThread({
                    ...origin,
                    ...(federationTarget ? { instanceId: federationTarget.instanceId } : {}),
                  });
                } else if (federationTarget) {
                  threadLinks?.show({
                    ...origin,
                    instanceId: federationTarget.instanceId,
                    title: ownerTitle || threadTitleForKey(threadKey),
                  });
                } else {
                  void getDesktopApi()?.openThreadInMainWindow?.(origin);
                }
              },
            }],
            onDismiss: () => hide([key]),
          };
        }),
      ...shownCiApprovals.map(({ key, todo, approval, approvable }) => toCiApprovalNotice(key, todo, approval,
        threadTitleForKey, ciTexts, () => hide([key]), onHideAll,
        approvable && reviewCiDeployment
          ? {
              confirming: confirmingKey === key,
              running: runningTodoIds.has(todo.id),
              ...(ciErrors.has(key) ? { error: ciErrors.get(key) } : {}),
              onConfirm: () => {
                setCiError(key, undefined);
                setConfirmingKey(key);
              },
              onCancel: () => setConfirmingKey(undefined),
              onApprove: () => {
                setConfirmingKey(undefined);
                void reviewCiDeployment(todo, approval).catch((cause: unknown) => {
                  const reason = cleanComposerErrorMessage(cause instanceof Error ? cause.message : String(cause));
                  setCiError(key, `Could not approve: ${reason}`);
                });
              },
            }
          : undefined)),
    ];
  }, [
    waits, selectedThreadKey, hiddenKeys, threadTitleForKey, onReview, onReviewThread, threadLinks, onHide, onHideAll,
    onAnswer, answers, ciApprovals, visibleSetups, setupClockTick, hide, reviewCiDeployment, confirmingKey, runningTodoIds, ciErrors, setCiError,
  ]);
}
