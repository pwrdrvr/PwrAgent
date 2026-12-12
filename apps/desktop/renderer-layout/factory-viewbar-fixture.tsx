import { createRoot } from "react-dom/client";
import type { FactoryDeliveryLoopExternalThread } from "@pwragent/shared/factory-delivery-loop";
import type { FactoryFleetHealth, FactoryFleetWorker, FactoryHostRef } from "@pwragent/shared/factory-guided-setup";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import { FactoryBoardBar } from "../src/renderer/src/features/factory/FactoryBoardBar";
import { FactoryViewBar } from "../src/renderer/src/features/factory/FactoryViewBar";
import type { FactoryHomeView, FactoryViewMode } from "../src/renderer/src/features/factory/factory-view-preferences";
import {
  checkInteractiveHitTests,
  checkNoControlOverlap,
  checkNoHorizontalOverflow,
  type InvariantViolation,
} from "./ui-invariants";
import "../src/renderer/src/styles/app.css";
import "../src/renderer/src/features/factory/factory.css";
import "../src/renderer/src/features/factory/factory-guided-setup.css";

/*
 * The Factory top bar with every control it can show at once: a long scope
 * label with untracked repositories, a busy fleet strip, Brief, the read
 * status with Refresh, and Help; on the Board, its own bar with the layout
 * switch, long counts, a repository name, and the batch button. The bars are
 * the real components on the real stylesheets; only their data is fixed here.
 */

const NOW = Date.now();
const params = new URLSearchParams(window.location.search);
document.documentElement.setAttribute("data-theme", params.get("theme") === "light" ? "light" : "dark");
document.documentElement.setAttribute("data-platform", "darwin");

const host: FactoryHostRef = { hostId: "local", label: "This Mac", local: true, online: true };

const tracked: FactoryProjectOption[] = ["PwrAgnt", "docs.pwragent.ai", "pwrsuite-lab", "pwrgit", "pwrsnap", "pwrroute"]
  .map((name) => ({
    key: `directory:/Users/harold/pwrdrvr/${name}`,
    label: name,
    path: `/Users/harold/pwrdrvr/${name}`,
    origin: { owner: "pwrdrvr", repository: name },
    tracked: true,
  }));
const untracked: FactoryProjectOption[] = Array.from({ length: 73 }, (_, index) => ({
  key: `directory:/Users/harold/src/untracked-${index}`,
  label: `untracked-${index}`,
  path: `/Users/harold/src/untracked-${index}`,
  origin: { owner: "acme", repository: `untracked-${index}` },
  tracked: false,
}));
const projects = [...tracked, ...untracked];
const projectItemCounts = new Map(tracked.map((project, index) => [project.key, index + 2]));

function worker(id: number, state: FactoryFleetWorker["state"]): FactoryFleetWorker {
  return {
    id: `worker-${id}`,
    itemTitle: `Ship item ${id}`,
    itemRef: `#${4000 + id}`,
    step: "implement",
    host,
    state,
    lastProgressAt: NOW - id * 60_000,
  };
}

export type FleetLoad = "busy" | "extreme";

function fleetFor(load: FleetLoad): FactoryFleetHealth {
  // "busy" is the operator's screenshot: 2 working, 363 outside Factory.
  // "extreme" lights every segment the strip can draw.
  const workers = load === "busy"
    ? [worker(1, "working"), worker(2, "working")]
    : [worker(1, "working"), worker(2, "working"), worker(3, "stale"), worker(4, "stuck")];
  return {
    workers,
    refinery: { state: load === "busy" ? "active" : "offline", host },
    // The stuck worker is the one problem the operator must act on.
    needRecovery: load === "busy" ? 0 : 1,
    observedAt: NOW,
  };
}

const outsideThreads: FactoryDeliveryLoopExternalThread[] = Array.from({ length: 363 }, (_, index) => ({
  threadRef: `pwragent://thread/outside-${index}?backend=codex`,
  title: `Outside thread ${index}`,
  hostLabel: "This Mac",
  status: "active",
  issueKeys: [],
  adoptableIssueKeys: [],
}));

