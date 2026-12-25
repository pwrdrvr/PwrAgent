import type { CodexSpeed } from "../../packages/shared/src/codex-speed";
import { WireErrorCode, type DetCbor } from "../../packages/shared/src/contracts/pwf3";
import {
  FALLBACK_PROJECT_UNAVAILABLE_LABEL,
  sanitizeProjectDisplayName,
  sanitizeUserVisibleErrorText,
} from "../../packages/shared/src/connect-display-labels";
import {
  fields, ReadError, todoActionDispatch, todoCheckDispatch, todoDeployDispatch, todoResolveDispatch, tuple,
  type openViewer,
} from "../../packages/federation/relay/viewer";
import type { Computer, Thread } from "./dashboard";

type Viewer = Awaited<ReturnType<typeof openViewer>>;
type Fields = Map<number, DetCbor>;

export type ConnectTodoStep = {
  id: string;
  text: string;
  checked: boolean;
  prerequisite: boolean;
};

export type ConnectTodoCiApproval = {
  url: string;
  repository: string;
  runId: number;
  workflowName?: string;
  environments: string[];
};

export type ConnectTodoAction = {
  type: "start_review" | "merge_pull_request" | "start_thread" | "send_message"
    | "mark_dependency_done" | "add_forge_hands_off_rule" | "approve_ci";
  label?: string;
  pullRequest?: string;
  mergeMethod?: "merge" | "squash" | "rebase";
  prompt?: string;
  promptHash?: Uint8Array;
  targetBackend?: string;
  targetThreadTitle?: string;
  executionMode?: "inherit" | "default" | "auto" | "full-access";
  nativeAccessMode?: string;
  ciApprovals?: ConnectTodoCiApproval[];
};

export type ConnectTodo = {
  host: Computer;
  /** The owner behind host, when it is another computer. */
  remote?: string;
  id: string;
  backend: string;
  threadId: string;
  threadTitle?: string;
  project?: string;
  title: string;
  detail?: string;
  kind: string;
  updatedAt: number;
  error?: string;
  running: boolean;
  action?: ConnectTodoAction;
  items: ConnectTodoStep[];
};

export type ConnectProjectTarget = {
  key: string;
  label: string;
  kind: "project" | "scratch";
  defaultBackend?: string;
  /** Where a thread opens. Absent where the project has no choice. */
  workspace?: "local" | "worktree";
  /** The project's environments, and the one a thread opens on. Absent where it has none to offer. */
  environments?: { id: string; name?: string }[];
  environment?: string;
};

export type ConnectLaunchModel = {
  id: string;
  label?: string;
  group?: string;
  /** The level it opens on. */
  effort?: string;
  efforts: string[];
  /** Empty when it has only the one. */
  speeds: CodexSpeed[];
};

type LaunchAccess = "default" | "auto" | "full-access";

/** What the computer offers for a new thread. It checks each choice again. */
export type ConnectLaunchOptions = {
  models: ConnectLaunchModel[];
  more: number;
  model?: string;
  speed?: CodexSpeed;
  access: LaunchAccess[];
  /** The access it opens on. */
  opens?: LaunchAccess;
};

export type ConnectBackendOption = {
  id: string;
  label: string;
  defaultModel?: string;
  /** Only a computer that takes choices sends them (CONNECT v10). */
  launch?: ConnectLaunchOptions;
};

export type ConnectLaunchTargets = {
  projects: ConnectProjectTarget[];
  backends: ConnectBackendOption[];
  defaultBackend?: string;
};

/** Say why another computer did not answer, without claiming an outcome. */
export function refusalText(error: unknown, name: string) {
  if (!(error instanceof ReadError)) return;
  if (error.detail) return sanitizeUserVisibleErrorText(error.detail);
  if (error.code === WireErrorCode.ERR_PEER_OFFLINE) return name + " is offline. Try again when it reconnects.";
  if (error.code === WireErrorCode.ERR_PEER_DISCONNECTED || error.code === WireErrorCode.ERR_DEADLINE_EXCEEDED) {
    return name + " didn’t confirm this. Check it there before you try again.";
  }
}

