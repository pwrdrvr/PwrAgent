import type { ProgressStripProps } from "../../components/ProgressStrip";

// Every background update offer, run and result, outside React. The producers
// publish one item per product; the sidebar's tray and the masthead button
// (the same rows when the sidebar is hidden) read one view of them.
//
// The rules live here, not in a component, because they are about sequences of
// events: a row must hold still under the pointer, a dismissal acts at once,
// and Update all runs only what its label says. See
// docs/app-update-banner.md, "The Updates tray".

/** Top to bottom. Never by state or arrival, so rows do not reshuffle. */
export const UPDATE_ITEM_ORDER = ["pwragent", "codex", "grok", "antigravity"] as const;

export type UpdateItemKey = (typeof UPDATE_ITEM_ORDER)[number];

export type UpdateItemState = "offer" | "running" | "succeeded" | "unchanged" | "failed";

export type UpdateItemAction = {
  /** `update` is the only kind Update all may run. */
  kind: "update" | "restart" | "install" | "check" | "copy" | "releases" | "retry";
  label: string;
  /** Accessible name. It starts with the visible label (WCAG 2.5.3). */
  name: string;
  /** What the action does, as its tooltip and description. */
  detail?: string;
  disabled?: boolean;
  run: () => void;
};

export type UpdateItemLink =
  | { kind: "release-notes"; url: string }
  | { kind: "settings"; run: () => void }
  /** Puts the offer off. The row leaves at once, as it does for Dismiss. */
  | { kind: "snooze"; label: string; name: string; run: () => void };

export type UpdateItemStrip = Omit<ProgressStripProps, "children" | "flat">;

export type UpdateItem = {
  key: UpdateItemKey;
  /** The name a sentence uses: "Updating Codex", "Codex and Grok Build". */
  product: string;
  state: UpdateItemState;
  /** An offer the operator is worse off without, such as a too-old Codex. */
  warning?: boolean;
  title: string;
  fact?: string;
  link?: UpdateItemLink;
  action?: UpdateItemAction;
  /** Drawn in place of the offer in every state but `offer`. */
  strip?: UpdateItemStrip;
  /** Absent while a run has nothing to dismiss yet. */
  dismiss?: () => void;
  /** Takes Dismiss's place while a wait can still be called off. */
  cancel?: { label: string; disabled: boolean; run: () => void };
  /** Spoken once when it changes. A running item says nothing. */
  announcement?: string;
};

export type UpdateRow = {
  item: UpdateItem;
  /** The item is gone, but the row is held in place until the pointer leaves. */
  withdrawn: boolean;
};

export type UpdatesView = {
  rows: readonly UpdateRow[];
  /** The rows sit behind one summary row. */
  summary: boolean;
  open: boolean;
  held: boolean;
  /** The row to scroll into view. A new object asks again. */
  reveal?: { key: UpdateItemKey };
};

export type UpdateAnnouncement = { id: number; text: string };

export type UpdatesStore = {
  /** A producer's current item, or nothing. */
  set: (key: UpdateItemKey, item: UpdateItem | undefined) => void;
  /** The pointer or keyboard focus is on the rows, so they must hold still. */
  hold: (held: boolean) => void;
  dismiss: (key: UpdateItemKey) => void;
  snooze: (key: UpdateItemKey) => void;
  toggle: () => void;
  /** The operator pressed a row's own button. */
  press: (key: UpdateItemKey, action: UpdateItemAction) => void;
  updateAll: () => void;
  subscribe: (listener: () => void) => () => void;
  getView: () => UpdatesView;
  /** The operator opened the rows somewhere other than the tray. */
  opened: () => void;
  /**
   * Whether the operator is using the rows, for the toast stack above them:
   * they are held, or this notification is about something the operator did.
   * A tap ends its hover before it clicks, so the hold alone misses it.
   */
  inUse: () => boolean;
  getAnnouncements: () => readonly UpdateAnnouncement[];
  /** The tray's element while it is mounted, for the toast stack to clear. */
  trayRef: { current: HTMLElement | null };
};

