import fc from "fast-check";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { PersonaTaskSummary } from "@pwragent/shared/persona-directory";
import type { SetupProposal } from "@pwragent/shared/setup-proposal";
import { notifyDelegationsFocus, ThreadDelegations } from "../ThreadDelegations";
import { ThreadReceiptHistory } from "../ThreadReceiptHistory";
import { usePersonaDirectory } from "../usePersonaDirectory";

const threads = ["a", "b"] as const;
type Thread = typeof threads[number];
type Delivery = "pending" | "delivered" | "failed" | "uncertain";
/** What the owner knows of one delegation. An aged one is listed by the record of its turn alone. */
type Work = { id: string; thread: Thread; status: "running" | "completed" | "failed"; delivery?: Delivery; aged?: boolean };
type Command =
  | { kind: "start"; thread: Thread }
  | { kind: "done"; thread: Thread; delivery: Delivery }
  | { kind: "finish"; pick: number; status: "completed" | "failed"; delivery: Delivery }
  | { kind: "deliver"; pick: number; delivery: "delivered" | "failed" }
  | { kind: "age"; pick: number }
  | { kind: "setup"; thread: Thread }
  | { kind: "dismiss" | "restore"; pick: number }
  | { kind: "sweep" | "reload" | "type" | "otherWindow" }
  | { kind: "open" | "focus"; thread: Thread }
  | { kind: "read"; count: number }
  | { kind: "settle" };

const pick = fc.nat(20);
// Mostly one thread, or its receipts never add up to anything.
const thread = fc.constantFrom<Thread>("a", "a", "a", "b");
const delivery = fc.constantFrom<Delivery>("pending", "delivered", "delivered", "delivered", "failed", "uncertain");
const command: fc.Arbitrary<Command> = fc.oneof(
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("start" as const), thread }) },
  { weight: 5, arbitrary: fc.record({ kind: fc.constant("done" as const), thread, delivery }) },
  { weight: 2, arbitrary: fc.record({
    kind: fc.constant("finish" as const), pick, status: fc.constantFrom("completed" as const, "failed" as const), delivery,
  }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("deliver" as const), pick, delivery: fc.constantFrom("delivered" as const, "failed" as const) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("age" as const), pick }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("setup" as const), thread }) },
  { weight: 7, arbitrary: fc.record({ kind: fc.constantFrom("dismiss" as const, "dismiss" as const, "restore" as const), pick }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constantFrom("sweep" as const, "sweep" as const, "reload" as const, "type" as const, "otherWindow" as const) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constantFrom("open" as const, "focus" as const), thread }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("read" as const), count: fc.integer({ min: 1, max: 3 }) }) },
  { weight: 5, arbitrary: fc.record({ kind: fc.constant("settle" as const) }) },
);

const trouble = (delivery?: string) => delivery === "failed" || delivery === "uncertain" ? delivery : "";
const settled = (work: Work) => work.status !== "running" && (work.aged || work.delivery !== "pending");

function Rail({ origin }: { origin: { backend: "codex"; threadId: string } }) {
  const { directory } = usePersonaDirectory();
  return <ThreadReceiptHistory origin={origin} tasks={directory?.tasks} />;
}

