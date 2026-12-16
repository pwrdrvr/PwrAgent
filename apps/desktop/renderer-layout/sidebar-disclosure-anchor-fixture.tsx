import { useEffect, useState, type CSSProperties } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  buildThreadIdentityKey,
  type NavigationDirectorySummary,
  type NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import "../src/renderer/src/styles/app.css";
import { FixtureSidebar } from "../src/renderer/src/test/navigation-presentation-fixture";
import type {
  DisclosureControl,
  DisclosureModelCase,
  DisclosureOwnerAnswer,
} from "./sidebar-disclosure-anchor-model";

/**
 * The real Sidebar in the Directories lens, with an owner that applies every
 * fold the list asks for: Unpinned, Snoozed, Settled and sub-thread trays.
 * Project disclosure is the list's own state.
 */

declare global {
  interface Window {
    mountDisclosureCase(spec: DisclosureModelCase): Promise<void>;
  }
}

const NOW = Date.now();
const noop = () => undefined;
const noopAsync = async () => undefined;

function buildCase(spec: DisclosureModelCase) {
  const threads: NavigationThreadSummary[] = [];
  const directories: NavigationDirectorySummary[] = [];
  spec.projects.forEach((project, projectIndex) => {
    const number = projectIndex + 1;
    const path = `/fixture/project-${number}`;
    const own: NavigationThreadSummary[] = [];
    const add = (title: string, extra: Partial<NavigationThreadSummary>) => {
      own.push({
        id: `p${number}-t${own.length + 1}`,
        title,
        titleSource: "explicit",
        source: "codex",
        executionMode: "default",
        updatedAt: 1_800_000_000_000 - own.length,
        linkedDirectories: [{ id: path, kind: "local", label: `Project ${number}`, path }],
        inbox: { inInbox: false },
        ...extra,
      });
    };
    for (let index = 0; index < project.pins; index++) {
      add(`Pinned ${number}.${index + 1}`, { pinnedRank: String((index + 1) * 1024) });
    }
    for (let index = 0; index < project.unpinned; index++) add(`Thread ${number}.${index + 1}`, {});
    // The first unpinned thread parents the sub-threads.
    const parent = own[project.pins];
    if (parent && project.children > 0) {
      parent.subthreadsCollapsed = !project.childrenOpen;
      for (let index = 0; index < project.children; index++) {
        add(`Child ${number}.${index + 1}`, { parentThreadId: parent.id, updatedAt: (parent.updatedAt ?? 0) - 1 - index });
      }
    }
    for (let index = 0; index < project.settled; index++) add(`Settled ${number}.${index + 1}`, { settledAt: 1_000 });
    for (let index = 0; index < project.snoozed; index++) {
      add(`Snoozed ${number}.${index + 1}`, { snoozedUntil: NOW + 3_600_000 });
    }
    threads.push(...own);
    directories.push({
      key: `directory:${path}`,
      kind: "directory",
      label: `Project ${number}`,
      path,
      threadKeys: own.map((thread) => buildThreadIdentityKey(thread.source, thread.id)),
      needsAttentionCount: 0,
      directoryThreadsCollapsed: !project.unpinnedOpen,
      settledCollapsed: !project.settledOpen,
      snoozedCollapsed: !project.snoozedOpen,
    });
  });
  return { directories, threads };
}

// How the owner answers the next fold of a section or sub-thread tray: at
// once, after a delay (IPC to a busy or remote owner), or not at all (a
// rejected write). Project disclosure is the list's own state.
// A late write settles when it lands, as the owner's does: the list reveals
// a command's result until the command settles.
let ownerAnswer: DisclosureOwnerAnswer = { kind: "now" };
const answer = async (apply: () => void): Promise<void> => {
  const current = ownerAnswer;
  if (current.kind === "now") apply();
  else if (current.kind === "late") {
    await new Promise<void>((resolve) => window.setTimeout(() => {
      apply();
      resolve();
    }, current.delayMs));
  }
};