export interface ViewbarFixtureState {
  view: FactoryHomeView;
  mode: FactoryViewMode;
  fleet: FleetLoad;
  /** Shows the Board's "Couldn't refresh pre-PR work" banner above its body. */
  prePrError?: boolean;
  /** Leaves Brief or the fleet strip out of the right cluster, as the app does when unavailable. */
  noBrief?: boolean;
  noFleet?: boolean;
}

const BOARD_ROWS = Array.from({ length: 40 }, (_, index) => `Outcome ${index + 1}`);

function Bars(props: ViewbarFixtureState) {
  return (
    <main className="document-window factory-window" aria-label="Factory" data-testid="factory-window">
      <div className="factory-v3-shell">
        <FactoryViewBar
          scope="all"
          projects={projects}
          projectItemCounts={projectItemCounts}
          totalItemCount={27}
          scopeOpen={false}
          onToggleScopeMenu={() => {}}
          onSelectScope={() => {}}
          homeView={props.view}
          onSelectHomeView={() => {}}
          queueCount={4}
          backlogCount={57}
          onOpenBrief={props.noBrief ? undefined : () => {}}
          observedAt={NOW}
          fleetHealth={props.noFleet ? undefined : fleetFor(props.fleet)}
          outsideThreads={outsideThreads}
          busy={false}
          online
          onRefresh={() => {}}
          onOpenShortcuts={() => {}}
        />
        {props.view === "board" ? (
          <div className="factory-v3-body">
            <div className="factory-board-v3">
              <FactoryBoardBar
                viewMode={props.mode}
                onSelectViewMode={() => {}}
                summary="125 pull requests · 48 pre-PR"
                repositorySlug="pwrdrvr/docs.pwragent.ai"
                batchLabel="Fix & review 12 unstarted…"
                onOpenBatch={() => {}}
              />
              {props.prePrError ? (
                <div
                  className="factory-prepr-error factory-prepr-error--board"
                  role="alert"
                  data-testid="factory-prepr-read-error"
                >
                  <div className="factory-prepr-error__body">
                    <strong className="factory-prepr-error__title">Couldn&apos;t refresh pre-PR work</strong>
                    <p className="factory-prepr-error__detail">
                      Pre-PR rows may be missing until this read succeeds. gh: HTTP 502 from api.github.com
                    </p>
                  </div>
                  <button type="button" className="button button--secondary factory-btn--sm">Retry</button>
                </div>
              ) : null}
              <div className="factory-workspace factory-board-v3__workspace">
                <section className="factory-queue" data-view={props.mode} aria-label="Outcomes" tabIndex={-1}>
                  {BOARD_ROWS.map((row) => (
                    <p key={row} className="factory-queue-note">
                    <button type="button" className="button button--secondary factory-btn--sm">{row}</button>
                  </p>
                  ))}
                </section>
              </div>
            </div>
          </div>
        ) : null}
      </div>
    </main>
  );
}

const rootElement = document.getElementById("root")!;
const reactRoot = createRoot(rootElement);

async function settle(): Promise<void> {
  await document.fonts?.ready;
  await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
}

/** Every unit a bar lays out side by side. Tabs are checked inside their group. */
const BAR_UNITS = [
  "button",
  "[role='tablist']",
  ".factory-read-health__text",
  ".factory-board-v3__summary",
].join(", ");

export interface ViewbarCheck {
  violations: InvariantViolation[];
  bars: Array<{ bar: string; units: number; pairs: number; height: number }>;
  hitTested: number;
  /** Visible width of the text that names the scope and the Board's counts. */
  scopeLabelWidth: number;
  boardSummaryWidth: number | null;
  /** The Board body's geometry, when the Board is shown. */
  board: BoardBodyGeometry | null;
  /** The view bar's data-layout, or "none" before the bar has measured. */
  layout: string;
}

