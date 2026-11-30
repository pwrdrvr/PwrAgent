import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { IBufferLine, ILink, Terminal } from "@xterm/xterm";
import type { WebLinksAddon } from "@xterm/addon-web-links";
import {
  createOsc8LinkHandler,
  createWorkspaceFileLinkProvider,
  findWorkspaceFileLinks,
  guardLinkProvider,
  isAllowedTerminalExternalUrl,
  loadGuardedWebLinksAddon,
  parseFileUriTarget,
  resolveTerminalPath,
} from "../terminal-links";

describe("isAllowedTerminalExternalUrl", () => {
  it("allows http and https and rejects unsafe schemes", () => {
    expect(isAllowedTerminalExternalUrl("https://pwragent.ai/docs")).toBe(true);
    expect(isAllowedTerminalExternalUrl("http://localhost:3000/test")).toBe(true);
    expect(isAllowedTerminalExternalUrl("javascript:alert(1)")).toBe(false);
    expect(isAllowedTerminalExternalUrl("file:///etc/passwd")).toBe(false);
    expect(isAllowedTerminalExternalUrl("data:text/html,hi")).toBe(false);
    expect(isAllowedTerminalExternalUrl("not-a-url")).toBe(false);
  });
});

describe("parseFileUriTarget", () => {
  it("parses POSIX and Windows file URIs with optional line/column", () => {
    expect(parseFileUriTarget("file:///Users/dev/app/src/index.ts#L42C7")).toEqual({
      path: "/Users/dev/app/src/index.ts",
      label: "index.ts",
      line: 42,
      column: 7,
    });
    expect(parseFileUriTarget("file:///Users/dev/app/src/index.ts:18:3")).toEqual({
      path: "/Users/dev/app/src/index.ts",
      label: "index.ts",
      line: 18,
      column: 3,
    });
    expect(parseFileUriTarget("file:///C:/repo/src/main.ts#L9")).toEqual({
      path: "C:/repo/src/main.ts",
      label: "main.ts",
      line: 9,
    });
    expect(parseFileUriTarget("file://remote-host/share/secret.txt")).toBeUndefined();
    expect(parseFileUriTarget("https://example.com/file.ts")).toBeUndefined();
    // Unpreviewable files and secrets must be rejected.
    expect(parseFileUriTarget("file:///Users/dev/app/.env#L1")).toBeUndefined();
    expect(parseFileUriTarget("file:///Users/dev/app/private.pem")).toBeUndefined();
    expect(parseFileUriTarget("file:///Users/dev/app/image.png")).toBeUndefined();
    expect(parseFileUriTarget("file:///Users/dev/app/LICENSE")).toBeUndefined();
  });
});

describe("findWorkspaceFileLinks", () => {
  it("detects relative, absolute, multi-dot bare, and parenthesized file:line:col references", () => {
    const matches = findWorkspaceFileLinks(
      "FAIL apps/desktop/src/main/index.ts:42:10 and ./README.md:5 and src/app.tsx(14,3) and index.test.ts:10:5 and vite.config.ts:12 and types.d.ts:4 and Makefile:7",
      "/repo/project",
    );
    expect(matches.map(({ path, line, column, rawText }) => ({ path, line, column, rawText }))).toEqual([
      { path: "/repo/project/apps/desktop/src/main/index.ts", line: 42, column: 10, rawText: "apps/desktop/src/main/index.ts:42:10" },
      { path: "/repo/project/README.md", line: 5, column: undefined, rawText: "./README.md:5" },
      { path: "/repo/project/src/app.tsx", line: 14, column: 3, rawText: "src/app.tsx(14,3)" },
      { path: "/repo/project/index.test.ts", line: 10, column: 5, rawText: "index.test.ts:10:5" },
      { path: "/repo/project/vite.config.ts", line: 12, column: undefined, rawText: "vite.config.ts:12" },
      { path: "/repo/project/types.d.ts", line: 4, column: undefined, rawText: "types.d.ts:4" },
      { path: "/repo/project/Makefile", line: 7, column: undefined, rawText: "Makefile:7" },
    ]);
  });

  it("ignores HTTP(S) URLs, hostnames with ports, secrets, unpreviewable binaries, and numeric versions", () => {
    expect(
      findWorkspaceFileLinks(
        "See https://example.com/src/app.ts:10 or example.com or api.example.com:8080 or .env:1 or certs/server.pem:2 or assets/logo.png or docs/LICENSE or version 1.2.3",
        "/repo/project",
      ),
    ).toEqual([]);
  });

  it("does not expand tilde paths against the local home directory for remote terminals", () => {
    const globalWithWindow = globalThis as unknown as { window?: { __pwragentHomeDir?: string } };
    const previousWindow = globalWithWindow.window;
    globalWithWindow.window = { __pwragentHomeDir: "/Users/local-viewer" };
    try {
      expect(resolveTerminalPath("~/repo/src/app.ts", "/remote/work")).toBe("/Users/local-viewer/repo/src/app.ts");
      expect(resolveTerminalPath("~/repo/src/app.ts", "/remote/work", { isRemote: true })).toBeUndefined();
      expect(findWorkspaceFileLinks("at ~/repo/src/app.ts:10", "/remote/work", { isRemote: true })).toEqual([]);
    } finally {
      if (previousWindow === undefined) {
        delete globalWithWindow.window;
      } else {
        globalWithWindow.window = previousWindow;
      }
    }
  });

  it("resolves absolute paths even without a cwd", () => {
    expect(findWorkspaceFileLinks("at /Users/dev/repo/src/foo.ts:12:4")).toEqual([
      expect.objectContaining({
        path: "/Users/dev/repo/src/foo.ts",
        label: "foo.ts",
        line: 12,
        column: 4,
      }),
    ]);
  });

  it("never produces out-of-bounds spans or overlaps HTTP(S) URLs (property)", () => {
    const lineArb = fc.string({ maxLength: 120 });
    fc.assert(
      fc.property(lineArb, (line) => {
        const matches = findWorkspaceFileLinks(line, "/repo/work");
        for (const match of matches) {
          expect(match.startIndex).toBeGreaterThanOrEqual(0);
          expect(match.endIndex).toBeLessThanOrEqual(line.length);
          expect(match.endIndex).toBeGreaterThan(match.startIndex);
          expect(line.slice(match.startIndex, match.endIndex)).toBe(match.rawText);
        }
      }),
      { numRuns: 100 },
    );
  });
});