function DisclosureCase({ spec }: { spec: DisclosureModelCase }) {
  const [state, setState] = useState(() => buildCase(spec));
  const [loaded, setLoaded] = useState(!spec.startEmpty);
  useEffect(() => {
    if (!loaded) requestAnimationFrame(() => setLoaded(true));
  }, [loaded]);
  const patchDirectory = (key: string, patch: Partial<NavigationDirectorySummary>) =>
    setState((current) => ({
      ...current,
      directories: current.directories.map((directory) => directory.key === key ? { ...directory, ...patch } : directory),
    }));
  const selected = spec.selected
    ? state.threads.find((thread) => thread.id === spec.selected)
    : undefined;
  return (
    <div
      className="app-shell"
      style={{ "--sidebar-width": spec.projectIndex ? "480px" : "340px", height: "100vh" } as CSSProperties}
    >
      <FixtureSidebar
        backends={[]}
        browseMode="directories"
        directories={loaded ? state.directories : []}
        threads={loaded ? state.threads : []}
        loading={false}
        selectedItemKey={selected ? buildThreadIdentityKey(selected.source, selected.id) : undefined}
        snoozeClockNow={NOW}
        onBrowseModeChange={noop}
        onCreateThread={noopAsync}
        onOpenLaunchpad={noopAsync}
        onSelectThread={noop}
        {...(spec.projectIndex
          ? {
              projectIndexHidden: false,
              onProjectIndexHiddenChange: noop,
              projectIndexWidth: null,
              onProjectIndexWidthChange: noop,
            }
          : {})}
        onReorderThreadPins={noopAsync}
        onSetDirectoryThreadsCollapsed={async (directory, collapsed) =>
          answer(() => patchDirectory(directory.key, { directoryThreadsCollapsed: collapsed }))}
        onSetDirectorySettledCollapsed={async (directory, collapsed) =>
          answer(() => patchDirectory(directory.key, { settledCollapsed: collapsed }))}
        onSetDirectorySnoozedCollapsed={async (directory, collapsed) =>
          answer(() => patchDirectory(directory.key, { snoozedCollapsed: collapsed }))}
        onSetSubthreadsCollapsed={async (parent, collapsed) =>
          answer(() => setState((current) => ({
            ...current,
            threads: current.threads.map((thread) =>
              thread.id === parent.id ? { ...thread, subthreadsCollapsed: collapsed } : thread),
          })))}
      />
      <main className="app-main" />
    </div>
  );
}

// The element that scrolls is the lane inside the scroll region, which only
// clips (`.directory-groups` here).
const lane = (): HTMLElement | null => {
  const header = document.querySelector(".directory-row__summary");
  for (let element = header?.parentElement; element; element = element.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(element).overflowY)) return element;
  }
  return null;
};

const controlElements = (): Array<{ id: string; kind: DisclosureControl["kind"]; element: HTMLElement; expanded: boolean }> => {
  const found: Array<{ id: string; kind: DisclosureControl["kind"]; element: HTMLElement; expanded: boolean }> = [];
  for (const header of document.querySelectorAll<HTMLElement>(".directory-row__summary")) {
    const key = header.closest<HTMLElement>(".directory-row")?.dataset.directoryKey ?? "";
    found.push({ id: `project ${key}`, kind: "project", element: header, expanded: header.getAttribute("aria-expanded") === "true" });
  }
  for (const divider of document.querySelectorAll<HTMLElement>(".directory-row__thread-divider[data-section]")) {
    const key = divider.closest<HTMLElement>(".directory-row")?.dataset.directoryKey ?? "";
    const label = divider.querySelector<HTMLElement>(".directory-row__thread-divider-label");
    const expanded = (divider.getAttribute("aria-expanded")
      ?? divider.querySelector("[aria-expanded]")?.getAttribute("aria-expanded")) === "true";
    if (label) found.push({ id: `section ${key} ${divider.dataset.section}`, kind: "section", element: label, expanded });
  }
  for (const toggle of document.querySelectorAll<HTMLElement>(".thread-row__subthread-toggle")) {
    const name = (toggle.getAttribute("aria-label") ?? "").replace(/^(Expand|Collapse) /, "");
    found.push({ id: `subthreads ${name}`, kind: "subthreads", element: toggle, expanded: toggle.getAttribute("aria-expanded") === "true" });
  }
  return found;
};

