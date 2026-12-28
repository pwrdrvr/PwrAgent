import { phoneScope } from "../../packages/shared/src/contracts/pwf3-phone";
import type { openViewer } from "../../packages/federation/relay/viewer";
import type { Thread } from "./dashboard";
import type { RemoteOwner } from "./gateway";
import { openTerminals } from "./terminals";
import { openGit } from "./git-view";

export type Viewer = Awaited<ReturnType<typeof openViewer>>;
export type ToolSheet = {
  connection(session?: Viewer): void;
  dismiss(): void;
};

export function threadTools(thread: Thread, name: () => string, signal: AbortSignal, read: () => {
  session?: Viewer;
  owner?: RemoteOwner;
  denied: boolean;
}) {
  let hidden = document.hidden;
  const tools = [
    { button: document.getElementById("thread-terminal") as HTMLButtonElement, bit: Number(phoneScope.terminal), open: openTerminals },
    { button: document.getElementById("thread-git") as HTMLButtonElement, bit: Number(phoneScope.git), open: openGit },
  ];
  type Tool = typeof tools[number];
  let sheet: { tool: Tool; view: ToolSheet } | undefined;
  function authorized({ bit }: Tool) {
    if (signal.aborted || hidden) return;
    const { session, owner, denied } = read();
    if (!denied && session && (session.scopes & 7) === 7 && (session.services & bit)
      && (!thread.remote || owner?.state === "included" && ((owner.services ?? 0) & bit))) return session;
  }
  const update = () => {
    for (const tool of tools) tool.button.hidden = !authorized(tool);
    if (!sheet) return;
    const session = authorized(sheet.tool);
    const state = read();
    if (state.denied || (!hidden && !session && state.session && (!thread.remote || state.owner?.state === "included"))) {
      sheet.view.dismiss();
    } else sheet.view.connection(session);
  };
  for (const tool of tools) {
    const { button } = tool;
    button.onclick = () => {
      const session = authorized(tool);
      if (!session || sheet) return;
      const view = tool.open(thread, name(), () => {
        sheet = undefined;
        if (!signal.aborted && !button.hidden) button.focus({ preventScroll: true });
      });
      sheet = { tool, view };
      view.connection(session);
    };
  }
  signal.addEventListener("abort", () => {
    for (const { button } of tools) {
      button.hidden = true;
      button.onclick = null;
    }
    sheet?.view.dismiss();
  }, { once: true });
  return {
    update,
    hide() { hidden = true; update(); },
    resume() { hidden = false; update(); },
  };
}
