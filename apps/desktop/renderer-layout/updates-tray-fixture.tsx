import { useState, type CSSProperties } from "react";
import { createRoot } from "react-dom/client";
import "../src/renderer/src/styles/fonts.css";
import "../src/renderer/src/styles/app.css";
import { AppNoticeStack } from "../src/renderer/src/features/notifications/AppNoticeStack";
import { buildCodexUpdateStrip } from "../src/renderer/src/features/update/codex-update-strip";
import { UpdatesButton } from "../src/renderer/src/features/update/UpdatesButton";
import { UpdatesAnnouncer, UpdatesTray } from "../src/renderer/src/features/update/UpdatesTray";
import {
  createUpdatesStore,
  type UpdateItem,
  type UpdateItemKey,
} from "../src/renderer/src/features/update/updates-store";

type RowState = "offer" | "long-offer" | "no-action" | "running" | "succeeded" | "failed" | "cancelable";
type WorkbenchState = {
  sidebarWidth: number;
  sidebarHidden: boolean;
  approval: boolean;
};

declare global {
  interface Window {
    updatesWorkbench?: {
      configure: (patch: Partial<WorkbenchState>) => void;
      publish: (key: UpdateItemKey, state: RowState | undefined) => void;
    };
  }
}

const PRODUCTS = {
  pwragent: { product: "PwrAgent", latest: "1.7.0", current: "1.6.4" },
  codex: { product: "Codex", latest: "0.150.0", current: "0.144.0" },
  grok: { product: "Grok Build", latest: "0.3.12", current: "0.3.9" },
  antigravity: { product: "Antigravity", latest: "1.6.5", current: "1.6.2" },
} as const;

const store = createUpdatesStore();
const noop = () => undefined;

/** A row in each state a producer can publish, with the longest real copy. */
function buildItem(key: UpdateItemKey, state: RowState): UpdateItem {
  const { product, latest, current } = PRODUCTS[key];
  const base = {
    key,
    product,
    ...(key === "pwragent"
      ? { link: { kind: "release-notes" as const, url: "https://example.com/release" } }
      : {}),
  };
  const run = (phase: "updating" | "succeeded" | "failed") => {
    const strip = buildCodexUpdateStrip({
      phase,
      installer: "homebrew",
      fromVersion: current,
      targetVersion: latest,
      ...(phase === "failed" ? { error: "brew: another update is already running" } : {}),
    });
    return { ...strip, eyebrow: strip.eyebrow.replace("Codex", product) };
  };
  switch (state) {
    case "running":
      return { ...base, title: product, state: "running", strip: run("updating") };
    case "cancelable":
      return {
        ...base, title: product, state: "running", strip: run("updating"),
        cancel: { label: "Cancel", disabled: false, run: noop },
      };
    case "succeeded":
      return { ...base, title: product, state: "succeeded", strip: run("succeeded"), dismiss: () => store.set(key, undefined) };
    case "failed":
      return {
        ...base, title: product, state: "failed", strip: run("failed"),
        action: { kind: "retry", label: "Try again", name: `Try again to update ${product}`, run: noop },
        dismiss: () => store.set(key, undefined),
      };
    default:
      return {
        ...base,
        title: key === "pwragent" ? `${product} ${latest} ready` : state === "offer" ? `${product} ${latest}` : `${product} is out of date`,
        state: "offer",
        warning: state !== "offer",
        ...(key === "pwragent"
          ? {}
          : {
              fact: state === "offer"
                ? `You have ${current}`
                : `${current} is too old for GPT-6.1-Sol. PwrAgent updates it on its own.`,
              link: { kind: "settings" as const, run: noop },
            }),
        ...(state === "no-action"
          ? {}
          : {
              action: key === "pwragent"
                ? { kind: "restart" as const, label: "Restart", name: `Restart to update ${product} to ${latest}`, run: noop }
                : {
                    kind: "update" as const,
                    label: "Update",
                    name: `Update ${product} to ${latest}`,
                    run: () => store.set(key, buildItem(key, "running")),
                  },
            }),
        dismiss: () => store.set(key, undefined),
      };
  }
}

function UpdatesTrayWorkbench() {
  const [state, setState] = useState<WorkbenchState>({
    sidebarWidth: 408,
    sidebarHidden: false,
    approval: false,
  });
  window.updatesWorkbench = {
    configure: (patch) => setState((previous) => ({ ...previous, ...patch })),
    publish: (key, next) => store.set(key, next && buildItem(key, next)),
  };
  return (
    <div
      className="app-shell"
      data-sidebar-hidden={state.sidebarHidden ? "true" : undefined}
      style={{ "--sidebar-width": `${state.sidebarWidth}px` } as CSSProperties}
    >
      <aside aria-label="Threads" className="sidebar">
        <div className="sidebar__scroll-region">
          <button className="thread-row__open" type="button">A thread</button>
        </div>
        <UpdatesTray store={store} />
      </aside>
      <main className="app-main">
        <h1 style={{ margin: 16 }}>Updates tray</h1>
        {state.sidebarHidden ? <UpdatesButton store={store} /> : null}
      </main>
      <UpdatesAnnouncer store={store} />
      <AppNoticeStack
        durableNotices={state.approval
          ? [{ id: "approval", title: "Approval needed", message: "Allow the agent to open a pull request?", autoDismiss: false, actions: [{ label: "Approve", onClick: noop }] }]
          : []}
        floor={store}
        floorCovered={false}
        onDismissDurable={() => setState((previous) => ({ ...previous, approval: false }))}
      />
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<UpdatesTrayWorkbench />);
