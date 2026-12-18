import { EventEmitter } from "node:events";
import type { WebContents } from "electron";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OperatorFocusSnapshot } from "@pwragent/shared/contracts/star-map-tools";
import {
  currentLocalMainOperatorFocusWebContents,
  publishOperatorFocus,
  readOperatorFocus,
  recordOperatorWindowFocus,
  resetOperatorFocusRegistry,
} from "../shell/native-voice/operator-focus-registry";
import * as focusRegistry from "../shell/native-voice/operator-focus-registry";
import {
  _resetWindowChannelsForTests,
  registerWindowChannels,
  WINDOW_KIND_FACTORY,
  WINDOW_KIND_MAIN,
} from "../shell/window-channels";

type MockWindow = EventEmitter & {
  id: number;
  webContents: EventEmitter & { id: number; isDestroyed: () => boolean };
  isDestroyed: () => boolean;
  isFocused: () => boolean;
  _focused: boolean;
  _destroyed: boolean;
};

function makeWindow(id: number, focused = false): MockWindow {
  const wc = Object.assign(new EventEmitter(), {
    id,
    isDestroyed: () => win._destroyed,
  });
  const win = Object.assign(new EventEmitter(), {
    id,
    webContents: wc,
    _focused: focused,
    _destroyed: false,
    isDestroyed: () => win._destroyed,
    isFocused: () => !win._destroyed && win._focused,
  });
  return win;
}

const mainFocus: OperatorFocusSnapshot = {
  view: "thread",
  lens: "inbox",
  thread: { backend: "codex", threadId: "t-circuit", title: "Startup Git circuit-breaker reproduction" },
};

const factoryFocus: OperatorFocusSnapshot = {
  view: "factory",
  factory: {
    projectKey: "directory:/example/pwragent",
    repository: "pwrdrvr/PwrAgent",
    mode: "queue",
    focusedPr: { number: 4371, title: "feat(agent-core): relay Codex agent tools over private IPC" },
  },
};

