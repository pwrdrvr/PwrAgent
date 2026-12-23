import "@xterm/xterm/css/xterm.css";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { DesktopApi } from "../../lib/desktop-api";
import type { MarkdownFileViewerContext } from "@pwragent/shared/contracts/settings";
import { isFilePreviewPath } from "@pwragent/shared/file-preview";
import type {
  IntegratedTerminalCreateResponse,
  IntegratedTerminalExitEvent,
  IntegratedTerminalOutputEvent,
  TerminalSnapshot,
} from "../../../../shared/integrated-terminal";
import { copyText } from "../../lib/copy-text";
import { matchTerminalChord } from "../../lib/keyboard-accel";
import { routeIntegratedTerminalOutput } from "../../lib/integrated-terminal-output-router";
import {
  ensureBundledNerdFontLoaded,
  withNerdFontFallback,
} from "../../lib/nerd-font-fallback";
import { useOpenThreadLink } from "../federation/thread-links";
import {
  createOsc8LinkHandler,
  createWorkspaceFileLinkProvider,
  loadGuardedWebLinksAddon,
  type TerminalFileLinkTarget,
} from "../../lib/terminal-links";
import {
  attachTerminalWebglRenderer,
  type TerminalWebglController,
} from "../../lib/terminal-webgl";
import {
  TERMINAL_MINIMUM_CONTRAST_RATIO,
  useTerminalMinimumContrast,
} from "../../lib/terminal-preferences";
import type {
  IntegratedTerminalPaneRemote,
  PendingTerminalCommand,
} from "../../lib/useIntegratedTerminals";
import {
  formatCommandForTerminalWrite,
  formatTerminalSnippetForComposer,
  readTerminalBufferTail,
} from "./run-in-terminal";
import { InstanceChip } from "../federation/InstanceGlyph";
import { TerminalFindBar } from "./TerminalFindBar";
import type { ISearchOptions, SearchAddon } from "@xterm/addon-search";
import type { ITheme, Terminal } from "@xterm/xterm";
import type {
  CSSProperties,
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
} from "react";

export type TerminalBufferReadout = {
  cols: number;
  rows: number;
  rowHeight: number;
  renderer: string;
  text: string;
};

export type TerminalViewportElement = HTMLDivElement & {
  __pwragentReadTerminalBuffer?: () => TerminalBufferReadout;
};

const TERMINAL_MIN_HEIGHT = 140;
const TERMINAL_MAX_HEIGHT = 560;
const TERMINAL_RESIZE_STEP = 16;

type IntegratedTerminalProps = {
  desktopApi?: DesktopApi;
  fileViewerContext?: MarkdownFileViewerContext;
  threadKey: string;
  sessionId?: string;
  attachOnly?: boolean;
  newSession?: boolean;
  cwd?: string;
  /**
   * Present when this shell runs on another instance: the create request
   * names the owning target and the pane wears that instance's chip so a
   * remote shell can never be mistaken for a local one.
   */
  remote?: IntegratedTerminalPaneRemote;
  height: number;
  visible?: boolean;
  disconnected?: boolean;
  /**
   * Who owns this pane's window chrome. "standalone" (the thread view) means
   * the pane draws its own close button, resize handle, and remote chip.
   * "hosted" means a surrounding card already has a title bar and a resize
   * grip, so the pane draws none of them and is nothing but terminal: a
   * second close button 3px under the card's, and a panel-colored resize
   * strip under the card's bar, read as damage rather than as chrome.
   */
  chrome?: "standalone" | "hosted";
  onHeightChange?: (height: number) => void;
  onClose: () => void;
  onExit: () => void;
  /** Live output arrived while this pane was not on screen. */
  onHiddenOutput?: () => void;
  /** Bumped by a host that wants keyboard focus in the shell, such as a
   *  pointer click on this terminal's tab. */
  focusRequest?: number;
  /** Saved history: start a new shell under this id, below the history. */
  resume?: boolean;
  /** Explicit operator-initiated one-shot command to send once this shell is ready. */
  pendingCommand?: PendingTerminalCommand;
  onPendingCommandConsumed?: (commandId: number) => void;
  /** Display label for this terminal, used when attaching snippets to the composer. */
  label?: string;
  /** Explicit opt-in callback to attach a sanitized terminal snippet to the composer. */
  onAttachSnippet?: (snippet: string) => void;
};

const FRESH_SHELL_COMMAND_READY_FALLBACK_MS = 1_500;
const TERMINAL_SNIPPET_FALLBACK_LINES = 80;

