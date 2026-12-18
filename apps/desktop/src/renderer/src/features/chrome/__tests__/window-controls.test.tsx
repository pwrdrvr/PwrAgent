import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WindowControls } from "../WindowControls";
import {
  __resetWindowFrameForTests,
  startWindowFrameSync,
} from "../../../lib/window-frame";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const featuresDir = path.resolve(testDir, "../..");

type Listener = (maximized: boolean) => void;

function stubBridge(platform: string): {
  runWindowControl: ReturnType<typeof vi.fn>;
  emit: (maximized: boolean) => void;
} {
  let emit: Listener = () => {};
  const runWindowControl = vi.fn(() => Promise.resolve());
  Object.defineProperty(window, "pwragent", {
    configurable: true,
    value: {
      platform,
      runWindowControl,
      onWindowFrameState: (callback: Listener) => {
        emit = callback;
        return () => {};
      },
    },
  });
  return {
    runWindowControl,
    emit: (maximized: boolean) => act(() => emit(maximized)),
  };
}

afterEach(() => {
  cleanup();
  __resetWindowFrameForTests();
  Object.defineProperty(window, "pwragent", {
    configurable: true,
    value: undefined,
  });
});

describe("Linux caption buttons", () => {
  it("sends each action to main", () => {
    const bridge = stubBridge("linux");
    render(<WindowControls />);

    for (const [name, action] of [
      ["Minimize", "minimize"],
      ["Maximize", "toggle-maximize"],
      ["Close", "close"],
    ] as const) {
      screen.getByRole("button", { name }).click();
      expect(bridge.runWindowControl).toHaveBeenCalledWith(action);
    }
    expect(bridge.runWindowControl).toHaveBeenCalledTimes(3);
  });

  it("follows the window rather than its own click", () => {
    // The bug this prevents: a button that flips its own glyph reads
    // "Restore" after a `maximize()` the window manager declined, and stays
    // on "Maximize" after Super+Up. Clicking here changes nothing until main
    // reports back.
    const bridge = stubBridge("linux");
    startWindowFrameSync("linux");
    render(<WindowControls />);

    const button = () =>
      screen.getByRole("button", { name: /^(Maximize|Restore)$/ });

    expect(button()).toHaveAccessibleName("Maximize");

    act(() => button().click());
    expect(button()).toHaveAccessibleName("Maximize");

    // A maximize from anywhere — our button, a double-click on the drag
    // strip, Super+Up, a tiling keybind — arrives the same way.
    bridge.emit(true);
    expect(button()).toHaveAccessibleName("Restore");

    bridge.emit(false);
    expect(button()).toHaveAccessibleName("Maximize");
  });

  it("renders nothing where the OS draws the buttons", () => {
    for (const platform of ["darwin", "win32"]) {
      stubBridge(platform);
      const { container } = render(<WindowControls />);

      expect(container).toBeEmptyDOMElement();
      cleanup();
    }
  });

  it("survives a bridge with no control channel", () => {
    // The fatal app state and a preload that failed to expose the API both
    // reach here. A throwing click handler in the title strip would take the
    // window's only close button down with it.
    Object.defineProperty(window, "pwragent", {
      configurable: true,
      value: { platform: "linux" },
    });
    render(<WindowControls />);

    expect(() => screen.getByRole("button", { name: "Close" }).click()).not.toThrow();
  });

  it("omits Maximize when maximizable is false and routes through custom platform/onControl", () => {
    const onControl = vi.fn(() => Promise.resolve());
    render(
      <WindowControls
        maximizable={false}
        platform="linux"
        onControl={onControl}
      />,
    );

    expect(screen.queryByRole("button", { name: /^(Maximize|Restore)$/ })).toBeNull();
    screen.getByRole("button", { name: "Minimize" }).click();
    screen.getByRole("button", { name: "Close" }).click();
    expect(onControl).toHaveBeenNthCalledWith(1, "minimize");
    expect(onControl).toHaveBeenNthCalledWith(2, "close");
  });

  it("is mounted inside every auxiliary window activity-titlebar", () => {
    // Structural contract: Linux auxiliary windows are frameless, so any
    // `.activity-titlebar` needs WindowControls and a layout that keeps them
    // at the right edge. Factory uses its own grid and auto margin.
    const missingControls: string[] = [];
    const missingAlignment: string[] = [];
    const titlebars: string[] = [];

    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        const full = path.join(dir, entry);
        if (statSync(full).isDirectory()) {
          if (entry !== "__tests__") walk(full);
          continue;
        }
        if (!full.endsWith(".tsx") || full.endsWith(".test.tsx")) continue;
        const source = readFileSync(full, "utf8");
        const relative = path.relative(featuresDir, full);
        for (const [, className, contents] of source.matchAll(/<header\s+className="([^"]+)"[^>]*>([\s\S]*?)<\/header>/g)) {
          const classes = className!.split(/\s+/);
          if (!classes.includes("activity-titlebar")) continue;
          titlebars.push(relative);
          if (!contents!.includes("<WindowControls")) missingControls.push(relative);
          const alignment = classes.includes("factory-titlebar")
            ? "factory-titlebar-actions"
            : "activity-titlebar__spacer";
          if (!contents!.includes(alignment)) missingAlignment.push(relative);
        }
      }
    };

    walk(featuresDir);
    expect(titlebars.length).toBeGreaterThanOrEqual(15);
    expect(titlebars).toContain(path.join("factory", "FactoryWindow.tsx"));
    expect(missingControls).toEqual([]);
    expect(missingAlignment).toEqual([]);

    // StarMapWindow gates its `.activity-titlebar` on platform; it must paint
    // the strip on both strip platforms (`paintsAppTitleBar`), not win32-only.
    const starMapSource = readFileSync(
      path.join(featuresDir, "star-map/StarMapWindow.tsx"),
      "utf8",
    );
    expect(starMapSource).toContain("paintsAppTitleBar(");
  });
});
