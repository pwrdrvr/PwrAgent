import type { StartProgress } from "../../packages/federation/relay/viewer";
import type { ThreadStartupStageId } from "../../packages/shared/src/contracts/agent";
import { newerThreadStartupStages } from "../../packages/shared/src/thread-startup-stages";
import type { Computer, Thread } from "./dashboard";

/** What each step of a start is called here. Only the steps this start was asked to take. */
export type StepName = { id: ThreadStartupStageId; label: string };
export type Step = StepName & { state: "done" | "now" | "failed" | "later"; ms?: number };

/**
 * A new thread that its computer is still making. `draft` is what the person
 * asked for, to ask again if this comes to nothing.
 */
export type Start<Draft = unknown> = {
  /** The request's own ID. Repeating it finds the same thread. */
  id: string;
  host: Computer;
  remote?: string;
  machine: string;
  project?: string;
  title: string;
  /** The first message, and what was written after it. */
  text: string;
  later: string;
  at: number;
  names: StepName[];
  draft: Draft;
  /** No connection has asked about it since this iPhone started. */
  waiting?: boolean;
  report?: StartProgress & { got: number };
  /** Why it stopped. With a thread, only its setup failed, and nothing was sent. */
  problem?: string;
  thread?: Thread;
};

/** What to do about a start that ended. */
export type Next =
  /** Its page is open, so the page becomes the thread, or says why there is none. */
  | "open"
  /** The person is elsewhere. Say so there, and open nothing. */
  | "tell";

/**
 * Every start on this iPhone that is not settled. A start leaves this list
 * exactly once, and whoever takes it out owns its first message.
 */
export class Starts<Draft = unknown> {
  readonly items: Start<Draft>[] = [];
  /** The one whose page is open. */
  shown?: Start<Draft>;

  constructor(private readonly changed: (host: Computer) => void) {}

  has(start: Start<Draft>) { return this.items.includes(start); }
  /** Those that a computer still works on. */
  get working() { return this.items.filter(({ problem }) => problem === undefined); }

  add(start: Start<Draft>) {
    // A saved list can be read after its start is back.
    if (this.items.some(({ id }) => id === start.id)) return;
    this.items.unshift(start);
    this.changed(start.host);
  }

  /** The computer has it, and says how far it is. */
  report(start: Start<Draft>, progress: StartProgress, got = performance.now()) {
    if (!this.has(start) || start.problem !== undefined) return false;
    const before = start.report?.stages, stages = newerThreadStartupStages(before, progress.stages);
    const first = start.waiting || !start.report;
    start.waiting = undefined;
    start.report = { now: progress.now, got, ...((stages ?? progress.stages) && { stages: stages ?? progress.stages }) };
    return first || stages !== before;
  }

  /**
   * The computer answered. Without a problem the start is over, and its message
   * can go. Undefined when it was settled or forgotten before.
   */
  finish(start: Start<Draft>, { thread, problem }: { thread?: Thread; problem?: string }): Next | undefined {
    if (!this.has(start) || start.problem !== undefined) return;
    const open = this.shown === start;
    // An open page has nothing more to say about a thread that is there.
    if (thread && (problem === undefined || open)) this.items.splice(this.items.indexOf(start), 1);
    if (problem !== undefined) Object.assign(start, { problem, thread, waiting: undefined });
    this.changed(start.host);
    return open ? "open" : "tell";
  }

  /** The person took it from here. */
  drop(start: Start<Draft>) {
    if (!this.has(start)) return false;
    this.items.splice(this.items.indexOf(start), 1);
    this.changed(start.host);
    return true;
  }

  /** Nothing of a computer that is no longer paired stays. */
  forget(host: Computer) {
    for (const start of this.items.filter(item => item.host === host)) this.items.splice(this.items.indexOf(start), 1);
  }
}

/**
 * The steps to show, by the computer's own clock. A step it never began, while
 * a later one runs, was not needed. Nothing at all from a computer that does
 * not report them.
 */
export function startSteps({ names, report, problem }: Pick<Start, "names" | "report" | "problem">, now = performance.now()): Step[] {
  if (!report?.stages) return [];
  const { stages } = report, owner = report.now + Math.max(0, now - report.got);
  const begun = stages.filter(({ outcome }) => outcome !== "skipped");
  const label = (id: ThreadStartupStageId) => names.find(name => name.id === id)?.label ?? plain[id];
  const steps: Step[] = begun.map(({ id, startedAt, endedAt, outcome }) => ({
    id, label: label(id), ms: Math.max(0, (endedAt ?? owner) - startedAt),
    state: outcome || endedAt === undefined && problem !== undefined ? "failed" : endedAt === undefined ? "now" : "done",
  }));
  const reached = Math.max(-1, ...stages.map(({ id }) => order.indexOf(id)));
  for (const { id, label } of names) if (order.indexOf(id) > reached) steps.push({ id, label, state: "later" });
  return steps;
}
const order: ThreadStartupStageId[] = ["worktree", "setup", "provider"];
const plain: Record<ThreadStartupStageId, string> = { worktree: "Create worktree", setup: "Run setup", provider: "Start agent" };

/** What a start is asked to do, before its computer says. */
export function plannedSteps(workspace: string | undefined, setup: string | undefined, model: string): StepName[] {
  return [
    ...(workspace === "worktree" ? [{ id: "worktree" as const, label: plain.worktree }] : []),
    ...(setup ? [{ id: "setup" as const, label: "Run " + setup + " setup" }] : []),
    { id: "provider", label: "Start " + model },
  ];
}

/** A running time that keeps its width while it counts. */
export function clock(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000)), minutes = Math.floor(seconds / 60), two = (n: number) => String(n).padStart(2, "0");
  return minutes < 60 ? minutes + ":" + two(seconds % 60) : Math.floor(minutes / 60) + ":" + two(minutes % 60) + ":" + two(seconds % 60);
}

/** One message, and what was written after it. */
export const joined = (...texts: string[]) => texts.filter(text => text.trim()).join("\n\n");
