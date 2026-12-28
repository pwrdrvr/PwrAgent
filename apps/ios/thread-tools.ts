import { phoneScope } from "../../packages/shared/src/contracts/pwf3-phone";
import type { openViewer } from "../../packages/federation/relay/viewer";
import type { Thread } from "./dashboard";
import type { RemoteOwner } from "./gateway";
import { openTerminals } from "./terminals";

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
  const terminal = document.getElementById("thread-terminal") as HTMLButtonElement;
  let sheet: ToolSheet | undefined;
  function authorized() {
    if (signal.aborted || hidden) return;
    const { session, owner, denied } = read();
    const bit = Number(phoneScope.terminal);
    if (!denied && session && (session.scopes & 7) === 7 && (session.services & bit)
      && (!thread.remote || owner?.state === "included" && ((owner.services ?? 0) & bit))) return session;
  }
  const update = () => {
    const session = authorized();
    terminal.hidden = !session;
    if (!sheet) return;
    const state = read();
    if (state.denied || (!hidden && !session && state.session && (!thread.remote || state.owner?.state === "included"))) {
      sheet.dismiss();
    } else sheet.connection(session);
  };
  terminal.onclick = () => {
    const session = authorized();
    if (!session || sheet) return;
    sheet = openTerminals(thread, name(), () => {
      sheet = undefined;
      if (!signal.aborted && !terminal.hidden) terminal.focus({ preventScroll: true });
    });
    sheet.connection(session);
  };
  signal.addEventListener("abort", () => {
    terminal.hidden = true;
    terminal.onclick = null;
    sheet?.dismiss();
  }, { once: true });
  return {
    update,
    hide() { hidden = true; update(); },
    resume() { hidden = false; update(); },
  };
}
