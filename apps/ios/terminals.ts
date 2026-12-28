import type { openViewer } from "../../packages/federation/relay/viewer";
import type { TerminalHandle } from "../../packages/federation/src/pwf3-client/terminal-streams";
import type { Thread } from "./dashboard";
import { openModalDialog } from "./list-controls";
import type { terminalPane } from "./terminal-pane";

type Viewer = Awaited<ReturnType<typeof openViewer>>;
type Pane = ReturnType<typeof terminalPane>;

function action(label: string, className: string, run: () => void) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = className;
  button.textContent = label;
  button.onclick = () => { if (button.isConnected && !button.disabled) run(); };
  return button;
}

/** A sheet is bound to one selected owner and thread. It can reclaim a
 * known session on resume, but only a tap can start a new shell. */
export function openTerminals(thread: Thread, machine: string, dismissed: () => void) {
  const target = { threadId: thread.id, backend: thread.backend };
  const dialog = document.createElement("dialog");
  dialog.className = "shell-sheet";
  dialog.tabIndex = -1;
  dialog.setAttribute("aria-label", "Terminal on " + machine);
  const top = document.createElement("div");
  top.className = "shell-top";
  const title = document.createElement("strong");
  title.textContent = machine;
  const done = action("Done", "shell-done", dismiss);
  const back = action("Detach", "shell-back", () => {
    remembered = undefined;
    void list();
  });
  const end = action("End", "shell-end", () => confirmEnd(true));
  back.hidden = end.hidden = true;
  top.append(back, title, end, done);
  const status = document.createElement("div");
  status.className = "shell-status";
  status.setAttribute("role", "status");
  const body = document.createElement("div");
  const confirm = document.createElement("div");
  confirm.className = "shell-confirm";
  const cancel = action("Cancel", "shell-cancel", () => confirmEnd(false));
  const terminate = action("End shell", "shell-terminate", () => void close());
  confirm.append("Stop the process on " + machine + "?", cancel, terminate);
  confirm.hidden = true;
  dialog.append(top, status, confirm, body);
  document.body.append(dialog);

  const life = new window.AbortController();
  let viewer: Viewer | undefined;
  let operation: AbortController | undefined;
  let live: TerminalHandle | undefined;
  let pane: Pane | undefined;
  let remembered: string | undefined;
  let retiring = Promise.resolve();
  function confirmEnd(value: boolean) {
    confirm.hidden = !value;
    body.toggleAttribute("inert", value);
    if (value) cancel.focus({ preventScroll: true });
  }
  function release() {
    confirmEnd(false);
    const previous = live;
    const stale = operation;
    operation = live = undefined;
    if (previous) {
      // Retire input synchronously. Let the owner finish its detach before
      // claiming the same session again on this sheet.
      retiring = previous.detach().catch(() => {}).finally(() => stale?.abort());
    } else stale?.abort();
    pane?.dispose();
    pane = undefined;
    body.replaceChildren();
    body.className = "shell-list";
    end.hidden = back.hidden = true;
  }
  function dismiss() {
    if (life.signal.aborted) return;
    life.abort();
    release();
    if (dialog.open) dialog.close();
    dialog.remove();
    dismissed();
  }
  function viewport() {
    const bounds = window.visualViewport;
    if (!bounds) return;
    dialog.style.height = Math.floor(bounds.height) + "px";
    dialog.style.top = Math.floor(bounds.offsetTop) + "px";
  }
  dialog.onclose = dismiss;
  window.visualViewport?.addEventListener("resize", viewport, { signal: life.signal });
  window.visualViewport?.addEventListener("scroll", viewport, { signal: life.signal });
  viewport();
  openModalDialog(dialog);

  function begin() {
    release();
    const next = operation = new AbortController();
    return { signal: next.signal, current: () => operation === next && !life.signal.aborted };
  }
  function problem(message: string) {
    release();
    status.textContent = message;
    body.append(action("Check terminals", "shell-retry", () => void list()));
  }
  async function list(resume?: string) {
    if (!viewer || life.signal.aborted) return;
    const { signal, current } = begin();
    status.textContent = "Reading terminals…";
    await retiring;
    if (!current()) return;
    try {
      const terminals = await viewer.terminals(thread.remote).list(target, signal);
      if (!current()) return;
      if (resume && terminals.some(item => item.sessionId === resume && item.status === "running")) {
        return void attach(resume);
      }
      remembered = undefined;
      status.textContent = terminals.length ? "Terminals for " + thread.title : "No terminals for this thread";
      for (const terminal of terminals) {
        const label = terminal.name || terminal.shell || "Terminal";
        const row = action(label, "shell-session", () => void attach(terminal.sessionId));
        const detail = document.createElement("span");
        detail.textContent = [terminal.status === "running" ? "Running" : "Finished", terminal.cwd].filter(Boolean).join(" · ");
        row.append(detail);
        body.append(row);
      }
      body.append(action("New shell", "shell-new primary", () => void attach()));
    } catch {
      if (current()) problem("Couldn’t read terminals. Check access on " + machine + ".");
    }
  }

  async function attach(sessionId?: string) {
    if (!viewer || life.signal.aborted) return;
    const { current, signal } = begin();
    status.textContent = sessionId ? "Restoring shell…" : "Opening shell…";
    remembered = sessionId;
    try {
      const { terminalPane } = await import("./terminal-pane");
      if (!current()) return;
      body.className = "shell-live";
      const screen = pane = terminalPane(body, message => { if (current()) problem(message); });
      let finished = false;
      const handle = await viewer.terminals(thread.remote).attach(target, { ...screen.size, sessionId }, {
        write: (bytes, snapshot) => screen.write(bytes, snapshot),
        ended(event) {
          if (!current()) return;
          finished = true;
          live = undefined;
          if (event.state !== "exit") return problem("The terminal connection ended.");
          remembered = undefined;
          screen.stop();
          confirmEnd(false);
          back.textContent = "Shells";
          back.hidden = false;
          end.hidden = true;
          status.textContent = event.exitCode === undefined ? "Process finished" : "Process exited · " + event.exitCode;
        },
      }, signal);
      if (!current() || finished) return;
      live = handle;
      remembered = handle.session.sessionId;
      back.textContent = "Detach";
      end.hidden = back.hidden = false;
      status.textContent = [handle.session.shell || "Connected", handle.session.cwd].filter(Boolean).join(" · ");
      screen.bind(handle);
    } catch {
      if (current()) problem("Shell unavailable. Check the list before starting another.");
    }
  }
  async function close() {
    const previous = live;
    const closing = operation;
    if (!previous || !closing || confirm.hidden) return;
    confirmEnd(false);
    remembered = undefined;
    end.hidden = back.hidden = true;
    live = undefined;
    pane?.stop();
    status.textContent = "Ending shell…";
    try {
      await previous.close();
      if (closing === operation) void list();
    } catch {
      if (closing === operation) problem("Couldn’t confirm that the shell ended.");
    }
  }
  return {
    dismiss,
    connection(session?: Viewer) {
      if (life.signal.aborted || viewer === session) return;
      viewer = session;
      if (viewer) void list(remembered);
      else {
        release();
        status.textContent = "Waiting to reconnect…";
      }
    },
  };
}