describe("Operator focus resolution between main and Factory windows (repro + MBT)", () => {
  beforeEach(() => {
    resetOperatorFocusRegistry();
    _resetWindowChannelsForTests();
  });

  afterEach(() => {
    resetOperatorFocusRegistry();
    _resetWindowChannelsForTests();
    vi.restoreAllMocks();
  });

  // Pinned counterexample from live repro:
  // Main window was focused earlier; Factory window is already focused or receives webContents focus / publishes while focused,
  // without a native BrowserWindow `focus` event having fired after registration.
  it("reports Factory focus when Factory is already focused on registration or receives webContents focus", () => {
    const main = makeWindow(1, false);
    const factory = makeWindow(2, true);

    registerWindowChannels(main as never, WINDOW_KIND_MAIN, []);
    main.emit("focus");
    publishOperatorFocus({ webContents: main.webContents as unknown as WebContents, focus: mainFocus, now: 100 });

    // Factory window is already focused when registered (e.g. macOS Space / show-before-focus race).
    registerWindowChannels(factory as never, WINDOW_KIND_FACTORY, []);
    publishOperatorFocus({ webContents: factory.webContents as unknown as WebContents, focus: factoryFocus, now: 200 });

    expect(readOperatorFocus()?.focus).toEqual(factoryFocus);
    expect(currentLocalMainOperatorFocusWebContents()?.id).toBe(1);
  });

  // Pinned counterexample: webContents focus inside Factory (e.g. clicking Director Voice inside Factory)
  // promotes Factory over background main window even if BrowserWindow did not re-emit `focus`.
  it("promotes Factory when its webContents receives focus without a BrowserWindow focus event", () => {
    const main = makeWindow(10, true);
    const factory = makeWindow(11, false);

    registerWindowChannels(main as never, WINDOW_KIND_MAIN, []);
    publishOperatorFocus({ webContents: main.webContents as unknown as WebContents, focus: mainFocus, now: 100 });
    registerWindowChannels(factory as never, WINDOW_KIND_FACTORY, []);
    publishOperatorFocus({ webContents: factory.webContents as unknown as WebContents, focus: factoryFocus, now: 150 });

    // User clicks into Factory renderer (webContents focus) while main was previously newest.
    main._focused = false;
    factory._focused = true;
    factory.webContents.emit("focus");

    expect(readOperatorFocus()?.focus).toEqual(factoryFocus);
  });

  // Pinned counterexample: publishing while focused promotes the window; background publish does NOT steal focus.
  it("promotes a focused publisher when native focus was missed, and blocks background publishers from stealing focus", () => {
    const main = makeWindow(20, false);
    const factory = makeWindow(21, false);
    recordOperatorWindowFocus(main.webContents as unknown as WebContents, "main");
    publishOperatorFocus({ webContents: main.webContents as unknown as WebContents, focus: mainFocus, now: 100 });

    // Factory publishes while actually focused (e.g. BrowserWindow.fromWebContents(sender).isFocused() === true).
    publishOperatorFocus({
      webContents: factory.webContents as unknown as WebContents,
      focus: factoryFocus,
      now: 200,
      focused: true,
      kind: "factory",
    } as never);
    expect(readOperatorFocus()?.focus).toEqual(factoryFocus);

    // Background main window updates its focus snapshot while unfocused: MUST NOT steal Factory focus.
    publishOperatorFocus({
      webContents: main.webContents as unknown as WebContents,
      focus: { ...mainFocus, lens: "attention" },
      now: 300,
      focused: false,
      kind: "main",
    } as never);
    expect(readOperatorFocus()?.focus).toEqual(factoryFocus);
  });

  // Pinned counterexample: live OS active-window resolver catches missed Electron focus events on readOperatorFocus.
  it("respects the live OS focused window resolver when readOperatorFocus runs", () => {
    const main = makeWindow(30, false);
    const factory = makeWindow(31, true);
    recordOperatorWindowFocus(main.webContents as unknown as WebContents, "main");
    publishOperatorFocus({ webContents: main.webContents as unknown as WebContents, focus: mainFocus, now: 100 });
    publishOperatorFocus({ webContents: factory.webContents as unknown as WebContents, focus: factoryFocus, now: 150 });

    const setResolver = (focusRegistry as { setActiveOperatorWindowResolver?: (fn: () => { webContents: WebContents; kind: "main" | "factory" } | undefined) => void }).setActiveOperatorWindowResolver;
    expect(typeof setResolver).toBe("function");
    setResolver!(() => ({ webContents: factory.webContents as unknown as WebContents, kind: "factory" }));

    expect(readOperatorFocus()?.focus).toEqual(factoryFocus);
  });

  // MBT: Random sequence of focus transitions, background publishes, webContents focus, OS focus drift, and window closes.
  it("always agrees with the active-window oracle across interleaved main/factory window events", () => {
    type Op =
      | { kind: "browserFocus"; target: number }
      | { kind: "webContentsFocus"; target: number }
      | { kind: "publish"; target: number; rev: number; isFocused: boolean }
      | { kind: "osDrift"; target: number | undefined }
      | { kind: "close"; target: number };

    const opArb: fc.Arbitrary<Op> = fc.oneof(
      fc.record({ kind: fc.constant("browserFocus" as const), target: fc.integer({ min: 0, max: 2 }) }),
      fc.record({ kind: fc.constant("webContentsFocus" as const), target: fc.integer({ min: 0, max: 2 }) }),
      fc.record({
        kind: fc.constant("publish" as const),
        target: fc.integer({ min: 0, max: 2 }),
        rev: fc.integer({ min: 1, max: 50 }),
        isFocused: fc.boolean(),
      }),
      fc.record({ kind: fc.constant("osDrift" as const), target: fc.option(fc.integer({ min: 0, max: 2 }), { nil: undefined }) }),
      fc.record({ kind: fc.constant("close" as const), target: fc.integer({ min: 0, max: 2 }) }),
    );

    fc.assert(
      fc.property(fc.array(opArb, { minLength: 2, maxLength: 30, size: "max" }), (ops) => {
        resetOperatorFocusRegistry();
        _resetWindowChannelsForTests();

        // 0 = main A, 1 = main B, 2 = factory
        const kinds: Array<"main" | "factory"> = ["main", "main", "factory"];
        const wins = [makeWindow(100), makeWindow(101), makeWindow(102)];
        const pubs = new Map<number, OperatorFocusSnapshot>();
        let focusStack: number[] = [];
        let osFocused: number | undefined;

        for (let i = 0; i < wins.length; i++) {
          registerWindowChannels(wins[i] as never, kinds[i] === "factory" ? WINDOW_KIND_FACTORY : WINDOW_KIND_MAIN, []);
        }

        const setResolver = (focusRegistry as { setActiveOperatorWindowResolver?: (fn: () => { webContents: WebContents; kind: "main" | "factory" } | undefined) => void }).setActiveOperatorWindowResolver;
        expect(typeof setResolver).toBe("function");
        setResolver!(() => {
          if (osFocused === undefined || wins[osFocused]!._destroyed) return undefined;
          return { webContents: wins[osFocused]!.webContents as unknown as WebContents, kind: kinds[osFocused]! };
        });

        const promoteModel = (idx: number) => {
          if (wins[idx]!._destroyed) return;
          focusStack = [idx, ...focusStack.filter((x) => x !== idx)];
        };

        for (const op of ops) {
          if (op.kind === "browserFocus") {
            const w = wins[op.target]!;
            if (w._destroyed) continue;
            osFocused = op.target;
            w.emit("focus");
            promoteModel(op.target);
          } else if (op.kind === "webContentsFocus") {
            const w = wins[op.target]!;
            if (w._destroyed) continue;
            osFocused = op.target;
            w.webContents.emit("focus");
            promoteModel(op.target);
          } else if (op.kind === "publish") {
            const w = wins[op.target]!;
            if (w._destroyed) continue;
            const snap: OperatorFocusSnapshot = kinds[op.target] === "factory"
              ? { view: "factory", factory: { mode: "queue", focusedPr: { number: op.rev } } }
              : { view: "thread", lens: `rev-${op.rev}` };
            publishOperatorFocus({
              webContents: w.webContents as unknown as WebContents,
              focus: snap,
              focused: op.isFocused,
              kind: kinds[op.target],
            } as never);
            pubs.set(op.target, snap);
            if (op.isFocused) {
              osFocused = op.target;
              promoteModel(op.target);
            }
          } else if (op.kind === "osDrift") {
            if (op.target !== undefined && wins[op.target]!._destroyed) continue;
            osFocused = op.target;
          } else if (op.kind === "close") {
            const w = wins[op.target]!;
            if (w._destroyed) continue;
            w._destroyed = true;
            w.webContents.emit("destroyed");
            focusStack = focusStack.filter((x) => x !== op.target);
            if (osFocused === op.target) osFocused = undefined;
          }

          // Oracle check:
          if (osFocused !== undefined && !wins[osFocused]!._destroyed) {
            promoteModel(osFocused);
          }
          const expectedTop = focusStack[0];
          const expectedPub = expectedTop !== undefined ? pubs.get(expectedTop) : undefined;
          expect(readOperatorFocus()?.focus).toEqual(expectedPub);

          const expectedMain = focusStack.find((idx) => kinds[idx] === "main" && !wins[idx]!._destroyed);
          expect(currentLocalMainOperatorFocusWebContents()?.id).toBe(
            expectedMain !== undefined ? wins[expectedMain]!.webContents.id : undefined,
          );
        }
      }),
      { numRuns: 40 },
    );
  });
});
