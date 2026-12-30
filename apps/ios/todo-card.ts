import {
  todoActionDispatch, todoCheckDispatch, todoDeployDispatch, todoResolveDispatch, tuple,
  type openViewer,
} from "../../packages/federation/relay/viewer";
import { sanitizeUserVisibleErrorText } from "../../packages/shared/src/connect-display-labels";
import type { DetCbor } from "../../packages/shared/src/contracts/pwf3";
import type { Computer, Review, Thread } from "./dashboard";
import { forgeLink, type ReviewLink } from "./forge-links";
import { toast } from "./toast";
import { drawTodo, failureText, madeRevision, outdated, replaceTodo, todoRequest, todoState } from "./todo-actions";
import { offerUndo, type UndoPort } from "./todo-undo";
import { type ConnectTodo, type ConnectTodoStep } from "./todos";

type Viewer = Awaited<ReturnType<typeof openViewer>>;
type Fields = Map<number, DetCbor>;

const text = (value: DetCbor | undefined) => typeof value === "string" ? value : undefined;

const badges: Record<NonNullable<ConnectTodo["action"]>["type"], string> = {
  start_review: "Review", merge_pull_request: "Merge PR", approve_ci: "GHA Approval", start_thread: "Start thread",
  send_message: "Message", mark_dependency_done: "Waiting on you", add_forge_hands_off_rule: "Forge rule",
};
/** What the button does, where its computer sent no words for it. */
const verbs: typeof badges = {
  start_review: "Start review", merge_pull_request: "Merge PR", approve_ci: "Approve", start_thread: "Start thread",
  send_message: "Send message", mark_dependency_done: "Release wait", add_forge_hands_off_rule: "Add rule",
};
export const todoBadge = ({ action }: ConnectTodo) => action ? badges[action.type] ?? "To-do" : "To-do";
const primaryLabel = ({ action }: ConnectTodo) => !action ? "Done" : action.label || verbs[action.type] || "Run";

/** The pull request a card names, as its computer wrote it: a URL, or only its number. */
export function todoReview({ action }: ConnectTodo): { label: string; link?: ReviewLink } | undefined {
  const named = action?.pullRequest;
  if (!named) return;
  let url: URL | undefined;
  try { url = new URL(named); } catch { /* A number, or a repository. */ }
  const found = url && forgeLink(url);
  return found ? { label: found.label, link: found.review } : { label: /^\d+$/.test(named) ? "#" + named : named };
}

/** The attached review that a card is about. The computer that has the thread says how it stands. */
export function reviewFor(todo: ConnectTodo, reviews: readonly Review[] = []) {
  const named = todoReview(todo);
  if (!named) return;
  const { link } = named, same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const found = reviews.filter(pr => link ? pr.number === link.number && same(pr.provider, link.provider) && same(pr.org, link.org) && same(pr.repo, link.repo)
    : named.label === "#" + pr.number);
  // A number alone can mean a review in each of several repositories.
  return found.length === 1 ? found[0] : undefined;
}

/** What stands between a review and its merge, worst first, or that nothing seems to. */
export function mergeState(pr: Review): { text: string; warn: boolean } {
  if (pr.lifecycle === "merged") return { text: "Already merged", warn: true };
  if (pr.lifecycle === "closed") return { text: "Closed without a merge", warn: true };
  const found = [
    pr.merge === "conflicting" && "Merge conflicts",
    pr.checks === "failing" && "Checks failing",
    (pr.running || pr.checks === "pending") && "Checks still running",
    pr.review === "changes_requested" && "Changes requested",
    pr.review === "draft" && "Draft",
  ].filter(Boolean);
  if (found.length) return { text: found.join(" · "), warn: true };
  return { text: [pr.checks === "passing" && "Checks passing", pr.review === "approved" && "Approved"].filter(Boolean).join(" · ")
    || (pr.merge === "mergeable" ? "No conflicts" : "Status unknown"), warn: false };
}

// Older Dreaming drafts print both an unknown cost and a sub-cent
// sample as zero. Leave the actual command prompt untouched.
export function sampledCost(text: string) {
  return text.replace(/(sampled runs in 7 days · )0\.00 USD/u, "$1cost unmeasured or below $0.01");
}