describe("guardLinkProvider", () => {
  it("contains synchronous exceptions and invokes callback exactly once", () => {
    const callback = vi.fn();
    const throwingProvider = guardLinkProvider({
      provideLinks() {
        throw new Error("bad regex state");
      },
    });
    expect(() => throwingProvider.provideLinks(1, callback)).not.toThrow();
    expect(callback).toHaveBeenCalledTimes(1);
    expect(callback).toHaveBeenCalledWith(undefined);

    const doubleCallback = vi.fn();
    const duplicateProvider = guardLinkProvider({
      provideLinks(_line, cb) {
        cb([]);
        cb([]);
      },
    });
    duplicateProvider.provideLinks(1, doubleCallback);
    expect(doubleCallback).toHaveBeenCalledTimes(1);
  });
});

describe("createOsc8LinkHandler", () => {
  it("routes https to external browser, file:// to in-app viewer, and ignores unsafe schemes or active selection", () => {
    let hasSelection = false;
    const fakeTerminal = { hasSelection: () => hasSelection } as unknown as Terminal;
    const onOpenUrl = vi.fn();
    const onOpenFile = vi.fn();
    const handler = createOsc8LinkHandler(() => fakeTerminal, { onOpenUrl, onOpenFile });
    const click = { button: 0 } as MouseEvent;
    const range = { start: { x: 1, y: 1 }, end: { x: 5, y: 1 } };

    handler.activate(click, "https://pwragent.ai", range);
    expect(onOpenUrl).toHaveBeenCalledWith("https://pwragent.ai");

    handler.activate(click, "file:///repo/src/index.ts#L12C4", range);
    expect(onOpenFile).toHaveBeenCalledWith({
      path: "/repo/src/index.ts",
      label: "index.ts",
      line: 12,
      column: 4,
    });

    handler.activate(click, "javascript:alert(1)", range);
    expect(onOpenUrl).toHaveBeenCalledTimes(1);
    expect(onOpenFile).toHaveBeenCalledTimes(1);

    hasSelection = true;
    handler.activate(click, "https://pwragent.ai/ignored", range);
    expect(onOpenUrl).toHaveBeenCalledTimes(1);
  });
});

