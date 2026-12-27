import {
  ReadError, todoActionDispatch, todoCheckDispatch, todoDeployDispatch, todoResolveDispatch, tuple,
  type openViewer,
} from "../../packages/federation/relay/viewer";
import { sanitizeUserVisibleErrorText } from "../../packages/shared/src/connect-display-labels";
import { WireErrorCode, type DetCbor } from "../../packages/shared/src/contracts/pwf3";
import type { Computer, Review, Thread } from "./dashboard";
import { forgeLink, type ReviewLink } from "./forge-links";
import { toast } from "./toast";
import { drawTodo, outdated, requestId, todoState } from "./todo-actions";
import { refusalText, type ConnectTodo, type ConnectTodoStep } from "./todos";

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

function confirmation(todo: ConnectTodo) {
  const { action } = todo;
  if (action?.type === "merge_pull_request") {
    const review = todoReview(todo);
    return primaryLabel(todo) + (review ? " " + review.label : "") + "?";
  }
  if (action?.type === "approve_ci") {
    const first = action.ciApprovals?.[0];
    return "Approve " + (first?.environments.join(", ") || "deployment") + (first?.repository ? " on " + first.repository : "") + "?";
  }
  if (action?.type === "start_thread" && action.executionMode === "full-access") {
    return "Start this thread with Full Access? It can change anything on that computer without asking.";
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
  /** Whether the person is still where this card is. An action can take minutes. */
  here: () => boolean;
  onOpenThread: (host: Computer, thread: Thread, problem?: string) => void;
  onRefresh: () => void;
};

/** One to-do. Its state is shared by every screen that shows it, so drawing it again loses nothing. */
export function renderTodoCard(todo: ConnectTodo, handlers: TodoCardHandlers): HTMLElement {
  const card = el("section", "", "todo-card"), state = todoState(todo), { remote } = todo;
  card.dataset.todoId = todo.id;
  const owner = remote ?? todo.host.id, thread = { id: todo.threadId, backend: todo.backend }, { hostLabel } = handlers;
  const allowed = () => !!handlers.viewer && (handlers.viewer.scopes & 15) === 15 && handlers.writable !== false && handlers.reachable !== false;
  /** Why nothing here can be tapped, in words. */
  const blocked = () => todo.running ? "Running on " + hostLabel + "…"
    : !handlers.viewer || handlers.reachable === false ? hostLabel + " isn’t connected. You can act on this when it reconnects."
      : !allowed() ? "This iPhone can read this, but not change it." : undefined;
  let sending: string | undefined;

  /** Send one command. What it asks for keeps its ID until the computer answers. */
  async function send(asks: string, waiting: string, make: (id: string) => Promise<Fields>): Promise<Fields | undefined> {
    const { viewer } = handlers;
    if (state.busy || state.settled || !viewer || blocked()) return;
    const request = JSON.stringify([asks, todo.updatedAt]);
    Object.assign(state, { busy: true, confirming: false, message: waiting, failed: false, carry: false });
    drawTodo(state);
    try {
      const receipt = await viewer.read("command.dispatch", await make(requestId(state, request)), remote);
      state.requests.delete(request);
      Object.assign(state, { busy: false, message: "" });
      return receipt;
    } catch (error) {
      const unheard = !(error instanceof ReadError) || error.code === WireErrorCode.ERR_PEER_DISCONNECTED || error.code === WireErrorCode.ERR_DEADLINE_EXCEEDED;
      Object.assign(state, { busy: false, failed: true, message: unheard && !(error instanceof ReadError && error.detail)
        // The same ID runs once at most, and never on a card that has changed.
        ? hostLabel + " didn’t confirm this. It is safe to try again. It won’t run twice."
        : refusalText(error, hostLabel) ?? hostLabel + " couldn’t do this. Try again." });
      if (outdated(error)) {
        state.requests.delete(request);
        state.carry = state.updatedAt === todo.updatedAt;
      }
      // The command can have run, or the card can be another one by now.
      handlers.onRefresh();
    } finally {
      sending = undefined;
      drawTodo(state);
    }
  }

  function settle(message: string) {
    // An approval can leave the card open with the next one. That is another version.
    const current = state.updatedAt === todo.updatedAt;
    Object.assign(state, { settled: current, failed: false, message: current ? message : "" });
    drawTodo(state);
    handlers.onRefresh();
  }

  async function primary() {
    const { action } = todo, label = primaryLabel(todo);
    const receipt = await send("primary", "Working on " + hostLabel + "…", async id => {
      const dispatch = (actionId: string, start?: Fields) => todoActionDispatch(owner, thread, id, Date.now(), todo.id, todo.updatedAt, actionId, start);
      if (action?.type === "approve_ci") {
        return todoDeployDispatch(owner, thread, id, Date.now(), todo.id, todo.updatedAt, action.ciApprovals![0]!.url);
      }
      if (action?.type === "start_thread") {
        return dispatch("start_thread", tuple("default", "daybreakBlue", action.promptHash!, action.executionMode ?? "inherit", action.nativeAccessMode ?? "none"));
      }
      return dispatch(!action ? "done" : action.type === "merge_pull_request" && action.mergeMethod ? "merge_pull_request:" + action.mergeMethod : action.type);
    });
    if (!receipt) return;
    const result = receipt.get(9), started = result instanceof Map ? result.get(2) : undefined;
    const said = (result instanceof Map ? text(result.get(3)) : undefined) || (action ? label + " · Done" : "Done · " + todo.title);
    settle(said);
    const id = started instanceof Map ? text(started.get(2)) : undefined, backend = started instanceof Map ? text(started.get(1)) : undefined;
    if (!(started instanceof Map) || !id || !backend || text(started.get(3))) return toast(said);
    const failure = text(started.get(5));
    const problem = failure && "Setup failed on " + hostLabel + ". " + sanitizeUserVisibleErrorText(failure);
    const open = () => handlers.onOpenThread(todo.host, { id, backend, title: action?.targetThreadTitle || todo.title, remote }, problem);
    // It never takes a person away from what they went on to do.
    if (handlers.here()) open();
    else toast(problem ?? "Started · " + (action?.targetThreadTitle || todo.title), { action: { label: "Open", run: open }, warn: !!problem });
  }

  async function dismiss() {
    if (!await send("dismiss", "Dismissing…", id => todoResolveDispatch(owner, thread, id, Date.now(), todo.id, todo.updatedAt))) return;
    settle("Dismissed");
    toast("Dismissed · " + todo.title);
  }

  async function check(step: ConnectTodoStep) {
    const checked = !step.checked;
    sending = step.id;
    const receipt = await send(JSON.stringify([step.id, checked]), "", id =>
      todoCheckDispatch(owner, thread, id, Date.now(), todo.id + ":" + step.id, todo.updatedAt, checked));
    if (!receipt) return;
    // The answer names the card's next version. Another step can go at once.
    const result = receipt.get(9), revision = result instanceof Map ? result.get(1) : undefined;
    step.checked = checked;
    if (revision instanceof Uint8Array && revision.length === 16) {
      const next = Number(new DataView(revision.buffer, revision.byteOffset).getBigUint64(0));
      if (next > todo.updatedAt) todo.updatedAt = state.updatedAt = next;
    }
    drawTodo(state);
    handlers.onRefresh();
  }

  function press(words: string, run: () => void, className: string, disabled = false) {
    const node = el("button", words, className);
    node.type = "button";
    node.disabled = disabled;
    node.onclick = run;
    return node;
  }

  function draw() {
    const { action } = todo, idle = !state.busy && !state.settled, why = blocked();
    const top = el("div", "", "todo-head");
    top.append(el("span", todoBadge(todo), "todo-badge todo-badge-" + (action?.type ?? "note")));
    if (action?.executionMode === "full-access") top.append(el("span", "Full Access", "todo-badge todo-badge-warn"));
    if (handlers.showThreadLink) {
      const meta = [todo.project, hostLabel].filter(Boolean).join(" · ");
      if (meta) top.append(el("small", meta, "todo-meta"));
    }
    const nodes: HTMLElement[] = [top, el("strong", todo.title, "todo-title")];
    if (handlers.showThreadLink && todo.threadTitle) {
      nodes.push(press(todo.threadTitle + " ›", () => handlers.onOpenThread(todo.host,
        { id: todo.threadId, backend: todo.backend, title: todo.threadTitle!, remote }), "todo-thread-link"));
    }
    if (todo.detail) nodes.push(el("p", todo.detail, "todo-detail"));
    const named = todoReview(todo), { review } = handlers, standing = review && mergeState(review);
    if (named) {
      const words = named.label + (standing ? " · " + standing.text : "");
      nodes.push(handlers.onReview ? press(words + " ›", handlers.onReview, "todo-review" + (standing?.warn ? " warn" : ""))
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
        const checked = step.checked !== (sending === step.id);
        const node = press("", () => void check(step), "todo-step" + (checked ? " checked" : ""), !idle || !!why);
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

    const confirm = confirmation(todo);
    if (state.confirming && confirm && idle && !why) {
      const box = el("div", "", "todo-confirm"), row = el("div", "", "todo-confirm-row");
      box.append(el("p", confirm, "todo-confirm-text"));
      if (action?.type === "merge_pull_request" && standing?.warn) box.append(el("p", standing.text + ".", "todo-error"));
      const cancel = press("Cancel", () => { state.confirming = false; drawTodo(state); }, "todo-act"), go = press(primaryLabel(todo), () => void primary(), "primary todo-act");
      cancel.dataset.part = "cancel";
      go.dataset.part = "confirm";
      row.append(cancel, go);
      box.append(row);
      nodes.push(box);
    } else if (why && !state.settled) nodes.push(el("small", why, "todo-sub"));
    else if (!state.settled) {
      const actions = el("div", "", "todo-actions");
      const needs = todo.items.some(step => step.prerequisite && !step.checked);
      if (action?.type === "start_thread" && !action.promptHash) {
        actions.append(handlers.onWhole ? press("Read the whole prompt", handlers.onWhole, "primary todo-act", !idle)
          : el("small", "Open on a computer to read the whole prompt", "todo-sub"));
      } else {
        const run = press(primaryLabel(todo), () => {
          if (!confirm) return void primary();
          state.confirming = true;
          drawTodo(state);
        }, "primary todo-act", !idle || needs);
        run.dataset.part = "primary";
        actions.append(run);
      }
      const drop = press("Dismiss", () => void dismiss(), "todo-dismiss todo-act", !idle);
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
