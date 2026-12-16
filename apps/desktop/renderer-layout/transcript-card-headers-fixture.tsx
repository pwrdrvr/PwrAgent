import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type {
  NavigationThreadSummary,
  ThreadLaunchedThread,
  ThreadTurnFailure,
} from "@pwragent/shared/contracts/navigation";
import "../src/renderer/src/styles/fonts.css";
import "../src/renderer/src/styles/app.css";
import { TranscriptActivity } from "../src/renderer/src/features/thread-detail/TranscriptActivity";
import { TranscriptLaunchedTodo } from "../src/renderer/src/features/thread-detail/TranscriptLaunchedTodo";
import { TranscriptPlan } from "../src/renderer/src/features/thread-detail/TranscriptPlan";
import { TranscriptReview } from "../src/renderer/src/features/thread-detail/TranscriptReview";
import { buildTurnFailureActivityEntries } from "../src/renderer/src/features/thread-detail/turn-failure-entries";
import { ThreadLinkProvider } from "../src/renderer/src/lib/thread-links";

/**
 * Every transcript card whose header row pairs a variable-length label with
 * a timestamp, rendered from the real components in the real stylesheet.
 */
export type CardHeaderKind =
  | "launchedChip"
  | "launchedPlainChip"
  | "activity"
  | "warningActivity"
  | "plan"
  | "review";

export type CardHeaderScenario = {
  /** Width of the transcript column holding the cards, in px. */
  width: number;
  /** The launched thread's title, which its chip shows. */
  chipTitle: string;
  /** The launch's verb: a fork, a handoff, or a plain start. */
  launchSource: "handoff_task" | "create_instance_thread" | "fork";
  /** Adds the "Setup failed" status chip to the launched card header. */
  setupFailed: boolean;
  /** Launches on another machine, which adds the chip's remote-viewer pop-out. */
  remote: boolean;
  /** The activity, warning, plan, and review header text. */
  summary: string;
  /** How long ago the entries happened; older entries print a date too. */
  age: "today" | "yesterday" | "older";
  theme: "dark" | "light";
};

export type CardHeaderMeasurement = {
  kind: CardHeaderKind;
  missing?: string;
  /** The transcript column's content box, which every card stays inside. */
  column: Box;
  card: Box;
  header: Box;
  /** The header's first item; the timestamp belongs on its row. */
  lead: Box;
  time: Box & { text: string; scrollWidth: number; clientWidth: number; lineHeight: number };
  /** Header items that sit side by side, with their visible text. */
  items: Array<Box & {
    name: string;
    scrollWidth: number;
    clientWidth: number;
    /** The item's own content against its own box, apart from any label. */
    ownScrollWidth: number;
    ownClientWidth: number;
    /** Empty width at the end of a thread chip, past its last part. */
    chipSlack: number;
    textOverflow: string;
    display: string;
    text: string;
  }>;
};

type Box = { left: number; right: number; top: number; bottom: number; width: number; height: number };

const DAY = 86_400_000;
const AGE_OFFSETS = { today: 0, yesterday: DAY, older: 40 * DAY } as const;

const root = createRoot(document.getElementById("root")!);

function at(age: CardHeaderScenario["age"]): number {
  // Midday keeps "today" today wherever the clock is when the test runs.
  const noon = new Date();
  noon.setHours(12, 0, 0, 0);
  return noon.getTime() - AGE_OFFSETS[age];
}

function launch(scenario: CardHeaderScenario, id: string, occurredAt: number): ThreadLaunchedThread {
  return {
    id,
    source: scenario.launchSource === "fork" ? "handoff_task" : scenario.launchSource,
    ...(scenario.launchSource === "fork" ? { seedMode: "fork" as const } : {}),
    occurredAt,
    title: scenario.chipTitle,
    projectLabel: "catalog",
    workspaceMode: "new_worktree",
    groupingMode: "subthread",
    startedThread: {
      backend: "codex",
      threadId: `child-${id}`,
      ...(scenario.setupFailed ? { setupFailure: "Worktree setup script exited 1." } : {}),
      ...(scenario.remote ? { instanceId: "fixture-peer", instanceLabel: "Linux VM" } : {}),
    },
  };
}