describe("createWorkspaceFileLinkProvider", () => {
  it("resolves wrapped multi-line workspace file paths back to exact buffer rows", () => {
    const lines: Array<{ text: string; isWrapped: boolean }> = [
      { text: "Error at apps/desktop/src/", isWrapped: false },
      { text: "main/index.ts:88:2 failed", isWrapped: true },
    ];
    const terminal = {
      hasSelection: () => false,
      buffer: {
        active: {
          length: lines.length,
          getLine: (index: number): IBufferLine | undefined => {
            const entry = lines[index];
            if (!entry) return undefined;
            return {
              isWrapped: entry.isWrapped,
              translateToString: () => entry.text,
            } as unknown as IBufferLine;
          },
        },
      },
    } as unknown as Terminal;

    const onOpenFile = vi.fn();
    const provider = createWorkspaceFileLinkProvider(terminal, {
      getCwd: () => "/workspace",
      onOpenFile,
    });

    let provided: ILink[] | undefined;
    provider.provideLinks(2, (links) => { provided = links; });
    expect(provided).toHaveLength(1);
    expect(provided![0]!.range).toEqual({
      start: { x: 10, y: 1 },
      end: { x: 18, y: 2 },
    });
    provided![0]!.activate({ button: 0 } as MouseEvent, provided![0]!.text);
    expect(onOpenFile).toHaveBeenCalledWith({
      path: "/workspace/apps/desktop/src/main/index.ts",
      label: "index.ts",
      line: 88,
      column: 2,
    });
  });

  it("maps wide emoji and CJK prefixes to exact 1-based terminal cell columns", () => {
    // Line cells: col 0..1 = "⚡" (width 2, spacer at col 1), col 2 = " ",
    // col 3..17 = "src/app.ts:42:7" (1-based columns 4..18).
    const cells: Array<{ chars: string; width: number }> = [
      { chars: "⚡", width: 2 },
      { chars: "", width: 0 },
      { chars: " ", width: 1 },
      ...[..."src/app.ts:42:7"].map((ch) => ({ chars: ch, width: 1 })),
    ];
    const terminal = {
      cols: cells.length,
      hasSelection: () => false,
      buffer: {
        active: {
          length: 1,
          getLine: (index: number): IBufferLine | undefined => {
            if (index !== 0) return undefined;
            return {
              isWrapped: false,
              length: cells.length,
              translateToString: () => "⚡ src/app.ts:42:7",
              getCell: (col: number) => {
                const entry = cells[col];
                return entry
                  ? { getChars: () => entry.chars, getWidth: () => entry.width }
                  : undefined;
              },
            } as unknown as IBufferLine;
          },
        },
      },
    } as unknown as Terminal;

    const provider = createWorkspaceFileLinkProvider(terminal, {
      getCwd: () => "/workspace",
      onOpenFile: vi.fn(),
    });
    let provided: ILink[] | undefined;
    provider.provideLinks(1, (links) => { provided = links; });
    expect(provided).toHaveLength(1);
    expect(provided![0]!.text).toBe("src/app.ts:42:7");
    expect(provided![0]!.range).toEqual({
      start: { x: 4, y: 1 },
      end: { x: 18, y: 1 },
    });
  });

  it("bounds buffer.getLine lookups to O(1) rows on deeply wrapped lines and finds links past row 16", () => {
    const wrappedRows = 200;
    let getLineCalls = 0;
    const terminal = {
      cols: 80,
      hasSelection: () => false,
      buffer: {
        active: {
          length: wrappedRows,
          getLine: (index: number): IBufferLine | undefined => {
            getLineCalls += 1;
            if (index < 0 || index >= wrappedRows) return undefined;
            return {
              isWrapped: index > 0,
              translateToString: () => (index === wrappedRows - 1 ? " src/final.ts:9" : "x".repeat(80)),
            } as unknown as IBufferLine;
          },
        },
      },
    } as unknown as Terminal;

    const provider = createWorkspaceFileLinkProvider(terminal, {
      getCwd: () => "/workspace",
      onOpenFile: vi.fn(),
    });
    let provided: ILink[] | undefined;
    provider.provideLinks(wrappedRows, (links) => { provided = links; });
    expect(getLineCalls).toBeLessThanOrEqual(40);
    expect(provided).toHaveLength(1);
    expect(provided![0]!.text).toBe("src/final.ts:9");
    expect(provided![0]!.range).toEqual({
      start: { x: 2, y: 200 },
      end: { x: 15, y: 200 },
    });
  });

  it("excludes interleaved HTTP(S) URLs cleanly in linear time across many spans", () => {
    const line = Array.from(
      { length: 400 },
      (_, idx) => `https://example.com/${idx}/src/ignored.ts:10 src/file-${idx}.ts:${idx + 1}`,
    ).join(" ");
    const matches = findWorkspaceFileLinks(line, "/workspace");
    expect(matches).toHaveLength(400);
    expect(matches[0]).toMatchObject({ path: "/workspace/src/file-0.ts", line: 1 });
    expect(matches[399]).toMatchObject({ path: "/workspace/src/file-399.ts", line: 400 });
  });

  it("omits empty wide-char wrap-padding cells without dropping literal trailing spaces on wrapped rows", () => {
    // Row 0 ends with "src/app" followed by an empty wrap-padding cell (`chars: ""`) at col 7;
    // Row 1 continues with "index.ts:9" -> must join as "src/appindex.ts:9" with no synthetic space.
    const row0Cells = [
      ...[..."src/app"].map((ch) => ({ chars: ch, width: 1 })),
      { chars: "", width: 1 },
    ];
    const row1Cells = [..."index.ts:9"].map((ch) => ({ chars: ch, width: 1 }));
    const rows = [
      { isWrapped: false, cells: row0Cells },
      { isWrapped: true, cells: row1Cells },
    ];
    const terminal = {
      cols: 10,
      hasSelection: () => false,
      buffer: {
        active: {
          length: rows.length,
          getLine: (index: number): IBufferLine | undefined => {
            const row = rows[index];
            if (!row) return undefined;
            return {
              isWrapped: row.isWrapped,
              length: row.cells.length,
              translateToString: () => row.cells.map((c) => c.chars).join(""),
              getCell: (col: number) => {
                const entry = row.cells[col];
                return entry
                  ? { getChars: () => entry.chars, getWidth: () => entry.width }
                  : undefined;
              },
            } as unknown as IBufferLine;
          },
        },
      },
    } as unknown as Terminal;

    const provider = createWorkspaceFileLinkProvider(terminal, {
      getCwd: () => "/workspace",
      onOpenFile: vi.fn(),
    });
    let provided: ILink[] | undefined;
    provider.provideLinks(1, (links) => { provided = links; });
    expect(provided).toHaveLength(1);
    expect(provided![0]!.text).toBe("src/appindex.ts:9");
  });
});