export function IntegratedTerminal({
  desktopApi,
  fileViewerContext,
  threadKey,
  sessionId: requestedSessionId,
  attachOnly,
  newSession,
  cwd,
  remote,
  height,
  visible = true,
  disconnected = false,
  chrome = "standalone",
  onHeightChange,
  onClose,
  onExit,
  onHiddenOutput,
  focusRequest,
  resume,
  pendingCommand,
  onPendingCommandConsumed,
  label,
  onAttachSnippet,
}: IntegratedTerminalProps) {
  const hosted = chrome === "hosted";
  const containerRef = useRef<HTMLDivElement | null>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const searchAddonRef = useRef<SearchAddon | null>(null);
  const sessionIdRef = useRef<string | undefined>(undefined);
  const pendingInputRef = useRef<string[]>([]);
  const replayingBufferedOutputRef = useRef(false);
  const writableRef = useRef(true);
  const disconnectedRef = useRef(disconnected);
  const updateConnectionRef = useRef<((disconnected: boolean) => void) | undefined>(undefined);
  const fitAndResizeRef = useRef<() => void>(() => undefined);
  const openTerminalRef = useRef<() => void>(() => undefined);
  const dispatchPendingCommandRef = useRef<() => void>(() => undefined);
  const pendingCommandRef = useRef<PendingTerminalCommand | undefined>(pendingCommand);
  pendingCommandRef.current = pendingCommand;
  const onPendingCommandConsumedRef = useRef(onPendingCommandConsumed);
  onPendingCommandConsumedRef.current = onPendingCommandConsumed;
  const lastDispatchedCommandIdRef = useRef<number | undefined>(undefined);
  const visibleRef = useRef(visible);
  const onHiddenOutputRef = useRef(onHiddenOutput);
  onHiddenOutputRef.current = onHiddenOutput;
  const onExitRef = useRef(onExit);
  onExitRef.current = onExit;
  const onAttachSnippetRef = useRef(onAttachSnippet);
  onAttachSnippetRef.current = onAttachSnippet;
  const attachSnippetEnabled = Boolean(onAttachSnippet);
  const [hasSelection, setHasSelection] = useState(false);
  const hasSelectionRef = useRef(false);
  const fileViewerContextRef = useRef(fileViewerContext);
  fileViewerContextRef.current = fileViewerContext;
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findCaseSensitive, setFindCaseSensitive] = useState(false);
  const [findRegex, setFindRegex] = useState(false);
  const [findResult, setFindResult] = useState<{ index: number; count: number }>({ index: -1, count: 0 });
  const [findFocusSequence, setFindFocusSequence] = useState(0);
  // `cwd` is a create-time hint only — main resolves it (falling back to the
  // home directory) and the running PTY's directory can't be changed after the
  // fact. Keeping it OUT of the mount effect's deps matters: the pane's `cwd`
  // flips from the requested value to main's resolved one once the session
  // lands (undefined -> "/Users/…" for a thread with no directory), and with
  // `cwd` in the deps that tore down the freshly built xterm and rebuilt it,
  // discarding anything the user had typed during the spawn.
  const attachOnlyRef = useRef(attachOnly);
  const newSessionRef = useRef(newSession);
  const resumeRef = useRef(resume);
  const cwdRef = useRef(cwd);
  cwdRef.current = cwd;
  const resolvedCwdRef = useRef<string | undefined>(undefined);
  // Same rationale as cwdRef: the owning target is a create-time input and
  // must not tear down a live xterm when the pane object identity changes.
  const remoteTargetRef = useRef(remote?.target);
  remoteTargetRef.current = remote?.target;
  // The xterm outlives renders, so its link handlers read the current opener.
  const openThreadLink = useOpenThreadLink();
  const openThreadLinkRef = useRef(openThreadLink);
  openThreadLinkRef.current = openThreadLink;
  // A display preference, applied live: read at creation from the ref, then
  // pushed into the running xterm by the effect below.
  const minimumContrast = useTerminalMinimumContrast();
  const minimumContrastRef = useRef(minimumContrast);
  minimumContrastRef.current = minimumContrast;
  const [status, setStatus] = useState<string>("Starting shell...");
  const [error, setError] = useState<string>();

  useLayoutEffect(() => {
    visibleRef.current = visible;
  }, [visible]);

  useLayoutEffect(() => {
    disconnectedRef.current = disconnected;
    updateConnectionRef.current?.(disconnected);
  }, [disconnected]);

  useEffect(() => {
    const terminal = terminalRef.current;
    if (!terminal) return;
    terminal.options.minimumContrastRatio = minimumContrastRatio(minimumContrast);
  }, [minimumContrast]);

  useEffect(() => {
    if (!attachSnippetEnabled) return;
    const next = terminalRef.current?.hasSelection() ?? false;
    if (next === hasSelectionRef.current) return;
    hasSelectionRef.current = next;
    setHasSelection(next);
  }, [attachSnippetEnabled]);

  const openFindBar = useCallback(() => {
    const selection = terminalRef.current?.getSelection();
    if (selection && !selection.includes("\n") && selection.length <= 200) {
      setFindQuery(selection);
    }
    setFindOpen(true);
    setFindFocusSequence((count) => count + 1);
  }, []);
  const openFindBarRef = useRef(openFindBar);
  openFindBarRef.current = openFindBar;

  const runTerminalSearch = useCallback(
    (
      direction: "next" | "previous",
      term: string,
      options: { caseSensitive: boolean; regex: boolean; incremental?: boolean },
    ) => {
      const searchAddon = searchAddonRef.current;
      if (!searchAddon) return;
      if (!term) {
        searchAddon.clearDecorations();
        setFindResult({ index: -1, count: 0 });
        return;
      }
      const searchOptions: ISearchOptions = {
        caseSensitive: options.caseSensitive,
        regex: options.regex,
        incremental: options.incremental,
        decorations: readTerminalSearchDecorations(),
      };
      try {
        const found = direction === "previous"
          ? searchAddon.findPrevious(term, searchOptions)
          : searchAddon.findNext(term, searchOptions);
        if (!found) {
          setFindResult({ index: -1, count: 0 });
        }
      } catch {
        // Invalid regex while the user is still typing must never crash the pane.
        searchAddon.clearDecorations();
        setFindResult({ index: -1, count: 0 });
      }
    },
    [],
  );

  const closeFindBar = useCallback(() => {
    setFindOpen(false);
    setFindResult({ index: -1, count: 0 });
    searchAddonRef.current?.clearDecorations();
    terminalRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!findOpen) return;
    runTerminalSearch("next", findQuery, {
      caseSensitive: findCaseSensitive,
      regex: findRegex,
      incremental: true,
    });
  }, [findCaseSensitive, findOpen, findQuery, findRegex, runTerminalSearch]);

  useEffect(() => {
    if (visible) return;
    if (findOpen) {
      setFindOpen(false);
      setFindResult({ index: -1, count: 0 });
      searchAddonRef.current?.clearDecorations();
    }
  }, [findOpen, visible]);

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container || !desktopApi?.createIntegratedTerminal) {
      setStatus("Terminal IPC is unavailable.");
      return;
    }

    const createIntegratedTerminal = desktopApi.createIntegratedTerminal;
    let disposed = false;
    let cleanupTerminal: (() => void) | undefined;

    void Promise.all([
      import("@xterm/xterm"),
      import("@xterm/addon-fit"),
      import("@xterm/addon-unicode11"),
      import("@xterm/addon-search"),
      import("@xterm/addon-web-links"),
      import("@xterm/addon-webgl"),
      loadTerminalFonts(cssVariable("--font-mono")),
      ensureBundledNerdFontLoaded(),
    ])
      .then(([
        xtermModule,
        fitModule,
        unicode11Module,
        searchModule,
        webLinksModule,
        webglModule,
      ]) => {
        if (disposed) return;

        const effectiveCwd = () => resolvedCwdRef.current ?? cwdRef.current;

        const openTerminalFile = (target: TerminalFileLinkTarget) => {
          if (!desktopApi.openMarkdownFileViewer || !isFilePreviewPath(target.path)) return;
          const resolvedCwd = effectiveCwd();
          const context = fileViewerContextRef.current ?? {
            key: threadKey,
            title: "Files",
            ...(resolvedCwd ? { projectPath: resolvedCwd } : {}),
            ...(remoteTargetRef.current ? { federationTarget: remoteTargetRef.current } : {}),
          };
          void desktopApi
            .openMarkdownFileViewer({
              context,
              file: {
                path: target.path,
                label: target.label,
                ...(target.line !== undefined ? { line: target.line } : {}),
                ...(target.column !== undefined ? { column: target.column } : {}),
              },
            })
            .catch(() => undefined);
        };

        const terminal = new xtermModule.Terminal({
          allowProposedApi: true,
          allowTransparency: true,
          cursorBlink: true,
          cursorStyle: "block",
          fontFamily: withNerdFontFallback(cssVariable("--font-mono")),
          fontSize: 12,
          lineHeight: 1.25,
          linkHandler: createOsc8LinkHandler(() => terminalRef.current, {
            onOpenUrl: (url) => openThreadLinkRef.current(url),
            onOpenFile: openTerminalFile,
          }),
          macOptionIsMeta: true,
          minimumContrastRatio: minimumContrastRatio(minimumContrastRef.current),
          scrollback: 5_000,
          theme: readTerminalTheme(),
        });
        const fitAddon = new fitModule.FitAddon();
        const unicode11Addon = new unicode11Module.Unicode11Addon();
        const searchAddon = new searchModule.SearchAddon();
        terminal.attachCustomKeyEventHandler((event) => {
          const isMac = desktopApi.platform === "darwin";
          const findModifier = isMac
            ? event.metaKey && !event.ctrlKey
            : event.ctrlKey && !event.metaKey;
          if (findModifier && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "f") {
            if (event.type === "keydown") {
              event.preventDefault();
              event.stopPropagation();
              openFindBarRef.current();
            }
            return false;
          }
          // Toggle Terminal and Maximize Terminal act on the panel, not the
          // shell: let them bubble to the window's listener.
          if (matchTerminalChord(event)) return false;
          // Let terminal tab cycling and creation shortcuts bubble up to ThreadTerminalPanel.
          if (
            event.ctrlKey
            && !event.metaKey
            && !event.altKey
            && !event.shiftKey
            && (event.key === "PageUp" || event.key === "PageDown")
          ) {
            return false;
          }
          if (
            (event.metaKey || event.ctrlKey)
            && event.shiftKey
            && !event.altKey
            && (
              event.key === "["
              || event.key === "]"
              || event.key === "{"
              || event.key === "}"
              || event.code === "BracketLeft"
              || event.code === "BracketRight"
              || event.key.toLowerCase() === "t"
            )
          ) {
            return false;
          }
          if (desktopApi.platform !== "linux" && desktopApi.platform !== "win32") {
            return true;
          }
          if (!event.ctrlKey || event.altKey || event.metaKey) return true;
          if (event.key.toLowerCase() === "v") {
            // Leave Chromium's native paste enabled, but don't let xterm send
            // Ctrl+V (Readline's quoted-insert) before the paste event arrives.
            // The paste event still goes through xterm's bracketed-paste path.
            return false;
          }
          if (event.shiftKey && event.key.toLowerCase() === "c") {
            event.preventDefault();
            event.stopPropagation();
            if (event.type === "keydown" && terminal.hasSelection()) {
              void copyText(terminal.getSelection(), desktopApi).catch(() => undefined);
            }
            return false;
          }
          return true;
        });
        terminal.loadAddon(fitAddon);
        terminal.loadAddon(unicode11Addon);
        try {
          terminal.unicode.activeVersion = "11";
        } catch {
          // Test doubles without unicode registry stay on their default width table.
        }
        terminal.loadAddon(searchAddon);
        searchAddonRef.current = searchAddon;
        const searchResultsDisposable = searchAddon.onDidChangeResults?.((event) => {
          setFindResult({ index: event.resultIndex, count: event.resultCount });
        });
        const webLinksDisposable = typeof terminal.registerLinkProvider === "function"
          ? loadGuardedWebLinksAddon(terminal, webLinksModule.WebLinksAddon,
            (url) => openThreadLinkRef.current(url))
          : undefined;
        const fileLinksDisposable = typeof terminal.registerLinkProvider === "function"
          ? terminal.registerLinkProvider(
            createWorkspaceFileLinkProvider(terminal, {
              getCwd: effectiveCwd,
              isRemote: () => remoteTargetRef.current !== undefined,
              onOpenFile: openTerminalFile,
            }),
          )
          : undefined;
        terminalRef.current = terminal;

        // Open xterm's renderer the first time the pane is shown, not at
        // mount. Every pane of every thread mounts and attaches, most of them
        // under `hidden`. An opened xterm still redraws every row while
        // hidden (a resize from its idle queue, a selection clear on reset or
        // on an alternate-screen switch). Its width cache measures each cell
        // of a display:none row as 0 and keeps no zero, so every such redraw
        // measures every cell again and leaves a wrong default letter-spacing
        // behind. Until it opens, the Terminal is a buffer: output, reset,
        // and resize still apply, with nothing to draw.
        let opened = false;
        let webglController: TerminalWebglController | undefined;
        const openWhenShown = () => {
          if (opened || disposed || !visibleRef.current) return;
          opened = true;
          terminal.open(container);
          webglController = attachTerminalWebglRenderer(terminal, webglModule.WebglAddon, {
            onRendererChange: (renderer) => {
              container.dataset.terminalRenderer = renderer;
            },
          });
        };
        openTerminalRef.current = openWhenShown;
        openWhenShown();
        if (visibleRef.current) terminal.focus();

        const viewportElement = container as TerminalViewportElement;
        viewportElement.__pwragentReadTerminalBuffer = () => {
          const activeBuffer = terminal.buffer?.active;
          const lines: string[] = [];
          if (activeBuffer) {
            for (let row = 0; row < terminal.rows; row += 1) {
              const line = activeBuffer.getLine(activeBuffer.viewportY + row);
              lines.push(line ? line.translateToString(true) : "");
            }
          }
          const core = terminal as unknown as {
            _core?: { _renderService?: { dimensions?: { css?: { cell?: { height?: number } } } } };
          };
          return {
            cols: terminal.cols,
            rows: terminal.rows,
            rowHeight: core._core?._renderService?.dimensions?.css?.cell?.height ?? 0,
            renderer: container.dataset.terminalRenderer ?? "dom",
            text: lines.join("\n"),
          };
        };

        let resizeFrame: number | undefined;
        const fitAndResize = () => {
          if (!visibleRef.current) return;
          if (disposed || !desktopApi.resizeIntegratedTerminal) return;
          fitAddon.fit();
          const sessionId = sessionIdRef.current;
          if (!sessionId || disconnectedRef.current) return;
          // Swallowed, not voided: main rethrows whatever node-pty's resize
          // threw — a ConPTY error, or a PTY that exited between this fit
          // and the handler — and a bare `void` on the invoke makes that an
          // unhandled rejection in the renderer. Nothing to report either:
          // main does not record a rejected resize as applied, so the next
          // fit re-sends this grid rather than deduplicating it away.
          void desktopApi
            .resizeIntegratedTerminal({
              sessionId,
              cols: terminal.cols,
              rows: terminal.rows,
            })
            .catch(() => undefined);
        };
        const scheduleFitAndResize = () => {
          if (disposed || resizeFrame !== undefined) return;
          // Fitting changes xterm's layout. Leave ResizeObserver delivery
          // before doing that work, and coalesce observer/prop/attach changes.
          resizeFrame = window.requestAnimationFrame(() => {
            resizeFrame = undefined;
            fitAndResize();
          });
        };
        fitAndResizeRef.current = scheduleFitAndResize;

        let suppressReplayReplies = false;
        const selectionDisposable = terminal.onSelectionChange(() => {
          if (!onAttachSnippetRef.current) return;
          const next = terminal.hasSelection();
          if (next === hasSelectionRef.current) return;
          hasSelectionRef.current = next;
          setHasSelection(next);
        });
        const dataDisposable = terminal.onData((data) => {
          if (disconnectedRef.current || !writableRef.current) return;
          if (replayingBufferedOutputRef.current) {
            if (!isReplayGeneratedTerminalReply(data)) {
              pendingInputRef.current.push(data);
              return;
            }
            if (suppressReplayReplies) return;
          }
          const sessionId = sessionIdRef.current;
          if (!sessionId) {
            pendingInputRef.current.push(data);
            return;
          }
          if (!desktopApi.writeIntegratedTerminal) return;
          void desktopApi.writeIntegratedTerminal({ sessionId, data });
        });

        const resizeObserver = new ResizeObserver(scheduleFitAndResize);
        resizeObserver.observe(container);

        // The pane's background follows the theme through CSS, but xterm
        // paints text from the palette it was handed. Without a re-read, a
        // terminal opened under a dark theme kept dark-theme ink on the light
        // canvas after the window switched scheme. A color change repaints
        // every row, scrollback included.
        //
        // Appearance writes every attribute whenever any appearance setting
        // changes, and re-setting `data-color-theme` to its current value
        // still queues a mutation. Without the key check, a density or text
        // size change re-read the palette and repainted every terminal.
        let themeKey = terminalThemeKey();
        const themeObserver = new MutationObserver(() => {
          const nextKey = terminalThemeKey();
          if (nextKey === themeKey) return;
          themeKey = nextKey;
          terminal.options.theme = readTerminalTheme();
          webglController?.clearTextureAtlas();
        });
        themeObserver.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ["data-theme", "data-color-theme"],
        });

        let attached = false;
        let attachStarted = false;
        let attachVersion = 0;
        let lastSeq = 0;
        let replayVersion = 0;
        let focusAfterReplay = false;
        let queuedChars = 0;
        let overflow = false;
        let nextOutput = 0;
        let queued: ({ event: IntegratedTerminalOutputEvent; chars: number } | undefined)[] = [];
        let exited = false;
        let receivedLiveOutput = false;
        let pendingCommandFallbackTimer: ReturnType<typeof setTimeout> | undefined;
        const clearPendingCommandTimer = () => {
          if (pendingCommandFallbackTimer !== undefined) {
            clearTimeout(pendingCommandFallbackTimer);
            pendingCommandFallbackTimer = undefined;
          }
        };
        const maybeDispatchPendingCommand = (force = false) => {
          const next = pendingCommandRef.current;
          if (!next || lastDispatchedCommandIdRef.current === next.id) {
            clearPendingCommandTimer();
            return;
          }
          const sessionId = sessionIdRef.current;
          if (
            disposed
            || !attached
            || replayingBufferedOutputRef.current
            || !writableRef.current
            || disconnectedRef.current
            || !sessionId
            || !desktopApi.writeIntegratedTerminal
          ) {
            return;
          }
          // Wait briefly for a brand-new shell to emit its first output (so
          // shells like zsh/bash/fish enable bracketed-paste mode first).
          const waitingForFreshShell = !force && lastSeq === 0 && !receivedLiveOutput;
          if (waitingForFreshShell) {
            if (pendingCommandFallbackTimer === undefined) {
              pendingCommandFallbackTimer = setTimeout(() => {
                pendingCommandFallbackTimer = undefined;
                maybeDispatchPendingCommand(true);
              }, FRESH_SHELL_COMMAND_READY_FALLBACK_MS);
            }
            return;
          }
          clearPendingCommandTimer();
          lastDispatchedCommandIdRef.current = next.id;
          onPendingCommandConsumedRef.current?.(next.id);
          const payload = formatCommandForTerminalWrite(next.command, {
            bracketedPaste: Boolean(terminal.modes?.bracketedPasteMode),
          });
          if (!payload) return;
          void desktopApi.writeIntegratedTerminal({ sessionId, data: payload });
          if (visibleRef.current) terminal.focus();
        };
        dispatchPendingCommandRef.current = () => maybeDispatchPendingCommand(false);
        const earlyExits = new Map<string, IntegratedTerminalExitEvent>();
        const dimensions = fitAddon.proposeDimensions();
        // Subscribe before attach. Main may emit while its snapshot parses or
        // while the IPC response is in flight; the watermark removes duplicates.
        const outputRoute = routeIntegratedTerminalOutput(desktopApi, requestedSessionId, receiveOutput);
        const unsubscribeExit = desktopApi.onIntegratedTerminalExit?.((event) => {
          const sessionId = sessionIdRef.current;
          const expectedId = sessionId ?? requestedSessionId;
          if (expectedId && event.sessionId !== expectedId) return;
          if (sessionId) applyExit(event);
          else earlyExits.set(event.sessionId, event);
        });

        function applyExit(event: IntegratedTerminalExitEvent) {
          if (exited) return;
          exited = true;
          writableRef.current = false;
          terminal.options.disableStdin = true;
          const suffix = event.exitCode === null ? "" : ` with exit code ${event.exitCode}`;
          setStatus(`Shell exited${suffix}`);
          onExitRef.current();
        }

        function markHiddenOutput() {
          if (!visibleRef.current) onHiddenOutputRef.current?.();
        }

        function matchesSession(event: IntegratedTerminalOutputEvent) {
          const expectedId = sessionIdRef.current ?? requestedSessionId;
          return !expectedId || event.sessionId === expectedId;
        }

        function hasGap(event: IntegratedTerminalOutputEvent) {
          return !event.snapshot && event.seq !== undefined && event.seq > lastSeq + 1;
        }

        function enqueueOutput(event: IntegratedTerminalOutputEvent) {
          if (overflow) return;
          const chars = event.snapshot
            ? event.snapshot.data.length + (event.snapshot.pendingEscape?.length ?? 0)
            : event.data.length;
          queuedChars += chars;
          if (queuedChars > 1024 * 1024) {
            overflow = true;
            queued.length = 0;
            nextOutput = 0;
            return;
          }
          // A replay can pause the drain at a replacement snapshot. Retire
          // completed entries without copying the remainder on each pause.
          if (nextOutput >= 32 && nextOutput * 2 >= queued.length) {
            queued = queued.slice(nextOutput);
            nextOutput = 0;
          }
          queued.push({ event, chars });
        }

        function receiveOutput(event: IntegratedTerminalOutputEvent) {
          if (!matchesSession(event)) return;
          if (!attached || hasGap(event)) {
            enqueueOutput(event);
            if (attached) recover();
          } else {
            applyOutput(event);
          }
        }

        function applyOutput(event: IntegratedTerminalOutputEvent) {
          if (event.snapshot) {
            if (event.snapshot.seq < lastSeq) return;
            if (event.snapshot.seq > lastSeq) markHiddenOutput();
            lastSeq = event.snapshot.seq;
            replayScreen(event.snapshot, "", true);
            return;
          }
          if (event.seq !== undefined && event.seq <= lastSeq) return;
          lastSeq = event.seq ?? lastSeq;
          receivedLiveOutput = true;
          if (pendingCommandRef.current) {
            terminal.write(event.data, () => {
              if (!disposed) maybeDispatchPendingCommand(false);
            });
          } else {
            terminal.write(event.data);
          }
          markHiddenOutput();
        }

        function replayScreen(snapshot: TerminalSnapshot | undefined, buffer: string, waitForWrites: boolean) {
          attached = false;
          replayingBufferedOutputRef.current = true;
          const version = ++replayVersion;
          const replace = () => {
            if (disposed || version !== replayVersion) return;
            terminal.reset();
            if (snapshot) terminal.resize(snapshot.cols, snapshot.rows);
            const data = snapshot ? snapshot.data + (snapshot.pendingEscape ?? "") : buffer;
            suppressReplayReplies = true;
            terminal.write(data, () => drainOutput(version));
          };
          // Parse earlier writes before replacing the screen. CAN also clears
          // an unfinished escape, which xterm's reset() leaves in its parser.
          if (waitForWrites) terminal.write("\x18", replace);
          else replace();
        }

        function drainOutput(version: number) {
          if (disposed || version !== replayVersion) return;
          // A query completed by a live frame belongs to the running shell,
          // including one whose prefix was restored in pendingEscape.
          suppressReplayReplies = false;
          if (overflow) {
            overflow = false;
            queuedChars = 0;
            recover();
            return;
          }
          attached = true;
          while (attached && nextOutput < queued.length) {
            const { event, chars } = queued[nextOutput]!;
            const matches = matchesSession(event);
            if (matches && hasGap(event)) {
              recover();
              return;
            }
            queued[nextOutput++] = undefined;
            queuedChars -= chars;
            if (matches) applyOutput(event);
          }
          if (nextOutput === queued.length) {
            queued.length = 0;
            nextOutput = 0;
          }
          if (version !== replayVersion) return;
          // Flush typed input after all queued output has been parsed.
          terminal.write("", () => {
            if (disposed || version !== replayVersion) return;
            replayingBufferedOutputRef.current = false;
            const pendingInput = pendingInputRef.current.join("");
            pendingInputRef.current = [];
            const sessionId = sessionIdRef.current;
            if (sessionId && pendingInput && writableRef.current && !disconnectedRef.current) {
              void desktopApi?.writeIntegratedTerminal?.({ sessionId, data: pendingInput });
            }
            scheduleFitAndResize();
            if (focusAfterReplay && visibleRef.current) terminal.focus();
            focusAfterReplay = false;
            maybeDispatchPendingCommand(false);
          });
        }

        function attach(reattach = false) {
          if (disconnectedRef.current) return;
          attachStarted = true;
          const version = ++attachVersion;
          const resumeRequested = !reattach && resumeRef.current;
          resumeRef.current = false;
          void createIntegratedTerminal({
            ...(reattach ? { sessionId: sessionIdRef.current ?? requestedSessionId, attachOnly: true } : {
              sessionId: requestedSessionId,
              attachOnly: attachOnlyRef.current,
              newSession: newSessionRef.current,
              ...(resumeRequested ? { resume: true } : {}),
            }),
            threadKey,
            cwd: cwdRef.current,
            cols: dimensions?.cols ?? terminal.cols,
            rows: dimensions?.rows ?? terminal.rows,
            federationTarget: remoteTargetRef.current,
          }).then((response) => {
            if (!disposed && version === attachVersion) {
              setError(undefined);
              applyResponse(response);
            }
          }).catch((error: unknown) => {
            if (!disposed && version === attachVersion) {
              setError(error instanceof Error ? error.message : String(error));
            }
          });
        }

        function recover() {
          attached = false;
          replayVersion += 1;
          replayingBufferedOutputRef.current = true;
          attach(true);
        }

        function applyResponse(response: IntegratedTerminalCreateResponse) {
          const alreadyHadScreen = sessionIdRef.current !== undefined;
          sessionIdRef.current = response.sessionId;
          if (response.cwd) {
            resolvedCwdRef.current = response.cwd;
          }
          outputRoute?.setSessionId(response.sessionId);
          // The exit event can overtake a reply that captured a running shell.
          const earlyExit = earlyExits.get(response.sessionId);
          earlyExits.clear();
          if (earlyExit) applyExit(earlyExit);
          if (!exited) {
            writableRef.current = !response.status || response.status === "running";
            setStatus(response.status === "restored"
              ? "Saved output · process ended when the app closed"
              : response.status === "exited" ? "Shell exited · saved output" : response.cwd);
          }
          terminal.options.disableStdin = !writableRef.current;
          const nextSeq = response.snapshot?.seq ?? response.bufferSeq ?? 0;
          if (alreadyHadScreen && nextSeq > lastSeq) markHiddenOutput();
          lastSeq = nextSeq;
          focusAfterReplay = true;
          replayScreen(response.snapshot, response.buffer ?? "", alreadyHadScreen);
        }

        updateConnectionRef.current = (offline) => {
          if (offline) {
            attachVersion++;
            pendingInputRef.current = [];
            terminal.options.disableStdin = true;
          } else if (attachStarted) {
            // Keep the existing xterm and recover the same shell's stream.
            recover();
          } else {
            attach();
          }
        };
        terminal.options.disableStdin = disconnectedRef.current;
        attach();

        cleanupTerminal = () => {
          clearPendingCommandTimer();
          dispatchPendingCommandRef.current = () => undefined;
          outputRoute?.unsubscribe();
          unsubscribeExit?.();
          resizeObserver.disconnect();
          themeObserver.disconnect();
          if (resizeFrame !== undefined) window.cancelAnimationFrame(resizeFrame);
          selectionDisposable.dispose();
          dataDisposable.dispose();
          searchResultsDisposable?.dispose();
          webLinksDisposable?.dispose();
          fileLinksDisposable?.dispose();
          webglController?.dispose();
          searchAddonRef.current = null;
          delete viewportElement.__pwragentReadTerminalBuffer;
          delete container.dataset.terminalRenderer;
          terminal.dispose();
          terminalRef.current = null;
        };
      })
      .catch((error) => {
        if (disposed) return;
        setStatus(error instanceof Error ? error.message : String(error));
      });

    return () => {
      disposed = true;
      sessionIdRef.current = undefined;
      resolvedCwdRef.current = undefined;
      pendingInputRef.current = [];
      replayingBufferedOutputRef.current = false;
      fitAndResizeRef.current = () => undefined;
      openTerminalRef.current = () => undefined;
      updateConnectionRef.current = undefined;
      cleanupTerminal?.();
    };
    // `cwd` is intentionally not a dependency — see `cwdRef` above.
  }, [desktopApi, threadKey, requestedSessionId]);

  useEffect(() => {
    if (!visible) {
      return;
    }
    openTerminalRef.current();
    fitAndResizeRef.current();
    // Standalone, the only thing that changes this height is the pane's own
    // handle, and taking focus back afterwards is the point. Hosted, the
    // height changes because the CARD's grip moved — pulling focus here put
    // it in the shell after one keypress, so the operator's next arrow key
    // went to the PTY instead of resizing.
    if (!hosted) {
      terminalRef.current?.focus();
    }
  }, [height, hosted, visible]);

  useEffect(() => {
    // A pane that has not opened yet focuses itself on open when visible.
    if (visible && focusRequest) terminalRef.current?.focus();
  }, [focusRequest, visible]);

  useEffect(() => {
    if (pendingCommand) {
      dispatchPendingCommandRef.current();
    }
  }, [pendingCommand]);

  const handleAttachSnippet = () => {
    if (!onAttachSnippet) return;
    const terminal = terminalRef.current;
    if (!terminal) return;
    const selectionText = terminal.hasSelection() ? terminal.getSelection() : "";
    const isSelection = selectionText.trim().length > 0;
    const rawText = isSelection
      ? selectionText
      : readTerminalBufferTail(terminal.buffer?.active, TERMINAL_SNIPPET_FALLBACK_LINES);
    const formatted = formatTerminalSnippetForComposer(rawText, {
      label,
      selection: isSelection,
    });
    if (formatted) {
      onAttachSnippet(formatted);
    }
  };

  const resizeBy = (delta: number) => {
    onHeightChange?.(clampTerminalHeight(height + delta));
  };

  const startResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();

    const startY = event.clientY;
    const startHeight = height;

    const handlePointerMove = (moveEvent: PointerEvent) => {
      const delta = startY - moveEvent.clientY;
      onHeightChange?.(clampTerminalHeight(startHeight + delta));
    };
    const stopResize = () => {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", stopResize);
      window.removeEventListener("pointercancel", stopResize);
    };

    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", stopResize, { once: true });
    window.addEventListener("pointercancel", stopResize, { once: true });
  };

  const handleResizeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowUp") {
      event.preventDefault();
      resizeBy(TERMINAL_RESIZE_STEP);
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      resizeBy(-TERMINAL_RESIZE_STEP);
    }
  };

  useEffect(() => {
    if (!desktopApi?.onIntegratedTerminalError) return;
    return desktopApi.onIntegratedTerminalError((event) => {
      if (event.sessionId && event.sessionId !== sessionIdRef.current) return;
      setError(event.message);
    });
  }, [desktopApi]);

  return (
    <section
      className={
        hosted
          ? "integrated-terminal integrated-terminal--hosted"
          : "integrated-terminal"
      }
      aria-label="Integrated terminal"
      hidden={!visible}
      style={
        {
          "--integrated-terminal-height": `${clampTerminalHeight(height)}px`,
        } as CSSProperties
      }
    >
      {error ? <div className="thread-terminal-panel__history-note" role="alert">{error}</div> : null}
      {hosted ? null : (
        <div
          aria-label="Resize terminal"
          aria-orientation="horizontal"
          aria-valuenow={clampTerminalHeight(height)}
          aria-valuemin={TERMINAL_MIN_HEIGHT}
          aria-valuemax={TERMINAL_MAX_HEIGHT}
          className="integrated-terminal__resize-handle"
          role="separator"
          tabIndex={0}
          onKeyDown={handleResizeKeyDown}
          onPointerDown={startResize}
        />
      )}
      {remote && !hosted ? (
        <span className="integrated-terminal__remote">
          <InstanceChip
            icon={remote.celestialIcon}
            instanceId={remote.instanceId}
            label={remote.instanceLabel}
          />
        </span>
      ) : null}
      {hosted ? null : (
        <button
          type="button"
          className="integrated-terminal__close"
          aria-label="Close terminal"
          title="Close terminal"
          onClick={onClose}
          onPointerDown={(event) => {
            event.stopPropagation();
          }}
        >
          ×
        </button>
      )}
      <span className="integrated-terminal__status" role="status">
        {disconnected ? "Remote terminal disconnected" : status}
      </span>
      <div className="integrated-terminal__body">
        {onAttachSnippet && !findOpen ? (
          <button
            type="button"
            className={`integrated-terminal__attach-snippet tooltip-target${hasSelection ? " is-selection" : ""}`}
            aria-label={hasSelection ? "Add selection to prompt" : "Attach terminal output to prompt"}
            data-tooltip={hasSelection ? "Add selected terminal text to prompt" : "Attach recent terminal output to prompt"}
            onMouseDown={(event) => {
              // Keep xterm's current selection intact while clicking the button.
              event.preventDefault();
            }}
            onClick={handleAttachSnippet}
          >
            {hasSelection ? "Add selection to prompt" : "Attach output"}
          </button>
        ) : null}
        <TerminalFindBar
          open={findOpen}
          platform={desktopApi?.platform}
          query={findQuery}
          caseSensitive={findCaseSensitive}
          regex={findRegex}
          resultIndex={findResult.index}
          resultCount={findResult.count}
          focusSequence={findFocusSequence}
          onQueryChange={setFindQuery}
          onToggleCaseSensitive={() => setFindCaseSensitive((current) => !current)}
          onToggleRegex={() => setFindRegex((current) => !current)}
          onFindNext={() => runTerminalSearch("next", findQuery, {
            caseSensitive: findCaseSensitive,
            regex: findRegex,
          })}
          onFindPrevious={() => runTerminalSearch("previous", findQuery, {
            caseSensitive: findCaseSensitive,
            regex: findRegex,
          })}
          onClose={closeFindBar}
        />
        <div
          ref={containerRef}
          className="integrated-terminal__viewport"
          onContextMenu={(event) => {
            if (!desktopApi?.showIntegratedTerminalContextMenu) return;
            event.preventDefault();
            event.stopPropagation();
            void desktopApi.showIntegratedTerminalContextMenu({
              x: event.clientX,
              y: event.clientY,
              canCopy: terminalRef.current?.hasSelection() ?? false,
            }).catch(() => undefined);
          }}
        />
      </div>
    </section>
  );
}

