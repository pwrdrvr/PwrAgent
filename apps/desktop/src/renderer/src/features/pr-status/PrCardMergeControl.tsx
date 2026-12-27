import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { PrSummary, ThreadPullRequestMergeTarget } from "@pwragent/shared/contracts/navigation";
import {
  THREAD_TODO_MERGE_METHOD_LABELS,
  type ThreadTodoMergeMethod,
} from "@pwragent/shared/contracts/thread-todos";
import { resolveCheckState, resolveLifecycleState } from "@pwragent/shared/pull-request-rollup";
import {
  canBypassPullRequestProtection,
  githubStackMergeNote,
  resolveGithubStackMergePlan,
  type GithubStackMergePlan,
} from "@pwragent/shared/pull-request-merge-offer";
import type { CompactStackMembership } from "@pwragent/shared/stacks/stack-status";
import { PendingSpinner } from "../../components/PendingSpinner";
import { CheckIcon, ChevronDownIcon, MergeIcon, MergeQueueIcon } from "../../icons";
import { isTooltipTextClipped } from "../../lib/DataTooltipLayer";
import { useViewportTooltip, type TooltipKeep } from "../../lib/useViewportTooltip";
import type { PrCardMerge } from "./pull-request-merge-context";
import { usePullRequestMergeOffer } from "./usePullRequestMergeOffer";

type Phase =
  | { kind: "idle" }
  | { kind: "methods" }
  | { kind: "confirm"; method: ThreadTodoMergeMethod; remember: boolean }
  | { kind: "running" };

/** The question a merge asks before it runs, shared with the merge dialog. */
export function pullRequestMergeQuestion(
  pr: PrSummary,
  action: { queue: string } | { method: ThreadTodoMergeMethod },
  stack?: GithubStackMergePlan,
): string {
  const into = pr.baseRefName ? ` into ${pr.baseRefName}` : "";
  if ("queue" in action) {
    if (stack?.kind === "with_layers_below") {
      const branch = stack.trunk ?? pr.baseRefName;
      return `Add ${stack.count} PRs from its GitHub stack to the ${action.queue}${branch ? ` for ${branch}` : ""}?`;
    }
    return `Add #${pr.number} to the ${action.queue}${pr.baseRefName ? ` for ${pr.baseRefName}` : ""}?`;
  }
  if (stack?.kind === "with_layers_below") {
    // GitHub lands the stack on its trunk; the PR's own base is the layer below.
    const trunk = stack.trunk ? ` into ${stack.trunk}` : into;
    return `${THREAD_TODO_MERGE_METHOD_LABELS[action.method].verb} ${stack.count} PRs from its GitHub stack${trunk}?`;
  }
  return `${THREAD_TODO_MERGE_METHOD_LABELS[action.method].verb} #${pr.number}${into}?`;
}

/**
 * What merging `pr` does with its GitHub stack's open lower layers, as the
 * card and the merge dialog show it. See `resolveGithubStackMergePlan`.
 */
export function pullRequestStackMergePlan(
  stack: CompactStackMembership | undefined,
  thread: ThreadPullRequestMergeTarget,
): GithubStackMergePlan | undefined {
  return resolveGithubStackMergePlan({ member: stack, remote: thread.federationTarget?.scope === "remote" });
}

/** A merge button's label: a stack merge says how many PRs it lands. */
export function pullRequestMergeButtonLabel(method: ThreadTodoMergeMethod, stack: GithubStackMergePlan | undefined): string {
  const label = THREAD_TODO_MERGE_METHOD_LABELS[method].button;
  return stack?.kind === "with_layers_below" ? `${label} ${stack.count} PRs` : label;
}

/** One line when the head's checks have not passed or branch protection blocks merging. */
export function pullRequestMergeCheckWarning(pr: PrSummary): string | undefined {
  const checks = resolveCheckState(pr);
  const blocked = pr.mergeProtectionBlocked === true;
  if (checks === "failing") {
    return blocked
      ? "Checks are failing and branch protection blocks this merge."
      : "Checks are failing.";
  }
  if (checks === "pending" || pr.checksStillRunning) {
    return blocked
      ? "Checks are still running and branch protection blocks this merge."
      : "Checks are still running.";
  }
  if (blocked) return "Branch protection blocks this merge.";
  return undefined;
}