function confirmation(todo: ConnectTodo, handlers: TodoCardHandlers) {
  const { action } = todo;
  if (action?.type === "merge_pull_request") {
    const review = todoReview(todo);
    return primaryLabel(todo) + (review ? " " + review.label : "") + "?";
  }
  if (action?.type === "approve_ci") {
    const first = action.ciApprovals?.[0];
    return "Approve " + (first?.environments.join(", ") || "deployment") + (first?.repository ? " on " + first.repository : "") + "?";
  }
  if (action?.type === "start_thread") {
    const access = action.executionMode ?? "inherit";
    const native = action.nativeAccessMode && action.nativeAccessMode !== "none" ? " · " + action.nativeAccessMode : "";
    const repair = handlers.confirmRepair || action.label === "Start repair";
    if (!repair && access === "default" && !native) return;
    const mode = access === "inherit" ? "Inherit from source thread (may include Full Access)"
      : access === "full-access" ? "Full Access" : access === "default" ? "Default access" : "Automatic";
    const start = repair ? "Start one repair in " + (todo.project ?? "this project") : "Start this thread";
    return start + " on " + handlers.hostLabel + "? Access · " + mode + native
      + (access === "full-access" ? ". It can change anything on that computer without asking." : "");
  }
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, words = "", className = "") {
  const node = document.createElement(tag);
  if (words) node.textContent = words;
  if (className) node.className = className;
  return node;
}

export type TodoCardHandlers = {
  hostLabel: string;
  confirmRepair?: boolean;
  /** A gateway may lose this owner while the command is being prepared. */
  current?(): boolean;
  viewer: Viewer | undefined;
  /** False when the card's own computer accepts no changes from here. */
  writable?: boolean;
  /** False while the card's own computer does not answer, although its gateway does. */
  reachable?: boolean;
  showThreadLink: boolean;
  /** The review a merge is about, as last reported. */
  review?: Review;
  onReview?: () => void;
  /** Opens the whole of a prompt that the list cut. */
  onWhole?: () => void;
  /** An inbox card shares its revision with the surrounding detail sections. */
  onRefreshDetail?: () => void;
  /** Whether the person is still where this card is. An action can take minutes. */
  here: () => boolean;
  onOpenThread: (host: Computer, thread: Thread, problem?: string) => void;
  onRefresh: () => void;
  /** Takes back a dismissal. It can be used after this card and its screen are gone. */
  undo?: UndoPort;
};

// Ordinary steps are work for the destination only on handoffs.
// Keep this projection in sync with threadTodoBlockingItems.
function needsSteps({ action, items }: ConnectTodo) {
  const handoff = action?.type === "start_thread" || action?.type === "send_message";
  return items.some(step => !step.checked && (!handoff || step.prerequisite));
}