// What a press at the point lands on, the selected-thread dock and any
// portal included.
const elementAt = (x: number, y: number): Element | null => document.elementFromPoint(x, y);

/** The part of the element the operator can see and press, or null. */
const visiblePart = (element: HTMLElement): DisclosureControl["visible"] => {
  const scroller = lane();
  if (!scroller) return null;
  const box = element.getBoundingClientRect();
  const bounds = scroller.getBoundingClientRect();
  const top = Math.max(box.top, bounds.top);
  const bottom = Math.min(box.bottom, bounds.bottom);
  const left = Math.max(box.left, bounds.left);
  const right = Math.min(box.right, bounds.right);
  if (bottom - top < 1 || right - left < 1) return null;
  // Scan rows of the clipped box: a stuck dock or divider can cover part of it.
  let first: number | undefined;
  let last: number | undefined;
  for (let y = top + 0.5; y < bottom; y += 1) {
    const hit = elementAt((left + right) / 2, y);
    if (hit && element.contains(hit)) {
      first ??= y - 0.5;
      last = y + 0.5;
    }
  }
  return first === undefined || last === undefined ? null : { left, right, top: first, bottom: last };
};

window.disclosureProbe = {
  controls: () => controlElements().map(({ id, kind, element, expanded }) => {
    // A divider stuck to the list's bottom sits above its resting place.
    const divider = kind === "section" ? element.closest(".directory-row__thread-divider") : null;
    const origin = divider?.previousElementSibling;
    const stuckToBottom = Boolean(divider && origin?.classList.contains("directory-row__thread-divider-origin")
      && divider.getBoundingClientRect().top < origin.getBoundingClientRect().top - 1);
    // Stuck to the top: drawn below where it rests in the list.
    const sticky = element.closest<HTMLElement>(".directory-row__header, .directory-row__thread-divider");
    let stuckToTop = false;
    if (sticky && getComputedStyle(sticky).position === "sticky") {
      const drawn = element.getBoundingClientRect().top;
      const position = sticky.style.position;
      sticky.style.position = "static";
      stuckToTop = drawn > element.getBoundingClientRect().top + 1;
      sticky.style.position = position;
    }
    const rect = element.getBoundingClientRect();
    return { id, kind, expanded, stuckToBottom, stuckToTop, box: { top: rect.top, bottom: rect.bottom }, visible: visiblePart(element) };
  }),
  hits: (id, x, y) => {
    const control = controlElements().find((candidate) => candidate.id === id);
    const hit = elementAt(x, y);
    return Boolean(control && hit && control.element.contains(hit));
  },
  scrollLane: (fraction) => {
    const scroller = lane();
    if (scroller) scroller.scrollTop = Math.round(fraction * (scroller.scrollHeight - scroller.clientHeight));
  },
  laneScrollTop: () => lane()?.scrollTop ?? 0,
  setOwnerAnswer: (next) => {
    ownerAnswer = next;
  },
  focusControl: (id) => {
    const control = controlElements().find((candidate) => candidate.id === id);
    const button = control?.element.closest<HTMLElement>("button");
    button?.focus({ preventScroll: true });
    return Boolean(button && document.activeElement === button);
  },
  dockReserve: () => {
    const region = lane()?.closest<HTMLElement>(".sidebar__scroll-region");
    return Number.parseFloat(region?.style.getPropertyValue("--selected-thread-dock-reserve") ?? "") || 0;
  },
  dockEdges: () => {
    const scroller = lane();
    const region = scroller?.closest<HTMLElement>(".sidebar__scroll-region");
    if (!scroller || !region) return { top: null, bottom: null };
    const reserve = Number.parseFloat(region.style.getPropertyValue("--selected-thread-dock-reserve")) || 0;
    const bounds = scroller.getBoundingClientRect();
    return {
      top: region.classList.contains("has-selected-thread-dock-top") ? bounds.top + reserve : null,
      bottom: region.classList.contains("has-selected-thread-dock-bottom") ? bounds.bottom - reserve : null,
    };
  },
  lastPressedControl: () => lastPressedControl,
  describeAt: (x, y) => document.elementsFromPoint(x, y).slice(0, 3)
    .map((element) => `${element.tagName.toLowerCase()}.${[...element.classList].join(".")}`)
    .join(" > "),
  laneLimits: () => {
    const scroller = lane();
    if (!scroller) return { atTop: true, atBottom: true };
    return {
      atTop: scroller.scrollTop <= 0,
      atBottom: scroller.scrollTop >= scroller.scrollHeight - scroller.clientHeight - 1,
    };
  },
  scrollProjectPast: (key, past) => {
    const scroller = lane();
    const row = document.querySelector(`.directory-row[data-directory-key="${CSS.escape(key)}"]`);
    if (scroller && row) {
      scroller.scrollTop += row.getBoundingClientRect().top - scroller.getBoundingClientRect().top + past;
    }
  },
  topStackEdge: (id) => stackEdge(id, "top"),
  bottomStackEdge: (id) => stackEdge(id, "bottom"),
};