function MergeReason({ reason, interactive }: { reason: string; interactive: boolean }) {
  const ref = useRef<HTMLSpanElement>(null);
  const { show, hide, tooltipNode } = useViewportTooltip({ className: "viewport-tooltip data-tooltip-layer" });
  // Hover cards keep keyboard focus on their trigger. Reveal clipped text
  // there too, including when a hold arrives after the trigger gained focus.
  useEffect(() => {
    const node = ref.current;
    const card = node?.closest('[role="tooltip"]');
    if (!node || !card || interactive) return;
    const reveal = () => {
      const trigger = document.activeElement;
      if (trigger?.matches(":focus-visible")
        && trigger.getAttribute("aria-describedby")?.split(/\s+/).includes(card.id)
        && isTooltipTextClipped(node)) {
        show(node, reason);
      }
    };
    reveal();
    document.addEventListener("focusin", reveal);
    return () => {
      document.removeEventListener("focusin", reveal);
      hide();
    };
  }, [hide, interactive, reason, show]);
  return (
    <>
      <span
        ref={ref}
        className="pr-status-card__merge-status pr-status-card__merge-reason tooltip-target"
        data-tooltip={reason}
        data-tooltip-clip
        data-tooltip-if-clipped
        tabIndex={interactive ? 0 : undefined}
      >
        {reason}
      </span>
      {tooltipNode}
    </>
  );
}

function unavailableReason(pr: PrSummary): string {
  const state = resolveLifecycleState(pr);
  if (state === "merged") return "Merged";
  if (state === "closed") return "Closed";
  if (pr.viewerCanMerge === false) return "No merge permission";
  if (pr.reviewState === "draft" || pr.state === "draft") return "Draft";
  if (pr.mergeState === "conflicting") return "Resolve conflicts first";
  if (pr.mergeQueue) return "Already queued";
  return "Merge unavailable";
}

/**
 * The sidebar PR card's footer with its merge control: the to-do card's
 * split pill (the label runs the project's method, the chevron lists the
 * repository's), then a confirmation. Everything stays inside the card. A
 * floating menu would take the pointer out of the hover card and close it.
 *
 * The merge row keeps its place on screen through every step: the button
 * that goes ahead sits at the row's right edge, where the pill's label was,
 * the question opens above the row, and the card is placed again around it.
 * A second click in the same spot confirms.
 *
 * Like Copy URL and Detach, these are pointer shortcuts out of the Tab
 * order; the chip's menu offers the same merge through a dialog.
 */