async function replay(scheduler: fc.Scheduler, commands: Command[]) {
  window.localStorage.clear();
  const work: Work[] = [];
  const setups = new Set<Thread>();
  // The oracle. What the operator let go of, by turn, as it read at that moment.
  const gone = new Map<string, { completed: boolean; trouble: string }>();
  const listeners = new Set<() => void>();
  const setupListeners = new Set<() => void>();
  let current: Thread = "a";

  // The title carries what was displayed, so a click on a stale row is judged by what it showed.
  const describe = ({ id, thread, status, delivery, aged }: Work): PersonaTaskSummary => ({
    id: aged ? "edge:" + id : "dispatch:" + id, roleSlug: "reviewer", startedAt: Number(id.slice(1)),
    title: [id, status, aged ? "" : delivery ?? ""].join("|"), status: aged && status === "failed" ? "timeout" : status,
    parent: { backend: "codex", threadId: thread }, child: { backend: "codex", threadId: "worker", turnId: id },
    ...(aged || !delivery ? {} : { deliveryState: delivery }),
  });
  const agents = () => [...setups].map((thread): PersonaTaskSummary => ({
    id: "agent:" + thread, roleSlug: "setup-agent", title: "Setup Agent", status: "completed", startedAt: 0, finishedAt: 0,
    parent: { backend: "codex", threadId: thread }, child: { backend: "codex", threadId: "agent" },
  }));
  const proposals = () => [...setups].map((thread) => ({
    id: "setup-" + thread, version: 1, status: "denied", createdAt: 1, expiresAt: 2, approvedGrants: [], agent: null,
    origin: { backend: "codex", threadId: thread }, plan: { projectKey: "directory:/p", requiredGrants: [], changes: [], prerequisites: [] },
  }) as unknown as SetupProposal);
  vi.stubGlobal("pwragent", {
    readPersonaDirectory: () => scheduler.schedule(
      Promise.resolve({ tasks: [...work.map(describe), ...agents()], roles: [], projects: [], workers: [] }), "directory"),
    onPersonaDirectoryChanged: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    listSetupProposals: () => scheduler.schedule(Promise.resolve(proposals()), "setup"),
    onSetupProposalsChanged: (listener: () => void) => { setupListeners.add(listener); return () => setupListeners.delete(listener); },
  });

  const reply = () => view.container.querySelector("textarea")!;
  const page = () => {
    const origin = { backend: "codex", threadId: current } as const;
    return <>
      <textarea aria-label="Reply" />
      <ThreadDelegations origin={origin} onFocusComposer={() => reply().focus()} />
      <Rail origin={origin} />
    </>;
  };
  let view = render(page());
  const list = () => view.container.querySelector(".persona-delegations");
  const history = () => view.container.querySelector(".persona-history");
  const changed = () => act(async () => { listeners.forEach((listener) => listener()); setupListeners.forEach((listener) => listener()); });
  const step = () => act(async () => { if (scheduler.count()) await scheduler.waitOne(); });
  const shown = (title: string) => {
    const [id, status, delivery] = title.split("|");
    gone.set(id, { completed: status === "completed", trouble: trouble(delivery) });
  };
  /** Threads whose delegations were asked for and not yet shown. */
  const asked = new Set<Thread>();
  let wasOnHeading = false;
  function checkFocus(at: string) {
    const onHeading = document.activeElement?.tagName === "H3";
    if (onHeading && !wasOnHeading) {
      expect(asked.has(current), `${at}: focus moved to the delegations of ${current}, which nobody asked for`).toBe(true);
      asked.delete(current);
    }
    wasOnHeading = onHeading;
  }

  try {
    for (const [index, entry] of commands.entries()) {
      const at = `${index}: ${JSON.stringify(entry)}`;
      if (entry.kind === "start") {
        work.push({ id: "t" + (work.length + 1), thread: entry.thread, status: "running" });
        await changed();
      } else if (entry.kind === "done") {
        work.push({ id: "t" + (work.length + 1), thread: entry.thread, status: "completed", delivery: entry.delivery });
        await changed();
      } else if (entry.kind === "finish") {
        const running = work.filter((item) => item.status === "running");
        if (!running.length) continue;
        Object.assign(running[entry.pick % running.length], { status: entry.status, delivery: entry.delivery });
        await changed();
      } else if (entry.kind === "deliver") {
        const waiting = work.filter((item) => !item.aged && (item.delivery === "pending" || item.delivery === "uncertain"));
        if (!waiting.length) continue;
        waiting[entry.pick % waiting.length].delivery = entry.delivery;
        await changed();
      } else if (entry.kind === "age") {
        const old = work.filter((item) => !item.aged && settled(item));
        if (!old.length) continue;
        old[entry.pick % old.length].aged = true;
        await changed();
      } else if (entry.kind === "setup") {
        setups.add(entry.thread);
        await changed();
      } else if (entry.kind === "dismiss") {
        const buttons = [...list()?.querySelectorAll<HTMLElement>("[data-delegation-dismiss]") ?? []];
        const button = buttons[entry.pick % (buttons.length || 1)];
        const title = button?.getAttribute("aria-label")?.replace("Dismiss ", "");
        if (!title || title === "Setup Agent") continue;
        expect(title.includes("|running"), `${at}: ${title} offered a dismissal`).toBe(false);
        fireEvent.click(button);
        shown(title);
        // The keyboard stays with the list, or goes to the reply box when nothing is left.
        const rows = list()?.querySelectorAll("[data-delegation-row]").length ?? 0;
        if (rows) expect(list()!.contains(document.activeElement) && document.activeElement?.tagName === "BUTTON", at).toBe(true);
        else expect(document.activeElement, at).toBe(reply());
      } else if (entry.kind === "sweep") {
        const button = [...list()?.querySelectorAll("button") ?? []].find((item) => item.textContent === "Dismiss finished");
        if (!button) continue;
        const before = [...list()!.querySelectorAll(".persona-task-title")].map((item) => item.textContent!);
        fireEvent.click(button);
        for (const title of before) if (/\|completed\|(delivered)?$/.test(title)) shown(title);
      } else if (entry.kind === "restore") {
        const toggle = history()?.querySelector<HTMLElement>("button[aria-expanded='false']");
        if (toggle) fireEvent.click(toggle);
        const buttons = [...history()?.querySelectorAll<HTMLElement>("button[aria-label^='Show in thread: t']") ?? []];
        const button = buttons[entry.pick % (buttons.length || 1)];
        if (!button) continue;
        const id = button.getAttribute("aria-label")!.replace("Show in thread: ", "").split("|")[0];
        fireEvent.click(button);
        gone.delete(id);
      } else if (entry.kind === "otherWindow") {
        act(() => { window.dispatchEvent(new StorageEvent("storage", { key: "unrelated", newValue: "1" })); });
      } else if (entry.kind === "type") {
        reply().focus();
      } else if (entry.kind === "open") {
        if (entry.thread === current) continue;
        // A request goes with opening its thread. Leaving that thread ends it.
        asked.delete(current);
        current = entry.thread;
        act(() => view.rerender(page()));
      } else if (entry.kind === "focus") {
        if (entry.thread !== current) {
          asked.delete(current);
          current = entry.thread;
          act(() => view.rerender(page()));
        }
        asked.add(entry.thread);
        // Focus already there shows nothing new to the check below.
        wasOnHeading = false;
        act(() => notifyDelegationsFocus("codex:" + entry.thread));
      } else if (entry.kind === "reload") {
        view.unmount();
        wasOnHeading = false;
        view = render(page());
      } else {
        const count = entry.kind === "read" ? entry.count : 100;
        for (let read = 0; read < count && scheduler.count(); read++) await step();
      }
      checkFocus(at);
    }
    for (let read = 0; scheduler.count() && read < 400; read++) await step();
    checkFocus("drained");
    expect(scheduler.count()).toBe(0);

    for (const thread of threads) {
      if (thread !== current) {
        asked.delete(current);
        current = thread;
        act(() => view.rerender(page()));
        checkFocus(`opening ${thread}`);
      }
      const expected = work.filter((item) => item.thread === thread && !(settled(item) && gone.has(item.id)
        && gone.get(item.id)!.completed === (item.status === "completed")
        && [gone.get(item.id)!.trouble, ""].includes(item.aged ? "" : trouble(item.delivery)))).map((item) => item.id).sort();
      const visible = [...list()?.querySelectorAll(".persona-task-title") ?? []].map((item) => item.textContent!.split("|")[0]).sort();
      expect(visible, `rows of ${thread}`).toEqual(expected);
      const toggle = history()?.querySelector<HTMLElement>("button[aria-expanded='false']");
      if (toggle) fireEvent.click(toggle);
      const listed = [...history()?.querySelectorAll(".persona-history__title") ?? []].map((item) => item.textContent!.split("|")[0]).sort();
      expect(listed, `history of ${thread}`).toEqual([
        ...work.filter((item) => item.thread === thread && settled(item)).map((item) => item.id),
        ...(setups.has(thread) ? ["Setup Agent", "Setup · p"] : []),
      ].sort());
    }
  } finally {
    view.unmount();
    cleanup();
    vi.unstubAllGlobals();
  }
}

afterEach(() => window.localStorage.clear());

it("shows what is not dismissed, lists what is, and moves focus only when asked", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(command, { minLength: 12, maxLength: 36, size: "max" }), replay), { numRuns: 5 });
});