export interface BoardBodyGeometry {
  viewportHeight: number;
  boardBottom: number;
  bannerBottom: number | null;
  workspaceTop: number;
  workspaceBottom: number;
  queueClientHeight: number;
  queueScrollHeight: number;
}

function boardBodyGeometry(): BoardBodyGeometry | null {
  const board = rootElement.querySelector<HTMLElement>(".factory-board-v3");
  const workspace = board?.querySelector<HTMLElement>(":scope > .factory-board-v3__workspace");
  const queue = workspace?.querySelector<HTMLElement>(".factory-queue");
  if (!board || !workspace || !queue) return null;
  const banner = board.querySelector<HTMLElement>(":scope > .factory-prepr-error");
  const workspaceBox = workspace.getBoundingClientRect();
  return {
    viewportHeight: window.innerHeight,
    boardBottom: board.getBoundingClientRect().bottom,
    bannerBottom: banner ? banner.getBoundingClientRect().bottom : null,
    workspaceTop: workspaceBox.top,
    workspaceBottom: workspaceBox.bottom,
    queueClientHeight: queue.clientHeight,
    queueScrollHeight: queue.scrollHeight,
  };
}

const handle = {
  async render(state: ViewbarFixtureState) {
    reactRoot.render(<Bars {...state} />);
    await settle();
  },
  settle,
  setTheme(theme: "light" | "dark") {
    document.documentElement.setAttribute("data-theme", theme);
    return settle();
  },
  check(): ViewbarCheck {
    const violations: InvariantViolation[] = [];
    const bars: ViewbarCheck["bars"] = [];
    let hitTested = 0;
    for (const bar of rootElement.querySelectorAll<HTMLElement>(".factory-viewbar, .factory-board-v3__bar")) {
      const surface = bar.classList.contains("factory-viewbar") ? "factory-viewbar" : "factory-board-bar";
      const overlap = checkNoControlOverlap(bar, { surface, selector: BAR_UNITS });
      violations.push(...overlap.violations);
      violations.push(...checkNoHorizontalOverflow(bar, { surface }).violations);
      const hit = checkInteractiveHitTests(bar, { surface, probeCorners: true });
      violations.push(...hit.violations);
      hitTested += hit.checked;
      if (bar.scrollHeight > bar.clientHeight + 1) {
        violations.push({
          invariant: "control-outside-bounds",
          surface,
          target: surface,
          detail: `${surface} content is ${bar.scrollHeight}px tall in a ${bar.clientHeight}px bar`,
        });
      }
      bars.push({ bar: surface, units: overlap.checkedUnits, pairs: overlap.checkedPairs, height: bar.offsetHeight });
    }
    const visibleWidth = (selector: string) => {
      const element = rootElement.querySelector<HTMLElement>(selector);
      return element ? element.getBoundingClientRect().width : null;
    };
    return {
      violations,
      bars,
      hitTested,
      scopeLabelWidth: visibleWidth(".factory-scope-trigger__label") ?? 0,
      boardSummaryWidth: visibleWidth(".factory-board-v3__summary"),
      board: boardBodyGeometry(),
      layout: barLayout(rootElement),
    };
  },
  /**
   * The layout a freshly mounted bar picks for this state at this width: the
   * oracle for a bar that reached the same state through a history of
   * changes. It mounts out of sight beside the live bar, at the same width,
   * and unmounts after reading.
   */
  async freshLayout(state: ViewbarFixtureState): Promise<string> {
    const container = document.createElement("div");
    container.style.cssText = "position: fixed; inset: 0; visibility: hidden; pointer-events: none;";
    document.body.append(container);
    const oracle = createRoot(container);
    try {
      oracle.render(<Bars {...state} />);
      await settle();
      return barLayout(container);
    } finally {
      oracle.unmount();
      container.remove();
    }
  },
};

function barLayout(scope: HTMLElement): string {
  return scope.querySelector<HTMLElement>(".factory-viewbar")?.dataset.layout ?? "none";
}

declare global {
  interface Window {
    factoryViewbar?: typeof handle;
  }
}

window.factoryViewbar = handle;