/** 1 is xterm's "leave every color alone". */
function minimumContrastRatio(enabled: boolean): number {
  return enabled ? TERMINAL_MINIMUM_CONTRAST_RATIO : 1;
}

/** The two attributes the palette's CSS variables are keyed on. */
function terminalThemeKey(): string {
  const root = document.documentElement;
  return `${root.getAttribute("data-theme") ?? ""}|${root.getAttribute("data-color-theme") ?? ""}`;
}

function readTerminalTheme(): ITheme {
  return {
    background: cssVariable("--terminal-bg"),
    foreground: cssVariable("--terminal-fg"),
    cursor: cssVariable("--terminal-cursor"),
    cursorAccent: cssVariable("--terminal-cursor-accent"),
    selectionBackground: cssVariable("--accent"),
    black: cssVariable("--terminal-ansi-black"),
    red: cssVariable("--terminal-ansi-red"),
    green: cssVariable("--terminal-ansi-green"),
    yellow: cssVariable("--terminal-ansi-yellow"),
    blue: cssVariable("--terminal-ansi-blue"),
    magenta: cssVariable("--terminal-ansi-magenta"),
    cyan: cssVariable("--terminal-ansi-cyan"),
    white: cssVariable("--terminal-ansi-white"),
    brightBlack: cssVariable("--terminal-ansi-bright-black"),
    brightRed: cssVariable("--terminal-ansi-bright-red"),
    brightGreen: cssVariable("--terminal-ansi-bright-green"),
    brightYellow: cssVariable("--terminal-ansi-bright-yellow"),
    brightBlue: cssVariable("--terminal-ansi-bright-blue"),
    brightMagenta: cssVariable("--terminal-ansi-bright-magenta"),
    brightCyan: cssVariable("--terminal-ansi-bright-cyan"),
    brightWhite: cssVariable("--terminal-ansi-bright-white"),
  };
}