// Where the stack stuck to one edge of the list ends, read along the
// control's middle from that edge: the dock, then each header or divider
// stuck there, up to the control's own disclosure. Given as where the
// control's own top (or bottom) is when its disclosure rests against it.
function stackEdge(id: string, side: "top" | "bottom"): number | null {
  const control = controlElements().find((candidate) => candidate.id === id)?.element;
  const scroller = lane();
  if (!control || !scroller) return null;
  const disclosure = control.closest(".directory-row__thread-divider, .directory-row__summary") ?? control;
  const box = control.getBoundingClientRect();
  const x = (box.left + box.right) / 2;
  const bounds = scroller.getBoundingClientRect();
  let edge = side === "top" ? bounds.top : bounds.bottom;
  for (let guard = 0; guard < 12; guard++) {
    // A couple of pixels in: the region can clip the list's last pixel row.
    const hit = elementAt(x, side === "top" ? edge + 2 : edge - 2);
    if (!hit || disclosure.contains(hit) || control.contains(hit)) break;
    const dock = hit.closest(".selected-thread-dock, .selected-thread-dock-band");
    const sticky = dock ? null : hit.closest<HTMLElement>(".directory-row__header, .directory-row__thread-divider");
    let stuck = false;
    if (sticky && getComputedStyle(sticky).position === "sticky") {
      const drawn = sticky.getBoundingClientRect().top;
      const position = sticky.style.position;
      sticky.style.position = "static";
      const resting = sticky.getBoundingClientRect().top;
      sticky.style.position = position;
      stuck = side === "top" ? drawn > resting + 1 : drawn < resting - 1;
    }
    const member = dock ?? (stuck ? sticky : null);
    if (!member) break;
    const memberBox = member.getBoundingClientRect();
    const next = side === "top" ? memberBox.bottom : memberBox.top;
    if (side === "top" ? next <= edge : next >= edge) break;
    edge = next;
  }
  const outer = disclosure.getBoundingClientRect();
  return side === "top" ? edge + box.top - outer.top : edge - (outer.bottom - box.bottom);
}

// Which control each pointer press landed on. Layout can still change between
// choosing a point and pressing it (the selected-thread dock arrives with a
// late render), and a press that lands on something else says nothing about
// the control.
let lastPressedControl: string | undefined;
document.addEventListener("pointerdown", (event) => {
  const target = event.target instanceof Element ? event.target : null;
  lastPressedControl = controlElements().find((control) => target && control.element.contains(target))?.id;
}, true);

let root: Root | undefined;
window.mountDisclosureCase = async (spec) => {
  ownerAnswer = { kind: "now" };
  root?.unmount();
  const host = document.getElementById("root")!;
  root = createRoot(host);
  root.render(<DisclosureCase key={JSON.stringify(spec)} spec={spec} />);
  for (let frame = 0; frame < 4; frame++) await new Promise((resolve) => requestAnimationFrame(resolve));
};
