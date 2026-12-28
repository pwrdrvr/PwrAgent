import { WireErrorCode as E } from "../../packages/shared/src/contracts/pwf3";
import type { ViewerWorkspace } from "../../packages/shared/src/contracts/pwf3-registry";
import type { Thread } from "./dashboard";
import { openModalDialog } from "./list-controls";
import type { ToolSheet, Viewer } from "./thread-tools";

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string) {
  const node = document.createElement(tag);
  node.className = className;
  if (text) node.textContent = text;
  return node;
}

function button(label: string, name: string, action: () => void) {
  const node = element("button", name, label);
  node.type = "button";
  node.onclick = () => { if (node.isConnected && !node.disabled) action(); };
  return node;
}

// A patch may contain tens of thousands of one-character lines. Decorate
// a bounded prefix and leave the rest as one selectable text node.
function patchText(patch: string) {
  const pre = element("pre", "git-patch");
  pre.setAttribute("dir", "ltr");
  let offset = 0;
  for (let n = 0; n < 256 && offset < patch.length; n++) {
    const end = patch.indexOf("\n", offset);
    const line = patch.slice(offset, end < 0 ? patch.length : end + 1);
    const kind = line.startsWith("@@") || line.startsWith("diff --git ") ? "git-hunk"
      : line.startsWith("+") ? "git-add" : line.startsWith("-") ? "git-remove" : "";
    pre.append(kind ? element("span", kind, line) : line);
    offset += line.length;
  }
  if (offset < patch.length) pre.append(patch.slice(offset));
  return pre;
}

/** One live Git interest while this sheet is visible. No patch, owner
 * checkout or subscription outlives its thread, connection or grant. */
export function openGit(thread: Thread, machine: string, dismissed: () => void): ToolSheet {
  const target = { backend: thread.backend, threadId: thread.id };
  const dialog = element("dialog", "git-sheet");
  dialog.tabIndex = -1;
  dialog.setAttribute("aria-label", "Git on " + machine);
  const top = element("div", "git-top");
  const refresh = button("Refresh", "git-refresh", () => {
    if (watch) watch.refresh();
    else if (viewer) start(viewer);
  });
  top.append(element("strong", "", "Git"), refresh, button("Done", "git-done", dismiss));
  const body = element("div", "git-body");
  const status = element("p", "git-note");
  status.setAttribute("role", "status");
  const summary = element("section", "git-summary");
  const show = button("Show tracked changes", "git-show", () => void toggle());
  show.setAttribute("aria-controls", "git-diff");
  const diff = element("section", "git-diff");
  diff.id = "git-diff";
  const reviews = element("section", "git-reviews");
  body.append(element("p", "git-machine", machine), status, summary, show, diff, reviews);
  dialog.append(top, body);
  document.body.append(dialog);
  dialog.onclose = dismiss;
  openModalDialog(dialog);

  let closed = false;
  let viewer: Viewer | undefined;
  let current: ViewerWorkspace | undefined;
  let operation: AbortController | undefined;
  let patch: AbortController | undefined;
  let watch: ReturnType<ReturnType<Viewer["git"]>["watch"]> | undefined;

  function clearPatch() {
    patch?.abort();
    patch = undefined;
    diff.replaceChildren();
    show.setAttribute("aria-expanded", "false");
    show.textContent = "Show tracked changes";
  }
  function clear() {
    current = undefined;
    clearPatch();
    show.hidden = true;
    summary.replaceChildren();
    reviews.replaceChildren();
  }
  function release() {
    operation?.abort();
    operation = undefined;
    watch?.close();
    watch = undefined;
    clear();
    refresh.disabled = true;
  }
  function dismiss() {
    if (closed) return;
    closed = true;
    release();
    viewer = undefined;
    if (dialog.open) dialog.close();
    dialog.remove();
    dismissed();
  }
  function paint(view: ViewerWorkspace) {
    clear();
    current = view;
    refresh.disabled = false;
    status.textContent = view.partial ? "Partial status. Some changes may be missing." : "";
    const heading = view.branch ?? (view.head ? "Detached HEAD" : "No branch");
    summary.append(element("h2", "git-branch", heading));
    const details = [view.head?.slice(0, 12) ?? "No commits"];
    if (view.upstream) details.push(view.upstream);
    if (view.ahead !== undefined && view.behind !== undefined) details.push(view.ahead + " ahead, " + view.behind + " behind");
    summary.append(element("p", "git-meta", details.join(" · ")));
    const counts = element("dl", "git-counts");
    for (const [name, value] of [
      ["Staged", view.staged], ["Unstaged", view.unstaged], ["Untracked", view.untracked], ["Conflicts", view.conflicts],
    ] as const) {
      counts.append(element("dt", "", name), element("dd", value && name === "Conflicts" ? "git-remove" : "", String(value)));
    }
    summary.append(counts);
    show.hidden = !view.head || !(view.staged || view.unstaged || view.conflicts || view.partial);
    if (view.pulls.length) reviews.append(element("h3", "", "Linked reviews"));
    for (const pr of view.pulls) {
      const row = element("div", "git-review");
      row.append(element("strong", "", "#" + pr.number + " " + pr.title), element("p", "git-meta", pr.url));
      reviews.append(row);
    }
    if (view.morePulls) reviews.append(element("p", "git-meta", "Some linked reviews aren’t shown."));
  }
  async function toggle() {
    if (patch) return clearPatch();
    const view = current, active = viewer;
    if (!active || !view || closed || show.hidden) return;
    const pending = patch = new AbortController();
    const valid = () => !pending.signal.aborted && current === view && viewer === active && !closed;
    show.setAttribute("aria-expanded", "true");
    show.textContent = "Hide tracked changes";
    const message = element("p", "git-meta", "Reading changes…");
    message.setAttribute("role", "status");
    diff.append(message);
    try {
      const result = await active.git(thread.remote).diff(target, view, pending.signal);
      if (!valid()) return;
      message.textContent = result.truncated ? "Partial diff. Only the beginning is shown."
        : result.patch ? "Tracked changes since HEAD" : "No tracked changes since HEAD.";
      if (result.patch) diff.append(patchText(result.patch));
    } catch (error) {
      if (!valid()) return;
      if (error instanceof Error && "code" in error) {
        if (error.code === E.ERR_SCOPE_DENIED) return dismiss();
        if (error.code === E.ERR_CONFLICT) return watch?.refresh();
      }
      message.textContent = "Couldn’t read the diff. Refresh and try again.";
    }
  }
  function start(session: Viewer) {
    release();
    const run = operation = new AbortController();
    const active = () => !closed && operation === run && !run.signal.aborted;
    status.textContent = "Reading Git status…";
    const failed = (error: unknown) => {
      if (!active()) return;
      release();
      refresh.disabled = false;
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      if (code === E.ERR_SCOPE_DENIED) return dismiss();
      status.textContent = code === E.ERR_RESOURCE_NOT_FOUND ? "No Git workspace is available for this thread."
        : "Couldn’t read Git status. Refresh to try again.";
    };
    try {
      watch = session.git(thread.remote).watch(target, run.signal, {
        apply(view) { if (active()) paint(view); },
        invalidated() {
          if (!active()) return;
          clear();
          refresh.disabled = true;
          status.textContent = "Updating Git status…";
        },
        failed,
      });
    } catch (error) { failed(error); }
  }
  return {
    connection(session) {
      if (closed || session === viewer) return;
      viewer = session;
      if (session) start(session);
      else {
        release();
        status.textContent = "Waiting for the computer…";
      }
    },
    dismiss,
  };
}