function cssVariable(name: string): string {
  return getComputedStyle(document.documentElement)
    .getPropertyValue(name)
    .trim();
}

function cssColorToHex(value: string): string | undefined {
  const trimmed = value.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) return trimmed;
  const shortHex = /^#([0-9a-fA-F])([0-9a-fA-F])([0-9a-fA-F])$/.exec(trimmed);
  if (shortHex) {
    return `#${shortHex[1]}${shortHex[1]}${shortHex[2]}${shortHex[2]}${shortHex[3]}${shortHex[3]}`;
  }
  const rgb = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})/.exec(trimmed);
  if (rgb) {
    const toHex = (channel: string) =>
      Math.max(0, Math.min(255, Number.parseInt(channel, 10)))
        .toString(16)
        .padStart(2, "0");
    return `#${toHex(rgb[1]!)}${toHex(rgb[2]!)}${toHex(rgb[3]!)}`;
  }
  return undefined;
}

function readTerminalSearchDecorations(): ISearchOptions["decorations"] {
  const accent = cssColorToHex(cssVariable("--accent"));
  const mutedMatch = cssColorToHex(cssVariable("--terminal-ansi-bright-black"))
    ?? cssColorToHex(cssVariable("--text-muted"));
  if (!accent || !mutedMatch) return undefined;
  return {
    matchBackground: mutedMatch,
    matchBorder: mutedMatch,
    matchOverviewRuler: mutedMatch,
    activeMatchBackground: accent,
    activeMatchBorder: accent,
    activeMatchColorOverviewRuler: accent,
  };
}

