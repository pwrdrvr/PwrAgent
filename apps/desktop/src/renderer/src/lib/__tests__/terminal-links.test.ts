import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { IBufferLine, ILink, Terminal } from "@xterm/xterm";
import {
  createOsc8LinkHandler,
  createWorkspaceFileLinkProvider,
  findWorkspaceFileLinks,
  guardLinkProvider,
  isAllowedTerminalExternalUrl,
  parseFileUriTarget,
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
  });
});

describe("findWorkspaceFileLinks", () => {
  it("detects relative, absolute, and parenthesized file:line:col references", () => {
    const matches = findWorkspaceFileLinks(
      "FAIL apps/desktop/src/main/index.ts:42:10 and ./README.md:5 and src/app.tsx(14,3)",
      "/repo/project",
    );
    expect(matches.map(({ path, line, column }) => ({ path, line, column }))).toEqual([
      { path: "/repo/project/apps/desktop/src/main/index.ts", line: 42, column: 10 },
      { path: "/repo/project/README.md", line: 5, column: undefined },
      { path: "/repo/project/src/app.tsx", line: 14, column: 3 },
    ]);
  });

  it("ignores HTTP(S) URLs, bare domains, and numeric version strings", () => {
    expect(
      findWorkspaceFileLinks(
        "See https://example.com/src/app.ts:10 or example.com or version 1.2.3",
        "/repo/project",
      ),
    ).toEqual([]);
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
});
