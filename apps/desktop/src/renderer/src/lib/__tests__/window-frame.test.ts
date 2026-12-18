import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  __resetWindowFrameForTests,
  isWindowMaximized,
  macosWindowCorner,
  startWindowFrameSync,
  subscribeWindowFrame,
} from "../window-frame";

type Listener = (maximized: boolean) => void;

function stubDesktopApi(systemVersion?: string): {
  emit: Listener;
  subscribe: ReturnType<typeof vi.fn>;
  unsubscribe: ReturnType<typeof vi.fn>;
} {
  let emit: Listener = () => {};
  const unsubscribe = vi.fn();
  // A spy, not just a capture: a second subscription would register the same
  // module-level `apply`, so nothing downstream of `emit` can tell one
  // subscription from two. Only the call count can.
  const subscribe = vi.fn((callback: Listener) => {
    emit = callback;
    return unsubscribe;
  });
  Object.defineProperty(window, "pwragent", {
    configurable: true,
    value: {
      platform: "linux",
      systemVersion,
      onWindowFrameState: subscribe,
    },
  });
  return {
    emit: (maximized: boolean) => emit(maximized),
    subscribe,
    unsubscribe,
  };
}

afterEach(() => {
  __resetWindowFrameForTests();
  Object.defineProperty(window, "pwragent", {
    configurable: true,
    value: undefined,
  });
});

function replayFramePushes(pushes: readonly boolean[]): void {
  const api = stubDesktopApi();
  startWindowFrameSync("linux");
  const listener = vi.fn();
  const unsubscribe = subscribeWindowFrame(listener);
  const root = document.documentElement;
  const observer = new MutationObserver(() => {});
  observer.observe(root, { attributes: true, attributeFilter: ["data-window-frame"] });
  let previous = false;
  let transitions = 0;
  let writes = 0;
  try {
    for (const next of pushes) {
      api.emit(next);
      if (next !== previous) transitions += 1;
      previous = next;
      writes += observer.takeRecords().length;
      expect(isWindowMaximized()).toBe(next);
      expect(root.dataset.windowFrame).toBe(next ? "maximized" : "restored");
    }
    expect({ writes, notifications: listener.mock.calls.length })
      .toEqual({ writes: transitions, notifications: transitions });
  } finally {
    observer.disconnect();
    unsubscribe();
    __resetWindowFrameForTests();
  }
}