function str(value: DetCbor | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function num(value: DetCbor | undefined): number {
  return typeof value === "bigint" ? Number(value) : typeof value === "number" ? value : 0;
}

// The contract has already checked every value. These only name the fields.
function decodeLaunch(value: DetCbor | undefined): ConnectLaunchOptions | undefined {
  if (!(value instanceof Map)) return;
  const list = <T extends string>(item: DetCbor | undefined) => (Array.isArray(item) ? item : []) as T[];
  return {
    models: (Array.isArray(value.get(1)) ? value.get(1) as DetCbor[] : []).map(raw => {
      const row = fields(raw);
      return { id: String(row.get(1)), label: str(row.get(2)), group: str(row.get(3)), effort: str(row.get(4)),
        efforts: list(row.get(5)), speeds: list<CodexSpeed>(row.get(6)) };
    }),
    more: num(value.get(2)), model: str(value.get(3)), speed: str(value.get(4)) as CodexSpeed | undefined,
    access: list<LaunchAccess>(value.get(5)), opens: str(value.get(6)) as LaunchAccess | undefined,
  };
}

export function decodeLaunchTargets(page: Fields): ConnectLaunchTargets {
  const rows = page.get(6);
  const projects: ConnectProjectTarget[] = [];
  if (Array.isArray(rows)) {
    for (const raw of rows) {
      const row = fields(raw);
      const key = str(row.get(1));
      const rawLabel = str(row.get(2));
      const kind = row.get(3) === "scratch" ? "scratch" : "project";
      if (!key || !rawLabel) continue;
      const label = sanitizeProjectDisplayName(rawLabel, { projectKey: key })
        ?? (kind === "scratch" ? "Scratch" : FALLBACK_PROJECT_UNAVAILABLE_LABEL);
      const environments = row.get(6);
      projects.push({ key, label, kind, defaultBackend: str(row.get(4)),
        workspace: str(row.get(5)) as ConnectProjectTarget["workspace"],
        ...(Array.isArray(environments) && { environment: str(row.get(7)), environments: environments.map(raw => {
          const item = fields(raw);
          return { id: String(item.get(1)), name: str(item.get(2)) };
        }) }) });
    }
  }
  const backends: ConnectBackendOption[] = [];
  const meta = page.get(10);
  let defaultBackend: string | undefined;
  if (meta instanceof Map) {
    const rawBackends = meta.get(1);
    if (Array.isArray(rawBackends)) {
      for (const raw of rawBackends) {
        const entry = fields(raw);
        const id = str(entry.get(1));
        const label = str(entry.get(2));
        if (!id || !label) continue;
        backends.push({ id, label, defaultModel: str(entry.get(3)), launch: decodeLaunch(entry.get(4)) });
      }
    }
    defaultBackend = str(meta.get(2));
  }
  return { projects, backends, defaultBackend };
}

export function decodeTodos(host: Computer, page: Fields, remote?: string): ConnectTodo[] {
  const rows = page.get(6);
  if (!Array.isArray(rows)) return [];
  const list: ConnectTodo[] = [];
  for (const raw of rows) {
    const row = fields(raw);
    const id = str(row.get(1));
    const backend = str(row.get(2));
    const threadId = str(row.get(3));
    const title = str(row.get(6));
    const kind = str(row.get(8)) ?? "note";
    if (!id || !backend || !threadId || !title) continue;
    let action: ConnectTodoAction | undefined;
    const rawAction = row.get(12);
    if (rawAction instanceof Map) {
      const type = str(rawAction.get(1)) as ConnectTodoAction["type"] | undefined;
      if (type) {
        const rawApprovals = rawAction.get(11);
        const ciApprovals: ConnectTodoCiApproval[] | undefined = Array.isArray(rawApprovals)
          ? rawApprovals.map(entry => {
              const rec = fields(entry);
              const envs = rec.get(5);
              return {
                url: str(rec.get(1)) ?? "",
                repository: str(rec.get(2)) ?? "",
                runId: num(rec.get(3)),
                workflowName: str(rec.get(4)),
                environments: Array.isArray(envs) ? envs.filter((e): e is string => typeof e === "string") : [],
              };
            }).filter(entry => !!entry.url)
          : undefined;
        const hash = rawAction.get(6);
        const method = str(rawAction.get(4));
        const mode = str(rawAction.get(9));
        action = {
          type,
          label: str(rawAction.get(2)),
          pullRequest: str(rawAction.get(3)),
          mergeMethod: method === "merge" || method === "squash" || method === "rebase" ? method : undefined,
          prompt: str(rawAction.get(5)),
          promptHash: hash instanceof Uint8Array && hash.length === 32 ? new Uint8Array(hash) : undefined,
          targetBackend: str(rawAction.get(7)),
          targetThreadTitle: str(rawAction.get(8)),
          executionMode: mode === "inherit" || mode === "default" || mode === "auto" || mode === "full-access" ? mode : undefined,
          nativeAccessMode: str(rawAction.get(10)),
          ciApprovals: ciApprovals?.length ? ciApprovals : undefined,
        };
      }
    }
    const rawItems = row.get(13);
    const items: ConnectTodoStep[] = Array.isArray(rawItems)
      ? rawItems.map(entry => {
          const rec = fields(entry);
          return {
            id: str(rec.get(1)) ?? "",
            text: str(rec.get(2)) ?? "",
            checked: rec.get(3) === true,
            prerequisite: rec.get(4) === true,
          };
        }).filter(step => !!step.id && !!step.text)
      : [];
    list.push({
      host,
      remote,
      id,
      backend,
      threadId,
      threadTitle: str(row.get(4)),
      project: sanitizeProjectDisplayName(row.get(5)),
      title,
      detail: str(row.get(7)),
      kind,
      updatedAt: num(row.get(9)),
      error: str(row.get(10)),
      running: row.get(11) === true,
      action,
      items,
    });
  }
  return list;
}

function actionBadge(todo: ConnectTodo): string {
  const type = todo.action?.type;
  if (type === "start_review") return "Review";
  if (type === "merge_pull_request") return "Merge PR";
  if (type === "approve_ci") return "GHA Approval";
  if (type === "start_thread") return "Start thread";
  if (type === "send_message") return "Message";
  if (type === "mark_dependency_done") return "Waiting on you";
  if (type === "add_forge_hands_off_rule") return "Forge rule";
  return "To-do";
}

function primaryLabel(todo: ConnectTodo): string {
  if (todo.action?.label) return todo.action.label;
  if (!todo.action) return "Done";
  return actionBadge(todo);
}

function needsConfirmation(todo: ConnectTodo): string | undefined {
  const action = todo.action;
  if (!action) return undefined;
  if (action.type === "merge_pull_request") {
    return "Confirm " + primaryLabel(todo).toLowerCase() + (action.pullRequest ? " for " + action.pullRequest : "") + "?";
  }
  if (action.type === "approve_ci") {
    const first = action.ciApprovals?.[0];
    const envs = first?.environments.join(", ") || "deployment";
    return "Approve " + envs + (first?.repository ? " on " + first.repository : "") + "?";
  }
  if (action.type === "start_thread" && action.executionMode === "full-access") {
    return "This thread requests Full Access. Confirm starting with Full Access?";
  }
  return undefined;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text = "", className = "") {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

export type TodoCardHandlers = {
  hostLabel: string;
  viewer: Viewer | undefined;
  /** False when the card's own computer accepts no changes from here. */
  writable?: boolean;
  showThreadLink: boolean;
  onOpenThread: (host: Computer, thread: Thread) => void;
  onRefresh: () => void;
};

export function renderTodoCard(todo: ConnectTodo, handlers: TodoCardHandlers): HTMLElement {
  const card = el("section", "", "todo-card");
  card.dataset.todoId = todo.id;
  const canAct = !!handlers.viewer && (handlers.viewer.scopes & 15) === 15 && handlers.writable !== false && !todo.running;
  const { remote } = todo;
  const owner = remote ?? todo.host.id;

  const top = el("div", "", "todo-head");
  const badge = el("span", actionBadge(todo), "todo-badge todo-badge-" + (todo.action?.type ?? "note"));
  top.append(badge);
  if (todo.action?.executionMode === "full-access") {
    top.append(el("span", "Full Access", "todo-badge todo-badge-warn"));
  }
  if (handlers.showThreadLink) {
    const metaText = [todo.project, handlers.hostLabel].filter(Boolean).join(" · ");
    if (metaText) top.append(el("small", metaText, "todo-meta"));
  }
  card.append(top);

  const heading = el("strong", todo.title, "todo-title");
  card.append(heading);

  if (handlers.showThreadLink && todo.threadTitle) {
    const open = el("button", todo.threadTitle + " ›", "todo-thread-link");
    open.type = "button";
    open.onclick = () => handlers.onOpenThread(todo.host, {
      id: todo.threadId, backend: todo.backend, title: todo.threadTitle!, remote,
    });
    card.append(open);
  }

  if (todo.detail) {
    card.append(el("p", todo.detail, "todo-detail"));
  }
  if (todo.action?.pullRequest) {
    card.append(el("small", todo.action.pullRequest, "todo-sub"));
  }
  if (todo.action?.ciApprovals?.length) {
    for (const approval of todo.action.ciApprovals) {
      const label = [approval.workflowName || "GitHub Actions", approval.repository, approval.environments.join(", ")]
        .filter(Boolean).join(" · ");
      card.append(el("small", label, "todo-sub"));
    }
  }
  if (todo.action?.prompt) {
    card.append(el("p", todo.action.prompt, "todo-prompt"));
  }

  const feedback = el("p", todo.error ? sanitizeUserVisibleErrorText(todo.error) : "", todo.error ? "todo-error" : "todo-feedback");
  if (!todo.error) feedback.hidden = true;

  let busy = todo.running;
  let confirming = false;
  let pendingRequestId: string | undefined;

  const setFeedback = (message: string, isError: boolean) => {
    feedback.hidden = !message;
    feedback.textContent = message;
    feedback.className = isError ? "todo-error" : "todo-feedback";
  };

  const setBusy = (next: boolean) => {
    busy = next;
    for (const btn of card.querySelectorAll<HTMLButtonElement>("button.todo-act, button.todo-step")) {
      btn.disabled = next || !canAct || btn.dataset.blocked === "1";
    }
  };

  if (todo.items.length) {
    const steps = el("div", "", "todo-steps");
    for (const step of todo.items) {
      const btn = el("button", "", step.checked ? "todo-step checked" : "todo-step");
      btn.type = "button";
      btn.disabled = !canAct;
      btn.setAttribute("aria-pressed", String(step.checked));
      const box = el("span", step.checked ? "☑" : "☐", "todo-box");
      box.setAttribute("aria-hidden", "true");
      btn.append(box, el("span", step.text));
      if (step.prerequisite) btn.append(el("small", "Required", "todo-req"));
      btn.onclick = async () => {
        const viewer = handlers.viewer;
        if (busy || !viewer || (viewer.scopes & 15) !== 15) return;
        setBusy(true);
        setFeedback("", false);
        try {
          const req = await todoCheckDispatch(
            owner,
            { id: todo.threadId, backend: todo.backend },
            crypto.randomUUID(),
            Date.now(),
            todo.id + ":" + step.id,
            todo.updatedAt,
            !step.checked,
          );
          await viewer.read("command.dispatch", req, remote);
          handlers.onRefresh();
        } catch (error) {
          setFeedback(refusalText(error, handlers.hostLabel) ?? "Couldn’t update step.", true);
          setBusy(false);
        }
      };
      steps.append(btn);
    }
    card.append(steps);
  }

  const actions = el("div", "", "todo-actions");
  const confirmBox = el("div", "", "todo-confirm");
  confirmBox.hidden = true;

  const runPrimary = async () => {
    const viewer = handlers.viewer;
    if (busy || !viewer || (viewer.scopes & 15) !== 15) return;
    setBusy(true);
    confirming = false;
    confirmBox.hidden = true;
    const reqId = pendingRequestId ??= crypto.randomUUID();
    setFeedback("Working…", false);
    try {
      const thread = { id: todo.threadId, backend: todo.backend };
      let receipt: Fields;
      if (todo.action?.type === "approve_ci") {
        const target = todo.action.ciApprovals?.[0];
        if (!target) throw new Error("No deployment gate found.");
        const req = await todoDeployDispatch(owner, thread, reqId, Date.now(), todo.id, todo.updatedAt, target.url);
        receipt = await viewer.read("command.dispatch", req, remote);
      } else if (todo.action?.type === "start_thread") {
        if (!todo.action.promptHash) throw new Error("Missing proposal digest.");
        const start = tuple(
          "default",
          "daybreakBlue",
          todo.action.promptHash,
          todo.action.executionMode ?? "inherit",
          todo.action.nativeAccessMode ?? "none",
        );
        const req = await todoActionDispatch(owner, thread, reqId, Date.now(), todo.id, todo.updatedAt, "start_thread", start);
        receipt = await viewer.read("command.dispatch", req, remote);
      } else {
        const actionId = todo.action
          ? todo.action.type === "merge_pull_request" && todo.action.mergeMethod
            ? "merge_pull_request:" + todo.action.mergeMethod
            : todo.action.type
          : "done";
        const req = await todoActionDispatch(owner, thread, reqId, Date.now(), todo.id, todo.updatedAt, actionId);
        receipt = await viewer.read("command.dispatch", req, remote);
      }
      pendingRequestId = undefined;
      const result = receipt.get(9);
      const started = result instanceof Map ? result.get(2) : undefined;
      const message = result instanceof Map ? str(result.get(3)) : undefined;
      setFeedback(message || "Done", false);
      handlers.onRefresh();
      if (started instanceof Map) {
        const startedBackend = str(started.get(1));
        const startedId = str(started.get(2));
        const startedInstance = str(started.get(3));
        if (startedBackend && startedId && !startedInstance) {
          handlers.onOpenThread(todo.host, {
            id: startedId,
            backend: startedBackend,
            title: todo.action?.targetThreadTitle || todo.title,
            remote,
          });
        }
      }
    } catch (error) {
      // Even a refusal can follow an action that ran. A retry asks again
      // with the same ID, and the computer runs it at most once.
      setFeedback(refusalText(error, handlers.hostLabel)
        ?? (error instanceof Error ? error.message : "Action failed."), true);
      setBusy(false);
    }
  };

  const hasBlockingPrereq = todo.items.some(step => step.prerequisite && !step.checked);
  const truncatedStartPrompt = todo.action?.type === "start_thread" && !todo.action.promptHash;
  const confirmPrompt = needsConfirmation(todo);

  if (canAct) {
    if (truncatedStartPrompt) {
      actions.append(el("small", "Open on desktop to review full prompt", "todo-sub"));
    } else {
      const primary = el("button", todo.running ? "Running…" : primaryLabel(todo), "primary todo-act");
      primary.type = "button";
      if (hasBlockingPrereq) {
        primary.dataset.blocked = "1";
        primary.title = "Check required items first";
      }
      primary.disabled = busy || hasBlockingPrereq;
      primary.onclick = () => {
        if (busy || hasBlockingPrereq) return;
        if (confirmPrompt && !confirming) {
          confirming = true;
          confirmBox.replaceChildren(el("p", confirmPrompt, "todo-confirm-text"));
          const row = el("div", "", "todo-confirm-row");
          const go = el("button", "Confirm", "primary todo-act");
          go.type = "button";
          go.onclick = () => void runPrimary();
          const cancel = el("button", "Cancel", "todo-act");
          cancel.type = "button";
          cancel.onclick = () => {
            confirming = false;
            confirmBox.hidden = true;
          };
          row.append(cancel, go);
          confirmBox.append(row);
          confirmBox.hidden = false;
          return;
        }
        void runPrimary();
      };
      actions.append(primary);
    }

    const dismiss = el("button", "Dismiss", "todo-dismiss todo-act");
    dismiss.type = "button";
    dismiss.disabled = busy;
    dismiss.onclick = async () => {
      const viewer = handlers.viewer;
      if (busy || !viewer || (viewer.scopes & 15) !== 15) return;
      setBusy(true);
      setFeedback("Dismissing…", false);
      try {
        const req = await todoResolveDispatch(
          owner,
          { id: todo.threadId, backend: todo.backend },
          crypto.randomUUID(),
          Date.now(),
          todo.id,
          todo.updatedAt,
        );
        await viewer.read("command.dispatch", req, remote);
        handlers.onRefresh();
      } catch (error) {
        setFeedback(refusalText(error, handlers.hostLabel) ?? "Couldn’t dismiss to-do.", true);
        setBusy(false);
      }
    };
    actions.append(dismiss);
  } else if (todo.running) {
    actions.append(el("small", "Running on computer…", "todo-sub"));
  } else {
    actions.append(el("small", "Read-only access on this iPhone", "todo-sub"));
  }

  card.append(feedback, confirmBox, actions);
  return card;
}