/** Kinds that replace their own row's buttons with a strip. */
export const STARTS_WORK: ReadonlySet<UpdateItemAction["kind"]> = new Set([
  "update", "install", "check", "retry", "restart",
]);

/** Enough to outlast a burst at launch without the region growing. */
const ANNOUNCEMENTS_KEPT = UPDATE_ITEM_ORDER.length * 2;

export function createUpdatesStore(): UpdatesStore {
  const latest = new Map<UpdateItemKey, UpdateItem>();
  const spoken = new Map<UpdateItemKey, string>();
  const listeners = new Set<() => void>();
  let announcements: readonly UpdateAnnouncement[] = [];
  let announcementId = 0;
  let choice: boolean | undefined;
  let autoOpen = false;
  let acting = false;
  // The operator started these. Their producers publish the run in a later
  // commit, which still counts as the operator's doing.
  const started = new Map<UpdateItemKey, { reveal: boolean }>();
  // Failed while the rows were held, so not scrolled to yet.
  const unseenFailures = new Set<UpdateItemKey>();
  let reveal: UpdatesView["reveal"];
  let view: UpdatesView = { rows: [], summary: false, open: false, held: false };

  const commit = (rows: readonly UpdateRow[], wantsHold: boolean): void => {
    // Rows that emptied under the pointer leave no pointer event behind.
    const held = wantsHold && rows.length > 0;
    const active = rows.some((row) => row.item.state !== "offer");
    // While held, a summary stays though one row is left, and rows opened for
    // a run stay open though its result was dismissed.
    const summary = rows.length >= 2 || (held && view.summary);
    autoOpen = active || (held && autoOpen);
    if (!summary) choice = undefined;
    if (!held) {
      const failed = rows.find((row) => unseenFailures.has(row.item.key));
      if (failed) reveal = { key: failed.item.key };
      // One that is still to be listed keeps its turn.
      for (const row of rows) unseenFailures.delete(row.item.key);
    }
    view = { rows, summary, held, open: summary && (choice ?? autoOpen), reveal };
    for (const listener of listeners) listener();
  };

  const byOperator = (act: () => void): void => {
    acting = true;
    try {
      act();
    } finally {
      acting = false;
    }
  };

  const latestRows = (): UpdateRow[] =>
    UPDATE_ITEM_ORDER.flatMap((key) => {
      const item = latest.get(key);
      return item ? [{ item, withdrawn: false }] : [];
    });

  const refresh = (held = view.held): void => {
    if (!held || view.rows.length === 0) {
      commit(latestRows(), held);
      return;
    }
    commit(
      view.rows.map((row) => {
        const item = latest.get(row.item.key);
        if (item) return item === row.item && !row.withdrawn ? row : { item, withdrawn: false };
        return row.withdrawn ? row : { item: row.item, withdrawn: true };
      }),
      held,
    );
  };

  const announce = (key: UpdateItemKey, item: UpdateItem | undefined): void => {
    // An item that leaves keeps its last words, so the same offer re-read is
    // not spoken twice. A run clears them, so a second failure is.
    if (!item) return;
    const text = item.announcement;
    if (text === undefined) {
      spoken.delete(key);
      return;
    }
    if (spoken.get(key) === text) return;
    spoken.set(key, text);
    announcementId += 1;
    announcements = [...announcements, { id: announcementId, text }].slice(-ANNOUNCEMENTS_KEPT);
  };

  const remove = (key: UpdateItemKey, act: (item: UpdateItem) => void): void => {
    const row = view.rows.find((candidate) => candidate.item.key === key);
    if (!row) return;
    // Taken out before the producer answers. If the producer refuses, it
    // publishes the item again and the row returns like any arrival.
    byOperator(() => {
      latest.delete(key);
      unseenFailures.delete(key);
      commit(view.rows.filter((candidate) => candidate !== row), view.held);
      // Released by the last row leaving: show what arrived meanwhile.
      if (!view.held) refresh(false);
      act(row.item);
    });
  };

  return {
    set(key, item) {
      const previous = latest.get(key);
      if (previous === item) return;
      if (item) latest.set(key, item);
      else latest.delete(key);
      announce(key, item);
      if (item?.state !== "failed") unseenFailures.delete(key);
      else if (previous?.state !== "failed") unseenFailures.add(key);
      const start = started.get(key);
      if (!start) {
        refresh();
        return;
      }
      started.delete(key);
      if (start.reveal) reveal = { key };
      byOperator(refresh);
    },
    hold(held) {
      if (held === view.held || (held && view.rows.length === 0)) return;
      refresh(held);
    },
    dismiss(key) {
      remove(key, (item) => item.dismiss?.());
    },
    snooze(key) {
      remove(key, (item) => {
        if (item.link?.kind === "snooze") item.link.run();
      });
    },
    toggle() {
      if (!view.summary) return;
      choice = !view.open;
      byOperator(() => commit(view.rows, view.held));
    },
    opened() {
      byOperator(() => commit(view.rows, view.held));
    },
    press(key, action) {
      if (STARTS_WORK.has(action.kind)) started.set(key, { reveal: true });
      action.run();
    },
    updateAll() {
      // Read once: the first run publishes, which replaces the view's rows.
      const items = updateAllItems(view.rows);
      // Rows closed over the offers would hide the runs this starts.
      if (choice === false) {
        choice = undefined;
        byOperator(() => commit(view.rows, view.held));
      }
      for (const item of items) {
        started.set(item.key, { reveal: false });
        item.action?.run();
      }
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getView: () => view,
    inUse: () => view.held || acting,
    getAnnouncements: () => announcements,
    trayRef: { current: null },
  };
}

/**
 * What Update all runs: offers whose own button says Update. Never Restart,
 * Install, Check, Copy or a retry, which each do something its label does not
 * say.
 */
export function updateAllItems(rows: readonly UpdateRow[]): UpdateItem[] {
  return rows.flatMap(({ item, withdrawn }) =>
    !withdrawn && item.state === "offer" && item.action?.kind === "update" && !item.action.disabled
      ? [item]
      : []);
}

function sentenceList(names: readonly string[]): string {
  if (names.length < 3) return names.join(" and ");
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** Update all's name, or nothing when fewer than two rows would run. */
export function updateAllCopy(
  rows: readonly UpdateRow[],
): { name: string; detail: string } | undefined {
  const items = updateAllItems(rows);
  if (items.length < 2) return undefined;
  const name = `Update all: ${sentenceList(items.map((item) => item.product))}`;
  const restartWaits = rows.some((row) => row.item.key === "pwragent");
  return { name, detail: restartWaits ? `${name}. PwrAgent waits for Restart.` : name };
}

export type UpdatesSummary = {
  tone: "offer" | "warning" | "error";
  title: string;
  names: string;
};

/** The summary row. A failure outranks a run: only it needs the operator. */
export function updatesSummary(rows: readonly UpdateRow[]): UpdatesSummary {
  const items = rows.map((row) => row.item);
  const names = items.map((item) => item.product).join(", ");
  const failed = items.filter((item) => item.state === "failed");
  if (failed.length > 0) {
    return {
      tone: "error",
      title: failed.length === 1
        ? `${failed[0]!.product} update failed`
        : `${failed.length} updates failed`,
      names,
    };
  }
  const running = items.filter((item) => item.state === "running");
  const tone = items.some((item) => item.warning) ? "warning" : "offer";
  if (running.length === 1) {
    const percent = running[0]!.strip?.track?.percent;
    return {
      tone,
      title: `Updating ${running[0]!.product}${percent === undefined ? "" : ` · ${percent}%`}`,
      names,
    };
  }
  if (running.length > 1) {
    return { tone, title: `Updating ${running.length} of ${items.length}`, names };
  }
  return { tone, title: items.length === 1 ? "1 update" : `${items.length} updates`, names };
}