/** One to-do. Its state is shared by every screen that shows it, so drawing it again loses nothing. */
export function renderTodoCard(initial: ConnectTodo, handlers: TodoCardHandlers): HTMLElement {
  const card = el("section", "", "todo-card"), state = todoState(initial), { remote } = initial;
  card.dataset.todoId = initial.id;
  const owner = remote ?? initial.host.id, { hostLabel } = handlers;
  const allowed = () => !!handlers.viewer && (handlers.viewer.scopes & 15) === 15 && handlers.writable !== false && handlers.reachable !== false;
  /** Why nothing here can be tapped, in words. */
  const blocked = () => state.todo.running ? "Running on " + hostLabel + "…"
    : !handlers.viewer || handlers.reachable === false ? hostLabel + " isn’t connected. You can act on this when it reconnects."
      : !allowed() ? "This iPhone can read this, but not change it." : undefined;

  /** Keep the card busy through receipt application. Hashing the command
   * yields too: a newer list can retire this snapshot before dispatch. */
  async function send(todo: ConnectTodo, asks: unknown[], waiting: string, make: (id: string, created: number) => Promise<Fields>,
    accept: (receipt: Fields) => void, stepId?: string) {
    const { viewer } = handlers;
    if (state.todo !== todo || state.busy || state.settled || !viewer || blocked()) return;
    const request = JSON.stringify([todo.updatedAt, todo.backend, todo.threadId, ...asks]);
    Object.assign(state, { busy: true, sending: stepId, confirming: undefined, message: waiting, failed: false, carry: false });
    drawTodo(state);
    let receipt: Fields | undefined;
    try {
      const { id, created } = todoRequest(state, request);
      const command = await make(id, created);
      if (state.todo !== todo || blocked() || handlers.current?.() === false) {
        state.failed = true;
        state.message = "The connection or to-do changed. Nothing was sent.";
        return;
      }
      receipt = await viewer.read("command.dispatch", command, remote);
      state.requests.delete(request);
      state.message = "";
    } catch (error) {
      if (state.todo !== todo) return;
      Object.assign(state, { failed: true, message: failureText(error, hostLabel) });
      state.carry = outdated(error);
    } finally {
      state.sending = undefined;
      state.busy = false;
      if (receipt) accept(receipt);
      drawTodo(state);
      handlers.onRefresh();
    }
  }

  function primary(todo: ConnectTodo) {
    if (needsSteps(todo) || (confirmation(todo, handlers) && state.confirming !== todo)) return;
    const { action } = todo, label = primaryLabel(todo);
    const thread = { id: todo.threadId, backend: todo.backend };
    const waiting = "Working on " + hostLabel + "…", accept = (receipt: Fields) => completed(todo, label, receipt);
    // Retry identity follows the command, even when the inbox supplies a
    // longer prompt or a different label than the list.
    if (action?.type === "approve_ci") {
      const url = action.ciApprovals?.[0]?.url;
      if (!url) return;
      void send(todo, ["todo.deploy", url], waiting, (id, created) =>
        todoDeployDispatch(owner, thread, id, created, todo.id, todo.updatedAt, url), accept);
      return;
    }
    const actionId = !action ? "done" : action.type === "merge_pull_request" && action.mergeMethod
      ? "merge_pull_request:" + action.mergeMethod : action.type;
    const start = action?.type === "start_thread"
      ? tuple("default", "daybreakBlue", action.promptHash!, action.executionMode ?? "inherit", action.nativeAccessMode ?? "none")
      : undefined;
    void send(todo, ["todo.action", actionId, start && [...start]], waiting, (id, created) =>
      todoActionDispatch(owner, thread, id, created, todo.id, todo.updatedAt, actionId, start), accept);
  }

  function completed(todo: ConnectTodo, label: string, receipt: Fields) {
    const { action } = todo;
    const result = receipt.get(9), started = result instanceof Map ? result.get(2) : undefined;
    const said = (result instanceof Map ? text(result.get(3)) : undefined) || (action ? label + " · Done" : "Done · " + todo.title);
    // Running status can arrive first. Only another revision can offer
    // the next action (for example a second deployment).
    if (state.todo.updatedAt === todo.updatedAt) Object.assign(state, { settled: true, message: said });
    const id = started instanceof Map ? text(started.get(2)) : undefined, backend = started instanceof Map ? text(started.get(1)) : undefined;
    if (!(started instanceof Map) || !id || !backend || text(started.get(3))) return toast(said);
    const failure = text(started.get(5));
    const problem = failure && "Setup failed on " + hostLabel + ". " + sanitizeUserVisibleErrorText(failure);
    const open = () => handlers.onOpenThread(todo.host, { id, backend, title: action?.targetThreadTitle || todo.title, remote }, problem);
    // It never takes a person away from what they went on to do.
    if (handlers.here()) open();
    else toast(problem ?? "Started · " + (action?.targetThreadTitle || todo.title), { action: { label: "Open", run: open }, warn: !!problem });
  }

  function dismiss(todo: ConnectTodo) {
    // A finger does not focus a button. VoiceOver and a keyboard do.
    const focus = card.contains(document.activeElement);
    const thread = { id: todo.threadId, backend: todo.backend };
    void send(todo, ["dismiss"], "Dismissing…", (id, created) => todoResolveDispatch(owner, thread, id, created, todo.id, todo.updatedAt), receipt => {
      if (state.todo.updatedAt === todo.updatedAt) Object.assign(state, { settled: true, message: "Dismissed" });
      const made = madeRevision(receipt), { undo } = handlers;
      if (made === undefined || !undo?.link()) return toast("Dismissed · " + todo.title);
      offerUndo(todo, made, hostLabel, undo, focus);
    });
  }

  function check(todo: ConnectTodo, step: ConnectTodoStep) {
    const thread = { id: todo.threadId, backend: todo.backend }, checked = !step.checked;
    void send(todo, ["step", step.id, checked], "", (id, created) =>
      todoCheckDispatch(owner, thread, id, created, todo.id + ":" + step.id, todo.updatedAt, checked), receipt => {
      // A different projection of the same revision can arrive in flight.
      // Keep its action and apply the receipt to the matching step only.
      const current = state.todo;
      if (current.updatedAt !== todo.updatedAt || current.backend !== todo.backend || current.threadId !== todo.threadId
        || !current.items.some(item => item.id === step.id)) return;
      const next = madeRevision(receipt);
      if (next !== undefined && next > current.updatedAt) replaceTodo(state, {
        ...current, updatedAt: next, items: current.items.map(item => item.id === step.id ? { ...item, checked } : item),
      });
    }, step.id);
  }

  function press(words: string, run: () => void, className: string, disabled = false) {
    const node = el("button", words, className);
    node.type = "button";
    node.disabled = disabled;
    node.onclick = () => { if (node.isConnected && card.contains(node)) run(); };
    return node;
  }

  function draw() {
    const { todo } = state;
    // The provider, model and other inbox sections come from one detail
    // read. A list refresh alone cannot authorize an action beside old facts.
    if (handlers.onRefreshDetail && (initial.updatedAt !== todo.updatedAt || initial.threadId !== todo.threadId
      || initial.backend !== todo.backend || initial.action?.type !== todo.action?.type)) {
      card.setAttribute("aria-busy", String(state.busy));
      card.replaceChildren(el("p", "This to-do changed.", "todo-sub"),
        press("Refresh to-do", handlers.onRefreshDetail, "todo-act", state.busy));
      return;
    }
    // Only a view that received the whole prompt may offer Start.
    const preview = todo.action?.type === "start_thread" && initial.action?.type === "start_thread"
      && !initial.action.promptHash && todo.updatedAt === initial.updatedAt;
    const action = preview || (handlers.onRefreshDetail && todo.action?.type === "send_message") ? initial.action : todo.action;
    const idle = !state.busy && !state.settled, why = blocked();
    const top = el("div", "", "todo-head");
    top.append(el("span", todoBadge(todo), "todo-badge todo-badge-" + (action?.type ?? "note")));
    if (action?.executionMode === "full-access") top.append(el("span", "Full Access", "todo-badge todo-badge-warn"));
    if (handlers.showThreadLink) {
      const meta = [todo.project, hostLabel].filter(Boolean).join(" · ");
      if (meta) top.append(el("small", meta, "todo-meta"));
    }
    const nodes: HTMLElement[] = [top, el("strong", todo.title, "todo-title")];
    // The list can learn a new thread name without changing the card.
    const threadTitle = initial.threadId === todo.threadId ? initial.threadTitle : todo.threadTitle;
    if (handlers.showThreadLink && threadTitle) {
      nodes.push(press(threadTitle + " ›", () => handlers.onOpenThread(todo.host,
        { id: todo.threadId, backend: todo.backend, title: threadTitle, remote }), "todo-thread-link"));
    }
    if (todo.detail) nodes.push(el("p", sampledCost(todo.detail), "todo-detail"));
    const named = todoReview(todo), sameReview = action?.pullRequest === initial.action?.pullRequest;
    const standing = sameReview && handlers.review ? mergeState(handlers.review) : undefined;
    if (named) {
      const words = named.label + (standing ? " · " + standing.text : "");
      nodes.push(sameReview && handlers.onReview ? press(words + " ›", handlers.onReview, "todo-review" + (standing?.warn ? " warn" : ""))
        : el("small", words, "todo-sub" + (standing?.warn ? " warn" : "")));
    }
    for (const approval of action?.ciApprovals ?? []) {
      nodes.push(el("small", [approval.workflowName || "GitHub Actions", approval.repository, approval.environments.join(", ")]
        .filter(Boolean).join(" · "), "todo-sub"));
    }
    if (action?.prompt) nodes.push(el("p", action.prompt, "todo-prompt"));
    if (todo.items.length) {
      const steps = el("div", "", "todo-steps");
      for (const step of todo.items) {
        // A tap shows at once, and goes back if the computer says no.
        const checked = step.checked !== (state.sending === step.id);
        const node = press("", () => check(todo, step), "todo-step" + (checked ? " checked" : ""), !idle || !!why);
        node.setAttribute("aria-pressed", String(checked));
        node.dataset.part = "step:" + step.id;
        const box = el("span", checked ? "☑" : "☐", "todo-box");
        box.setAttribute("aria-hidden", "true");
        node.append(box, el("span", step.text));
        if (step.prerequisite) node.append(el("small", "Required", "todo-req"));
        steps.append(node);
      }
      nodes.push(steps);
    }
    // Its computer's own last word on the card, unless something was tried here since.
    const said = state.message || (todo.error && idle ? sanitizeUserVisibleErrorText(todo.error) : "");
    if (said) {
      const feedback = el("p", said, state.failed || !state.message ? "todo-error" : "todo-feedback");
      feedback.setAttribute("role", "status");
      nodes.push(feedback);
    }

    const confirm = confirmation(todo, handlers), needs = needsSteps(todo);
    if (!preview && state.confirming === todo && confirm && idle && !why && !needs) {
      const box = el("div", "", "todo-confirm"), row = el("div", "", "todo-confirm-row");
      box.append(el("p", confirm, "todo-confirm-text"));
      if (action?.type === "merge_pull_request" && standing?.warn) box.append(el("p", standing.text + ".", "todo-error"));
      const cancel = press("Cancel", () => { state.confirming = undefined; drawTodo(state); }, "todo-act"), go = press(primaryLabel(todo), () => primary(todo), "primary todo-act");
      cancel.dataset.part = "cancel";
      go.dataset.part = "confirm";
      row.append(cancel, go);
      box.append(row);
      nodes.push(box);
    } else if (why && !state.settled) nodes.push(el("small", why, "todo-sub"));
    else if (!state.settled) {
      const actions = el("div", "", "todo-actions");
      if (action?.type === "start_thread" && !action.promptHash) {
        actions.append(handlers.onWhole ? press("Read the whole prompt", handlers.onWhole, "primary todo-act", !idle)
          : el("small", "Open on a computer to read the whole prompt", "todo-sub"));
      } else {
        const run = press(primaryLabel(todo), () => {
          if (!confirm) return primary(todo);
          state.confirming = todo;
          drawTodo(state);
        }, "primary todo-act", !idle || needs);
        run.dataset.part = "primary";
        actions.append(run);
      }
      const drop = press("Dismiss", () => dismiss(todo), "todo-dismiss todo-act", !idle);
      drop.dataset.part = "dismiss";
      actions.append(drop);
      if (needs) actions.append(el("small", "Check the required steps first.", "todo-sub todo-needs"));
      nodes.push(actions);
    }
    const active = document.activeElement as HTMLElement | null;
    const part = active && card.contains(active) ? active.dataset.part : undefined;
    card.setAttribute("aria-busy", String(state.busy));
    card.replaceChildren(...nodes);
    if (!part) return;
    const next = card.querySelector<HTMLElement>(`[data-part="${CSS.escape(part)}"]:not(:disabled)`)
      ?? card.querySelector<HTMLElement>(part === "primary" ? '[data-part="cancel"]' : '[data-part="primary"]:not(:disabled)');
    next?.focus({ preventScroll: true });
  }
  state.views.add({ node: card, draw });
  draw();
  return card;
}