/**
 * xterm measures its cell width once, at `open()`, and never re-measures when
 * a web font arrives. A bundled face downloads only when text first asks for
 * it, so without this the terminal could open on the fallback's metrics and
 * draw Geist Mono glyphs into Menlo-sized cells. Loads the regular and bold
 * faces xterm draws with; a failed load leaves xterm on the fallback, as
 * before, rather than blocking the terminal.
 */
function loadTerminalFonts(family: string): Promise<unknown> {
  const fonts = (document as Document & { fonts?: FontFaceSet }).fonts;
  if (!family || !fonts?.load) return Promise.resolve();
  return Promise.all([
    fonts.load(`12px ${family}`),
    fonts.load(`bold 12px ${family}`),
  ]).catch(() => undefined);
}

function clampTerminalHeight(value: number): number {
  if (!Number.isFinite(value)) {
    return 260;
  }
  const viewportMax =
    typeof window === "undefined"
      ? TERMINAL_MAX_HEIGHT
      : Math.max(TERMINAL_MIN_HEIGHT, Math.floor(window.innerHeight * 0.68));
  return Math.min(
    Math.min(TERMINAL_MAX_HEIGHT, viewportMax),
    Math.max(TERMINAL_MIN_HEIGHT, Math.round(value)),
  );
}

function isReplayGeneratedTerminalReply(data: string): boolean {
  return REPLAY_GENERATED_TERMINAL_REPLY_PATTERN.test(data);
}

const replayGeneratedTerminalReplyToken =
  "(?:\\x1b\\[(?:\\?[0-9;]*|>[0-9;]*|[0-9;]*)c)" +
  "|(?:\\x1b\\[0n)" +
  "|(?:\\x1b\\[\\??[0-9]+;[0-9]+R)" +
  "|(?:\\x1b\\[\\??[0-9;]+;[0-9]+\\$y)" +
  "|(?:\\x1b\\](?:1[012]|4;[0-9]+);rgb:[0-9a-fA-F]{1,4}/[0-9a-fA-F]{1,4}/[0-9a-fA-F]{1,4}(?:\\x07|\\x1b\\\\))";

const REPLAY_GENERATED_TERMINAL_REPLY_PATTERN = new RegExp(
  `^(?:${replayGeneratedTerminalReplyToken})+$`,
);