const TURN_FAILURE_ERROR = "The model connection closed before the response finished.";

/**
 * The accent-tinted card a failed turn adds to the transcript. Other warning
 * entries (Codex repair notices, backend warning tones) carry any summary, so
 * its label follows the scenario like the other cards'.
 */
function warningEntry(scenario: CardHeaderScenario, occurredAt: number) {
  const failure: ThreadTurnFailure = { id: "failure", turnId: "failed-turn", error: TURN_FAILURE_ERROR, occurredAt };
  return { ...buildTurnFailureActivityEntries([failure])[0]!, summary: scenario.summary };
}

function Card(props: { kind: CardHeaderKind; children: ReactNode }) {
  return <div data-card-kind={props.kind} style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>{props.children}</div>;
}

const fixture = {
  render(scenario: CardHeaderScenario): void {
    document.documentElement.dataset.theme = scenario.theme;
    const createdAt = at(scenario.age);
    const linked = launch(scenario, "linked", createdAt);
    const plain = launch(scenario, "plain", createdAt);
    const threads = [{
      id: linked.startedThread.threadId,
      title: scenario.chipTitle,
      titleSource: "user",
      source: "codex",
      linkedDirectories: [],
      inbox: { inInbox: true, unread: false },
      prs: [],
    } as unknown as NavigationThreadSummary];

    flushSync(() => root.render(
      // The transcript's rows are stretched items of a flex column, as in
      // `.transcript-list__items`, so a card's width is the column's.
      <div
        data-card-column=""
        style={{
          display: "flex",
          flexDirection: "column",
          gap: 12,
          padding: 16,
          width: scenario.width,
          boxSizing: "border-box",
          background: "var(--bg-app)",
        }}
      >
        <ThreadLinkProvider onShowThread={() => {}} threads={threads}>
          <Card kind="launchedChip">
            <TranscriptLaunchedTodo
              record={{ kind: "tool", id: linked.id, launchedAt: createdAt, createdAt, launch: linked }}
            />
          </Card>
        </ThreadLinkProvider>
        {/* With no thread links the chip is a plain span, not a ThreadChip. */}
        <Card kind="launchedPlainChip">
          <TranscriptLaunchedTodo
            record={{ kind: "tool", id: plain.id, launchedAt: createdAt, createdAt, launch: plain }}
          />
        </Card>
        <Card kind="activity">
          <TranscriptActivity
            entry={{ type: "activity", id: "activity", summary: scenario.summary, status: "completed", createdAt, details: [] }}
          />
        </Card>
        <Card kind="warningActivity">
          <TranscriptActivity entry={warningEntry(scenario, createdAt)} />
        </Card>
        <Card kind="plan">
          <TranscriptPlan
            entry={{
              type: "plan",
              id: "plan",
              createdAt,
              explanation: scenario.summary,
              steps: [{ step: "Check the header row", status: "completed" }],
            }}
          />
        </Card>
        <Card kind="review">
          <TranscriptReview
            entry={{ type: "review", id: "review", createdAt, status: "completed", review: scenario.summary }}
          />
        </Card>
      </div>,
    ));
  },

  measure(): CardHeaderMeasurement[] {
    return (Object.keys(HEADERS) as CardHeaderKind[]).map((kind) => {
      const empty: Box = { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 };
      const missing = (what: string): CardHeaderMeasurement => ({
        kind,
        missing: what,
        column: empty,
        card: empty,
        header: empty,
        lead: empty,
        time: { ...empty, text: "", scrollWidth: 0, clientWidth: 0, lineHeight: 0 },
        items: [],
      });
      const card = document.querySelector(`[data-card-kind="${kind}"]`)?.firstElementChild;
      const header = card?.querySelector<HTMLElement>(HEADERS[kind]);
      if (!card || !header) return missing("header");
      const lead = header.querySelector(LEADS[kind]);
      const time = header.querySelector<HTMLElement>("time");
      if (!lead) return missing("lead");
      if (!time) return missing("time");
      return {
        kind,
        column: contentBox(document.querySelector("[data-card-column]")!),
        card: box(card),
        header: box(header),
        lead: box(lead),
        time: {
          ...box(time),
          text: time.textContent ?? "",
          scrollWidth: time.scrollWidth,
          clientWidth: time.clientWidth,
          lineHeight: Number.parseFloat(getComputedStyle(time).lineHeight)
            || Number.parseFloat(getComputedStyle(time).fontSize) * 1.4,
        },
        items: [...header.children].map((child, index) => {
          const element = child as HTMLElement;
          // The visible text lives in the deepest ellipsis-capable element.
          const label = element.querySelector<HTMLElement>(".thread-chip__label, .transcript-launched-todo__verb, .transcript-launched-todo__status-label") ?? element;
          return {
            ...box(element),
            name: `${index}:${element.className}`,
            scrollWidth: label.scrollWidth,
            clientWidth: label.clientWidth,
            ownScrollWidth: element.scrollWidth,
            ownClientWidth: element.clientWidth,
            chipSlack: chipSlack(element),
            textOverflow: getComputedStyle(label).textOverflow,
            display: getComputedStyle(label).display,
            text: label.textContent ?? "",
          };
        }),
      };
    });
  },
};

