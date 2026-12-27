import { createHash } from "node:crypto";
import fc from "fast-check";
import { JSDOM } from "jsdom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ReadError, todoRevision, tuple } from "../packages/federation/relay/viewer";
import { WireErrorCode } from "../packages/shared/src/contracts/pwf3";
import { renderTodoCard } from "../apps/ios/todo-card";

// A to-do card is drawn again whenever any card or thread changes, on more than
// one screen, while its command and the computer's own changes are on the way.
// The model is the computer: it runs a request ID once, and only on the version
// of the card that the request names. Whatever the order of taps, redraws, lost
// answers and changes:
//   - nothing runs that was not confirmed on the version that ran,
//   - one confirmation runs at most once,
//   - a retry of an unanswered request carries the same ID, and
//   - when nothing is on its way, the card can be used or says that it is done.
let dom;
beforeEach(() => {
  vi.useFakeTimers();
  // A native digest answers on the event loop, after any number of microtasks.
  vi.spyOn(crypto.subtle, "digest").mockImplementation(async (_, bytes) => Uint8Array.from(createHash("sha256").update(bytes).digest()).buffer);
  dom = new JSDOM("<main></main><aside></aside>");
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.window.document);
  vi.stubGlobal("CSS", { escape: value => value });
});
afterEach(() => { dom.window.close(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const settle = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
let cards = 0;

class Screen {
  id = "card-" + ++cards; version = 1; steps = [false]; open = true;
  pending = []; ids = new Set(); runs = []; confirmed = []; unanswered = new Map();
  host = { id: "studio" };
  // What this phone last read. It is not always what the computer has.
  seen = { version: 1, steps: [false], open: true };
  viewer = { scopes: 15, read: (_method, request) => new Promise((resolve, reject) => { this.pending.push({ request, resolve, reject }); }) };

  todo() {
    const { version, steps } = this.seen;
    return { host: this.host, id: this.id, backend: "codex", threadId: "t", title: "Merge", kind: "note", updatedAt: version, running: false,
      action: { type: "merge_pull_request", label: "Merge PR", mergeMethod: "squash", pullRequest: "7" },
      items: steps.map((checked, i) => ({ id: "s" + i, text: "Step " + i, checked, prerequisite: true })) };
  }
  draw() {
    for (const place of document.querySelectorAll("main, aside")) place.replaceChildren(...this.seen.open ? [renderTodoCard(this.todo(), {
      hostLabel: "Studio", viewer: this.viewer, showThreadLink: false, here: () => true, onOpenThread() {}, onRefresh: () => { this.stale = true; },
    })] : []);
  }
  read() { this.seen = { version: this.version, steps: [...this.steps], open: this.open }; this.stale = false; this.draw(); }
  tap(place, part) {
    const node = document.querySelector(`${place} [data-part="${part}"]`);
    if (!node || node.disabled) return false;
    if (part === "primary") this.asked = this.seen.version;
    if (part === "confirm") {
      // The question on screen is about the card on screen.
      expect(this.asked).toBe(this.seen.version);
      this.confirmed.push(this.seen.version);
    }
    node.click();
    return true;
  }
  /** The computer takes the oldest request that is on its way, and its answer comes or is lost. */
  answer(lost) {
    const sent = this.pending.shift();
    if (!sent) return;
    this.stale = false;
    const { request } = sent, id = request.get(3), tag = request.get(1), [item, step] = request.get(7).get(1).split(":");
    const revision = Number(new DataView(request.get(7).get(2).buffer).getBigUint64(0));
    expect(item).toBe(this.id);
    const asks = JSON.stringify([tag, step, tag === "todo.check" && request.get(7).get(3), revision]);
    expect(this.unanswered.get(asks) ?? id).toBe(id);
    if (lost) this.unanswered.set(asks, id);
    else this.unanswered.delete(asks);
    let error;
    if (!this.ids.has(id)) {
      if (!this.open) error = new ReadError(WireErrorCode.ERR_RESOURCE_NOT_FOUND, "Closed", false);
      else if (revision !== this.version) error = new ReadError(WireErrorCode.ERR_CONFLICT, "Changed", false);
      else {
        this.ids.add(id);
        if (tag === "todo.check") { this.steps[Number(step.slice(1))] = request.get(7).get(3); this.version++; }
        else {
          if (tag === "todo.action") this.runs.push({ revision, ready: this.steps.every(Boolean) });
          this.open = false;
        }
      }
    }
    if (lost) sent.reject(new ReadError(WireErrorCode.ERR_PEER_DISCONNECTED, undefined, true));
    else if (error) sent.reject(error);
    else {
      // The answer to a step names the version that the card then stands for.
      if (tag === "todo.check") Object.assign(this.seen, { version: this.version, steps: [...this.steps] });
      sent.resolve(tuple(id).set(9, tuple(todoRevision(this.version))));
    }
  }
  check() {
    expect(this.runs.length).toBeLessThanOrEqual(1);
    for (const { revision, ready } of this.runs) {
      expect(ready).toBe(true);
      expect(this.confirmed).toContain(revision);
    }
    // One command at a time, whichever screen it was tapped on.
    expect(this.pending.length).toBeLessThanOrEqual(1);
    if (this.pending.length || !this.seen.open) return;
    for (const card of document.querySelectorAll(".todo-card")) {
      expect(card.getAttribute("aria-busy")).toBe("false");
      expect(!!card.querySelector("button:not(:disabled)") || /Dismissed|Merge PR · Done/.test(card.textContent)).toBe(true);
    }
  }
}

const place = fc.constantFrom("main", "aside");
const op = fc.oneof(
  { weight: 6, arbitrary: fc.record({ tap: fc.constantFrom("primary", "confirm", "confirm", "cancel", "step:s0", "step:s0", "dismiss"), place }) },
  { weight: 4, arbitrary: fc.record({ answer: fc.constantFrom("heard", "heard", "lost") }) },
  { weight: 2, arbitrary: fc.constant({ redraw: true }) },
  { weight: 2, arbitrary: fc.constant({ read: true }) },
  { weight: 1, arbitrary: fc.constant({ edit: true }) },
);

async function play(ops) {
  const screen = new Screen();
  screen.draw();
  for (const step of ops) {
    if (step.tap) screen.tap(step.place, step.tap);
    else if (step.answer) {
      const waited = screen.pending.length;
      screen.answer(step.answer === "lost");
      await settle();
      // Whatever came back, the card on screen can be out of date by now.
      if (waited) expect(screen.stale).toBe(true);
    } else if (step.redraw) screen.draw();
    else if (step.read) screen.read();
    else if (screen.open) screen.version++;
    await settle();
    screen.check();
  }
  // With a working link and a list that is read again, nothing stays unfinished.
  while (screen.pending.length) { screen.answer(false); await settle(); }
  screen.read();
  await settle();
  screen.check();
  if (!screen.open) {
    expect(document.querySelector(".todo-card")).toBeNull();
    return;
  }
  if (!screen.steps[0]) { screen.tap("main", "step:s0"); await settle(); screen.answer(false); await settle(); screen.read(); }
  if (!document.querySelector("main [data-part=confirm]")) expect(screen.tap("main", "primary")).toBe(true);
  expect(screen.tap("main", "confirm")).toBe(true);
  await settle();
  screen.answer(false);
  await settle();
  expect(screen.runs).toHaveLength(1);
}

it.each([
  // The answer to a merge is lost, and the list redraws before the retry.
  ["a lost merge", [{ tap: "step:s0", place: "main" }, { answer: "heard" }, { read: true }, { tap: "primary", place: "main" }, { tap: "confirm", place: "main" },
    { redraw: true }, { answer: "lost" }, { redraw: true }, { tap: "primary", place: "main" }, { tap: "confirm", place: "main" }, { answer: "heard" }]],
  // The other screen shows the same card while a command is on its way.
  ["two screens", [{ tap: "dismiss", place: "main" }, { redraw: true }, { tap: "dismiss", place: "aside" }, { answer: "lost" }]],
  // The computer changes the card under an open question.
  ["a changed question", [{ tap: "step:s0", place: "main" }, { answer: "heard" }, { tap: "primary", place: "main" }, { edit: true }, { tap: "confirm", place: "main" }, { answer: "heard" }]],
])("keeps one state for a card: %s", (_name, ops) => play(ops));

it("runs what was confirmed, once, in any order of taps, redraws, lost answers and changes", () =>
  fc.assert(fc.asyncProperty(fc.array(op, { maxLength: 24, size: "max" }), play), { numRuns: Number(process.env.MBT_RUNS) || 60 }));