export function PrCardMergeControl(props: PrCardMerge & {
  pr: PrSummary;
  /** Copy URL, Detach: the footer's other buttons. */
  trailing: ReactNode;
  /** The PR's stack membership, which says whether a merge lands layers below it. */
  stack?: CompactStackMembership;
  /** The card's height changed, so it must be placed again, keeping `keep` in place. */
  onLayoutChange: (keep?: TooltipKeep) => void;
  /** Keep controls in the Tab order and exposed to assistive tech (paged artifact card). */
  interactive?: boolean;
}) {
  const { pr, service, onLayoutChange, interactive = false } = props;
  const buttonTabIndex = interactive ? 0 : -1;
  const offer = usePullRequestMergeOffer(pr, props.thread, service);
  // GitHub's asynchronous merge lands the open layers below, queued or not.
  const stackPlan = offer.kind === "merge" || offer.kind === "queue"
    ? pullRequestStackMergePlan(props.stack, props.thread)
    : undefined;
  // A terminal card starts compact. Once open, keep its slot through closure.
  const nonterminal = resolveLifecycleState(pr) === "open";
  const [reserved, setReserved] = useState(nonterminal);
  if (nonterminal && !reserved) setReserved(true);
  const reason = offer.kind === "held" ? `Merge waits for ${offer.waitingFor.join("; ")}`
    : offer.kind === "never_merge" ? "Merging off in Forge Automation"
    : offer.kind === "none" ? unavailableReason(pr)
    : stackPlan?.kind === "merge_below_first" ? githubStackMergeNote(stackPlan, pr.number)
    : undefined;
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [bypassChecks, setBypassChecks] = useState(false);
  useEffect(() => { setBypassChecks(false); }, [pr.url]);
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);
  const mergeRowRef = useRef<HTMLDivElement>(null);
  // Where the merge row sat on screen when one of its buttons was pressed.
  const heldRowTop = useRef<number | undefined>(undefined);
  const holdRow = (): void => {
    heldRowTop.current = mergeRowRef.current?.getBoundingClientRect().top;
  };
  const step = (next: Phase): void => {
    holdRow();
    if (next.kind !== "confirm") setBypassChecks(false);
    setPhase(next);
  };
  const bypassAllowed = offer.kind === "merge" && !stackPlan && canBypassPullRequestProtection(pr);
  // A card near the window's bottom edge has to move up as it grows.
  const layoutKey = `${phase.kind}|${offer.kind}|${stackPlan?.kind ?? ""}|${bypassAllowed ? "bypass" : ""}`;
  const firstLayout = useRef(true);
  useLayoutEffect(() => {
    if (firstLayout.current) {
      firstLayout.current = false;
      return;
    }
    const row = mergeRowRef.current;
    const top = heldRowTop.current;
    heldRowTop.current = undefined;
    onLayoutChange(row && top !== undefined ? { element: row, top } : undefined);
  }, [layoutKey, onLayoutChange]);

  const run = (method: ThreadTodoMergeMethod, remember: boolean, bypass: boolean): void => {
    step({ kind: "running" });
    void service.merge({
      thread: props.thread, threadLink: props.threadLink, pr, method, rememberMethod: remember,
      ...(bypass ? { bypassChecks: true } : {}),
      ...(stackPlan?.kind === "with_layers_below" ? { mergeOpenLayersBelow: stackPlan.below } : {}),
    }).finally(() => {
      if (mounted.current) setPhase({ kind: "idle" });
    });
  };

  const confirm = phase.kind === "confirm" && (offer.kind === "merge" || offer.kind === "queue") ? phase : undefined;
  let question: ReactNode = null;
  let control: ReactNode = null;
  if (confirm) {
    const warning = pullRequestMergeCheckWarning(pr);
    const plan = stackPlan;
    question = (
      <div className="pr-status-card__confirm">
        <span className="pr-status-card__confirm-question">
          {pullRequestMergeQuestion(pr, offer.kind === "queue" ? { queue: offer.noun } : { method: confirm.method }, plan)}
        </span>
        {plan ? <span className="pr-status-card__confirm-warning">{githubStackMergeNote(plan, pr.number)}</span> : null}
        {warning ? <span className="pr-status-card__confirm-warning">{warning}</span> : null}
        {bypassAllowed ? (
          <label className="composer__checkbox pr-status-card__confirm-bypass">
            <input
              checked={bypassChecks}
              tabIndex={buttonTabIndex}
              type="checkbox"
              onChange={(event) => setBypassChecks(event.currentTarget.checked)}
            />
            <span>Bypass branch protection and required checks</span>
          </label>
        ) : null}
      </div>
    );
    control = (
      <>
        <button
          type="button"
          tabIndex={buttonTabIndex}
          className="button thread-todo-card__button thread-todo-card__button--quiet"
          onClick={() => step({ kind: "idle" })}
        >
          Cancel
        </button>
        <button
          type="button"
          tabIndex={buttonTabIndex}
          className="button button--primary thread-todo-card__button"
          onClick={() => run(confirm.method, confirm.remember, bypassAllowed && bypassChecks)}
        >
          {offer.kind === "queue" ? <MergeQueueIcon size={12} /> : <MergeIcon size={12} />}
          {offer.kind === "queue"
            ? plan?.kind === "with_layers_below" ? `Add ${plan.count} PRs to queue`
              : offer.noun === "merge train" ? "Add to merge train" : "Add to queue"
            : plan?.kind === "with_layers_below" ? pullRequestMergeButtonLabel(confirm.method, plan)
            : THREAD_TODO_MERGE_METHOD_LABELS[confirm.method].verb}
        </button>
      </>
    );
  } else if (phase.kind === "running") {
    control = (
      <span className="pr-status-card__merge-status">
        <PendingSpinner pairing="paired" size="sm" />
        {offer.kind === "queue"
          ? offer.noun === "merge train" ? "Adding to merge train…" : "Adding to queue…"
          : "Merging…"}
      </span>
    );
  } else if (offer.kind === "loading") {
    control = (
      <span className="pr-status-card__merge-checking">
        <PendingSpinner pairing="paired" size="sm" />
        Checking merge…
      </span>
    );
  } else if (reason) {
    control = <MergeReason reason={reason} interactive={interactive} />;
  } else if (offer.kind === "queue") {
    const noun = offer.noun;
    control = (
      <button
        type="button"
        tabIndex={buttonTabIndex}
        className="button button--primary thread-todo-card__button"
        onClick={() => step({ kind: "confirm", method: "squash", remember: false })}
      >
        <MergeQueueIcon size={12} />
        {offer.again ? `Add to ${noun} again`
          : stackPlan?.kind === "with_layers_below" ? `Add ${stackPlan.count} PRs to ${noun}` : `Add to ${noun}`}
      </button>
    );
  } else if (offer.kind === "merge" && offer.methods.length === 1) {
    control = (
      <button
        type="button"
        tabIndex={buttonTabIndex}
        className="button button--primary thread-todo-card__button"
        onClick={() => step({ kind: "confirm", method: offer.method, remember: false })}
      >
        <MergeIcon size={12} />
        {pullRequestMergeButtonLabel(offer.method, stackPlan)}
      </button>
    );
  } else if (offer.kind === "merge") {
    const open = phase.kind === "methods";
    control = (
      <div className={`todo-split${open ? " todo-split--open" : ""}`}>
        <div className="todo-split__pill">
          <button
            type="button"
            tabIndex={buttonTabIndex}
            className="todo-split__chevron"
            aria-label="Merge options"
            aria-expanded={open}
            onClick={() => step(open ? { kind: "idle" } : { kind: "methods" })}
          >
            <ChevronDownIcon size={12} />
          </button>
          <button
            type="button"
            tabIndex={buttonTabIndex}
            className="todo-split__primary"
            onClick={() => step({ kind: "confirm", method: offer.method, remember: false })}
          >
            <MergeIcon size={12} />
            {pullRequestMergeButtonLabel(offer.method, stackPlan)}
          </button>
        </div>
      </div>
    );
  }

  return (
    // The merge gets its own row: beside Copy URL and Detach it needs about
    // 290px of the card's 256.
    <div
      className="pr-status-card__actions pr-status-card__actions--merge"
      aria-live={interactive ? "polite" : "off"}
    >
      {question}
      {reserved ? (
        <div
          ref={mergeRowRef}
          className="pr-status-card__merge-row"
          role="group"
          aria-label="Merge"
          aria-busy={offer.kind === "loading"}
          aria-hidden={!interactive && !reason && offer.kind !== "loading" ? true : undefined}
        >
          {control}
        </div>
      ) : null}
      {phase.kind === "methods" && offer.kind === "merge" ? (
        <div className="pr-status-card__methods" aria-hidden={!interactive}>
          <span className="pr-status-card__section-title">Merge with</span>
          {offer.methods.map((method) => (
            <button
              key={method}
              type="button"
              tabIndex={buttonTabIndex}
              className="pr-status-card__method"
              onClick={() => step({ kind: "confirm", method, remember: true })}
            >
              <span className="pr-status-card__method-check">
                {method === offer.method ? <CheckIcon size={12} /> : null}
              </span>
              <span className="pr-status-card__method-label">
                {THREAD_TODO_MERGE_METHOD_LABELS[method].menu}
              </span>
              <span className="pr-status-card__method-description">
                {THREAD_TODO_MERGE_METHOD_LABELS[method].description}
              </span>
            </button>
          ))}
        </div>
      ) : null}
      <div className="pr-status-card__links" aria-hidden={!interactive}>{props.trailing}</div>
    </div>
  );
}