/** Each card's header row: the label, its chips, and its actions. */
const HEADERS: Record<CardHeaderKind, string> = {
  launchedChip: ".transcript-launched-todo__header",
  launchedPlainChip: ".transcript-launched-todo__header",
  activity: ".transcript-activity__header",
  warningActivity: ".transcript-activity__header",
  plan: ".transcript-plan__header",
  review: ".transcript-review__header",
};

/** The text that starts each header's first line. */
const LEADS: Record<CardHeaderKind, string> = {
  launchedChip: ".transcript-launched-todo__verb",
  launchedPlainChip: ".transcript-launched-todo__verb",
  activity: ".transcript-activity__label",
  warningActivity: ".transcript-activity__label",
  plan: ".transcript-plan__summary",
  review: ".transcript-review__eyebrow",
};

/** How far a thread chip (or its group) runs past its own contents. */
function chipSlack(element: HTMLElement): number {
  const pill = element.matches(".thread-chip") ? element : element.querySelector<HTMLElement>(".thread-chip");
  if (!pill) return 0;
  const groupTail = element === pill ? 0 : box(element).right - box(element.lastElementChild!).right;
  const style = getComputedStyle(pill);
  const inset = Number.parseFloat(style.paddingRight) + Number.parseFloat(style.borderRightWidth);
  // A range reaches the end of the pill's contents whether its title sits
  // in a label element or directly in the pill.
  const contents = document.createRange();
  contents.selectNodeContents(pill);
  const pillTail = box(pill).right - contents.getBoundingClientRect().right - inset;
  return Math.max(groupTail, pillTail);
}

function contentBox(element: Element): Box {
  const outer = box(element);
  const style = getComputedStyle(element);
  const left = outer.left + Number.parseFloat(style.paddingLeft);
  const right = outer.right - Number.parseFloat(style.paddingRight);
  return { ...outer, left, right, width: right - left };
}

function box(element: Element): Box {
  const rect = element.getBoundingClientRect();
  return {
    left: rect.left,
    right: rect.right,
    top: rect.top,
    bottom: rect.bottom,
    width: rect.width,
    height: rect.height,
  };
}

declare global {
  interface Window {
    transcriptCardHeaders: typeof fixture;
  }
}

window.transcriptCardHeaders = fixture;
