/**
 * A Directories lens to fold and open things in. Each project's threads are
 * pins, unpinned roots (the first one parenting `children` sub-threads),
 * settled and snoozed roots; `selected` names a thread id (`p<project>-t<n>`),
 * which docks at the top of the list while its row is scrolled away.
 */
export type DisclosureModelProject = {
  pins: number;
  unpinned: number;
  children: number;
  childrenOpen: boolean;
  settled: number;
  snoozed: number;
  unpinnedOpen: boolean;
  settledOpen: boolean;
  snoozedOpen: boolean;
};

export type DisclosureModelCase = {
  projects: DisclosureModelProject[];
  selected?: string;
  /** Render the list empty first, as while the directory index loads. */
  startEmpty?: boolean;
  /** Show the Project Index beside the list, in a sidebar wide enough for it. */
  projectIndex?: boolean;
};

/**
 * A disclosure control the operator can press, by a name that survives the
 * press (labels flip between Show and Hide), with the part of it that is
 * on screen: inside the lane and what a press there would land on.
 */
export type DisclosureControl = {
  id: string;
  kind: "project" | "section" | "subthreads";
  expanded: boolean;
  /** A section divider stuck to the bottom of the list, above where it rests. */
  stuckToBottom: boolean;
  /** A header or divider stuck to the top of the list, below where it rests. */
  stuckToTop: boolean;
  /** Where the control is drawn, covered or not. */
  box: { top: number; bottom: number };
  visible: { left: number; top: number; right: number; bottom: number } | null;
};

export type DisclosureAction =
  | { kind: "scroll"; fraction: number }
  | {
    kind: "press";
    pick: number;
    x: number;
    y: number;
    owner: "now" | "late" | "never";
    via: "pointer" | "keyboard";
    /** A wheel scroll made while a late fold is pending. */
    wheel: number | undefined;
  }
  /** A Project Index jump, when the case shows the index. */
  | { kind: "jump"; pick: number };

/** How the owner answers a section or sub-thread fold. */
export type DisclosureOwnerAnswer = { kind: "now" } | { kind: "late"; delayMs: number } | { kind: "never" };

export type DisclosureProbe = {
  setOwnerAnswer(answer: DisclosureOwnerAnswer): void;
  /** Focus the control's button without scrolling, for a keyboard press. */
  focusControl(id: string): boolean;
  controls(): DisclosureControl[];
  /** True when a press at the point would land on the control. */
  hits(id: string, x: number, y: number): boolean;
  scrollLane(fraction: number): void;
  laneScrollTop(): number;
  /** The strip the selected-thread dock takes at an edge of the list, in px, once it has docked. */
  dockReserve(): number;
  /** Where the dock's strip begins at each edge it is docked to. */
  dockEdges(): { top: number | null; bottom: number | null };
  /** The control the last pointer press landed on, if any. */
  lastPressedControl(): string | undefined;
  /** The topmost elements at a point, portals included, for failure reports. */
  describeAt(x: number, y: number): string;
  laneLimits(): { atTop: boolean; atBottom: boolean };
  /** Scroll the lane so the project's top is `past` px above the lane's top. */
  scrollProjectPast(key: string, past: number): void;
  /**
   * Where the control's top is when its disclosure (the divider, header or
   * toggle around it) rests just under the stack stuck to the top of the
   * list: the dock, then each header or divider stuck under it, read down
   * the control's middle. Null when the control is gone.
   */
  topStackEdge(id: string): number | null;
  /** The mirror at the bottom: where the control's bottom is when its disclosure rests just above that stack. */
  bottomStackEdge(id: string): number | null;
};

declare global {
  interface Window {
    disclosureProbe: DisclosureProbe;
  }
}