describe("window frame state", () => {
  it.each([
    { state: "restored", pushes: [false] },
    { state: "maximized", pushes: [true, true] },
  ])("leaves the frame attribute untouched when a load repeats the $state state", ({ pushes }) => {
    replayFramePushes(pushes);
  });

  it("writes the frame attribute once per transition for arbitrary report sequences", () => {
    fc.assert(fc.property(fc.array(fc.boolean(), { minLength: 1, maxLength: 24, size: "max" }), replayFramePushes), {
      numRuns: Number(process.env.MBT_RUNS ?? 5),
    });
  });

  it("stamps the restored default before anything arrives", () => {
    // The hairline paints on the first frame, so the attribute cannot wait
    // for an IPC round trip.
    stubDesktopApi();
    startWindowFrameSync("linux");

    expect(document.documentElement.dataset.windowFrame).toBe("restored");
    expect(isWindowMaximized()).toBe(false);
  });

  it("follows main's pushes in both directions", () => {
    const api = stubDesktopApi();
    startWindowFrameSync("linux");

    api.emit(true);
    expect(document.documentElement.dataset.windowFrame).toBe("maximized");
    expect(isWindowMaximized()).toBe(true);

    api.emit(false);
    expect(document.documentElement.dataset.windowFrame).toBe("restored");
    expect(isWindowMaximized()).toBe(false);
  });

  it("notifies subscribers only when the state actually changes", () => {
    // `did-finish-load` re-sends the state on every load and the window
    // manager can fire a redundant event, so a store that woke React on every
    // push would re-render the strip for nothing.
    const api = stubDesktopApi();
    startWindowFrameSync("linux");
    const listener = vi.fn();
    const unsubscribe = subscribeWindowFrame(listener);

    api.emit(false);
    expect(listener).not.toHaveBeenCalled();

    api.emit(true);
    expect(listener).toHaveBeenCalledTimes(1);

    api.emit(true);
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
    api.emit(false);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("subscribes once per window however often it is started", () => {
    const api = stubDesktopApi();
    startWindowFrameSync("linux");
    startWindowFrameSync("linux");

    // The call count is the assertion. Emitting and reading the store passes
    // with the `started` guard deleted, because the second subscription hands
    // the bridge the same `apply` the first one did.
    expect(api.subscribe).toHaveBeenCalledTimes(1);
    api.emit(true);
    expect(isWindowMaximized()).toBe(true);
  });

  it("releases the bridge subscription when it is reset", () => {
    // `__resetWindowFrameForTests` promises each test starts from zero, and a
    // subscription the module can no longer reach is not zero.
    const api = stubDesktopApi();
    startWindowFrameSync("linux");

    __resetWindowFrameForTests();

    expect(api.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("follows the window on Windows, which paints the hairline too", () => {
    const api = stubDesktopApi();
    startWindowFrameSync("win32");

    expect(api.subscribe).toHaveBeenCalledTimes(1);
    expect(document.documentElement.dataset.windowFrame).toBe("restored");
    api.emit(true);
    expect(document.documentElement.dataset.windowFrame).toBe("maximized");
  });

  it("follows the window on macOS and stamps its corner size", () => {
    // Zoom on an auxiliary window fills the screen, so the edge has to drop
    // there as it does for a maximize.
    const api = stubDesktopApi("27.2.1");
    startWindowFrameSync("darwin");

    expect(api.subscribe).toHaveBeenCalledTimes(1);
    expect(document.documentElement.dataset.windowFrame).toBe("restored");
    expect(document.documentElement.dataset.macosCorner).toBe("large");
  });

  it("stamps the small corner before macOS 26", () => {
    stubDesktopApi("15.6");
    startWindowFrameSync("darwin");

    expect(document.documentElement.dataset.macosCorner).toBe("small");
  });

  it("stamps no corner size off macOS", () => {
    stubDesktopApi("10.0.26100");
    startWindowFrameSync("win32");

    expect(document.documentElement.dataset.macosCorner).toBeUndefined();
  });

  it("does nothing on a platform that paints no edge", () => {
    // The attribute must stay absent, because the hairline selector is
    // `:not([data-window-frame="maximized"])` — a stray "restored" stamp is a
    // match waiting for a platform typo.
    const api = stubDesktopApi();
    startWindowFrameSync("freebsd");

    expect(api.subscribe).not.toHaveBeenCalled();
    expect(document.documentElement.dataset.windowFrame).toBeUndefined();
  });

  it("does nothing with no bridge at all", () => {
    // `main.tsx` passes the platform it read from the bridge, so an absent
    // bridge arrives here as `undefined` — which takes the default parameter,
    // NOT the linux branch. Worth its own case: the default reads the live
    // bridge, so passing `undefined` while one is present is genuinely not
    // the same as passing nothing.
    expect(() => startWindowFrameSync(undefined)).not.toThrow();

    expect(document.documentElement.dataset.windowFrame).toBeUndefined();
  });
});

describe("macOS window corner", () => {
  it("is large from macOS 26 on and small before it", () => {
    expect(macosWindowCorner("26.0")).toBe("large");
    expect(macosWindowCorner("27.2.1")).toBe("large");
    expect(macosWindowCorner("25.9")).toBe("small");
    expect(macosWindowCorner("15.6.1")).toBe("small");
    expect(macosWindowCorner("12.0")).toBe("small");
  });

  it("assumes the current release when the version is unreadable", () => {
    expect(macosWindowCorner(undefined)).toBe("large");
    expect(macosWindowCorner("")).toBe("large");
    expect(macosWindowCorner("unknown")).toBe("large");
  });
});