describe("loadGuardedWebLinksAddon", () => {
  it("guards providers, enforces URL/click/selection checks, and restores registerLinkProvider even on throw", () => {
    let registeredProvider: { provideLinks: (y: number, cb: (links: ILink[] | undefined) => void) => void } | undefined;
    let addonHandler: ((event: MouseEvent, uri: string) => void) | undefined;
    let hasSelection = false;
    let loadThrows = false;

    class FakeTerminal {
      hasSelection() {
        return hasSelection;
      }
      registerLinkProvider(provider: typeof registeredProvider) {
        registeredProvider = provider;
        return { dispose: vi.fn() };
      }
      loadAddon(addon: { activate: (terminal: FakeTerminal) => void }) {
        addon.activate(this);
        if (loadThrows) throw new Error("addon activation failed");
      }
    }

    class FakeWebLinksAddon {
      constructor(handler?: (event: MouseEvent, uri: string) => void) {
        addonHandler = handler;
      }
      activate(terminal: FakeTerminal) {
        terminal.registerLinkProvider({
          provideLinks() {
            throw new Error("provider failure");
          },
        });
      }
      dispose = vi.fn();
    }

    const terminal = new FakeTerminal();
    const onOpenUrl = vi.fn();
    loadGuardedWebLinksAddon(
      terminal as unknown as Terminal,
      FakeWebLinksAddon as unknown as new (handler?: (event: MouseEvent, uri: string) => void) => WebLinksAddon,
      onOpenUrl,
    );

    // Prototype method stays clean (no own-property shadow left behind).
    expect(Object.prototype.hasOwnProperty.call(terminal, "registerLinkProvider")).toBe(false);
    // Registered provider is wrapped by guardLinkProvider.
    const cb = vi.fn();
    expect(() => registeredProvider?.provideLinks(1, cb)).not.toThrow();
    expect(cb).toHaveBeenCalledWith(undefined);

    // Allowlist, button === 0, and selection guards.
    addonHandler?.({ button: 0 } as MouseEvent, "https://pwragent.ai/docs");
    addonHandler?.({ button: 2 } as MouseEvent, "https://pwragent.ai/right-click");
    addonHandler?.({ button: 0 } as MouseEvent, "javascript:alert(1)");
    hasSelection = true;
    addonHandler?.({ button: 0 } as MouseEvent, "https://pwragent.ai/selected");
    expect(onOpenUrl).toHaveBeenCalledTimes(1);
    expect(onOpenUrl).toHaveBeenCalledWith("https://pwragent.ai/docs");

    // Own-property registerLinkProvider is also restored when loadAddon throws.
    const ownRegister = vi.fn(() => ({ dispose: vi.fn() }));
    const throwingTerminal = new FakeTerminal();
    throwingTerminal.registerLinkProvider = ownRegister;
    loadThrows = true;
    expect(() =>
      loadGuardedWebLinksAddon(
        throwingTerminal as unknown as Terminal,
        FakeWebLinksAddon as unknown as new (handler?: (event: MouseEvent, uri: string) => void) => WebLinksAddon,
        onOpenUrl,
      ),
    ).toThrow("addon activation failed");
    expect(throwingTerminal.registerLinkProvider).toBe(ownRegister);
  });
});
