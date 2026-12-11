import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent, MouseEvent, PointerEvent, RefObject } from "react";
import { createPortal } from "react-dom";
import { IntegratedTerminal } from "./IntegratedTerminal";
import { InstanceChip } from "../federation/InstanceGlyph";
import { copyText } from "../../lib/copy-text";
import { tildifyPath } from "../../lib/tildify-path";
import type { DesktopApi } from "../../lib/desktop-api";
import type {
  DesktopTerminalDock,
  MarkdownFileViewerContext,
} from "@pwragent/shared/contracts/settings";
import { useDismissOnOutsidePointer } from "../../lib/useDismissOnOutsidePointer";
import { useMenuNavigation } from "../../lib/useMenuNavigation";
import { useViewportTooltip } from "../../lib/useViewportTooltip";
import type { IntegratedTerminalPane, IntegratedTerminalsController } from "../../lib/useIntegratedTerminals";
import {
  BOTTOM_TERMINAL_PLACEMENT,
  clampTerminalSideWidth,
  TERMINAL_SIDE_MAX_WIDTH,
  TERMINAL_SIDE_MIN_WIDTH,
  type TerminalPlacement,
} from "./terminal-dock";

type TerminalState = "starting" | "running" | "unseen" | "exited" | "failed" | "saved";

function terminalState(pane: IntegratedTerminalPane, unseen: boolean): TerminalState {
  if (pane.pending) return "starting";
  if (pane.status === "restored") return "saved";
  if (pane.status === "exited") return pane.exitCode ? "failed" : "exited";
  return unseen ? "unseen" : "running";
}

const STATE_WORD: Record<TerminalState, string> = {
  starting: "Starting",
  running: "Running",
  unseen: "Running, new output",
  exited: "Exited",
  failed: "Exited",
  saved: "Saved history",
};

/** The row's second line: where a live shell runs, or how it ended. */
function terminalDetail(pane: IntegratedTerminalPane, state: TerminalState): string {
  if (state === "starting") return "Starting…";
  if (state === "failed") return `Exited · code ${pane.exitCode}`;
  if (state === "saved") return "Resumes when opened";
  if (state === "exited") return STATE_WORD[state];
  return pane.cwd ? tildifyPath(pane.cwd) : STATE_WORD[state];
}

/** What a strip tile can fit: the first character, plus a trailing number
 * ("zsh 2" draws "z2"). */
function terminalMonogram(label: string): string {
  const number = /\s(\d+)$/.exec(label)?.[1] ?? "";
  return `${[...label.trim()][0] ?? "?"}${number}`;
}

function terminalLabel(pane: IntegratedTerminalPane, ordinal: number): string {
  if (pane.name) return pane.name;
  const base = pane.shell?.split(/[/\\]/).pop()?.replace(/\.exe$/i, "") || "Terminal";
  return ordinal > 1 ? `${base} ${ordinal}` : base;
}

/** A default name keeps its number for the terminal's life ("zsh", "zsh 2",
 * ...). A number frees only when its own terminal closes or is named, so
 * closing a sibling never renames a running shell. */
function useStableOrdinals(panes: IntegratedTerminalPane[]): ReadonlyMap<string, number> {
  const ordinalsRef = useRef(new Map<string, number>());
  const ordinals = ordinalsRef.current;
  const present = new Set(panes.filter((pane) => !pane.name).map((pane) => pane.sessionId));
  for (const sessionId of [...ordinals.keys()]) {
    if (!present.has(sessionId)) ordinals.delete(sessionId);
  }
  for (const pane of panes) {
    if (pane.name || ordinals.has(pane.sessionId)) continue;
    const used = new Set(ordinals.values());
    let next = 1;
    while (used.has(next)) next += 1;
    ordinals.set(pane.sessionId, next);
  }
  return ordinals;
}

const ICON_PROPS = {
  viewBox: "0 0 16 16",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.5,
  strokeLinecap: "round",
  strokeLinejoin: "round",
  "aria-hidden": true,
} as const;

/** Hover intent for the rail: open after a short dwell so a pointer passing
 * through to the terminal's scrollbar does not flash it, close after a short
 * grace so a diagonal move toward a name does not drop it. */
const RAIL_OPEN_DELAY_MS = 120;
const RAIL_CLOSE_DELAY_MS = 180;

/** The dock button: where a press moves the terminal, and what it says. A
 *  right terminal the window is too narrow for shows at the bottom with the
 *  Right glyph marked, and a press keeps it at the bottom. */
function dockAction(placement: TerminalPlacement): { target: DesktopTerminalDock; text: string; label: string; glyph: DesktopTerminalDock } {
  if (placement.fellBack) {
    return {
      target: "bottom",
      text: "Too narrow for right",
      label: "Docked at the bottom: the window is too narrow for a right terminal. Keep it at the bottom",
      glyph: "right",
    };
  }
  return placement.dock === "right"
    ? { target: "bottom", text: "Dock at bottom", label: "Dock terminal at the bottom", glyph: "bottom" }
    : { target: "right", text: "Dock at right", label: "Dock terminal at the right", glyph: "right" };
}

export function ThreadTerminalPanel({ desktopApi, disconnected = false, fileViewerContext, onAttachSnippet, onDockChange, placement = BOTTOM_TERMINAL_PLACEMENT, terminals, threadKey, panes, visible }: {
  desktopApi?: DesktopApi;
  disconnected?: boolean;
  fileViewerContext?: MarkdownFileViewerContext;
  onAttachSnippet?: (snippet: string) => void;
  /** Changes the Terminal position setting; without it the strip has no
   *  dock button. */
  onDockChange?: (dock: DesktopTerminalDock) => void;
  /** Where the panel shows: under the composer, or beside the chat. */
  placement?: TerminalPlacement;
  terminals: IntegratedTerminalsController;
  threadKey: string;
  panes: IntegratedTerminalPane[];
  visible: boolean;
}) {
  const height = terminals.heightByThread[threadKey] ?? 260;
  const side = placement.dock === "right";
  const rememberedWidth = terminals.widthByThread[threadKey];
  const selected = panes.find((pane) => pane.sessionId === terminals.selectedByThread[threadKey]) ?? panes[0];
  const selectedId = selected?.sessionId;
  const remote = panes[0]?.remote;
  const ordinals = useStableOrdinals(panes);
  const [editing, setEditing] = useState<string>();
  const [name, setName] = useState("");
  const [hot, setHot] = useState<string>();
  const [unseen, setUnseen] = useState<ReadonlySet<string>>(() => new Set());
  const [focusRequest, setFocusRequest] = useState<{ sessionId: string; count: number }>();
  /** Restarts per terminal. Each one remounts that pane asking main to start a
   *  shell under the same id, below the saved history. */
  const [restarts, setRestarts] = useState<Readonly<Record<string, number>>>({});
  const [hovered, setHovered] = useState(false);
  const [focusWithin, setFocusWithin] = useState(false);
  const [menu, setMenu] = useState<{ sessionId: string; x: number; y: number }>();
  const menuRef = useRef<HTMLDivElement>(null);
  const menuTriggerRef = useRef<HTMLElement | null>(null);
  const pointerFocusRef = useRef(false);
  const hoverTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const listRef = useRef<HTMLDivElement>(null);
  const railRef = useRef<HTMLDivElement>(null);
  const sectionRef = useRef<HTMLElement>(null);
  // Rail tooltips open to the left of the rail so hovering or focusing a row
  // close button or New terminal never covers the TERMINALS header or tab labels.
  const getRailTooltipAnchorRect = useCallback((target: HTMLElement) => {
    const button = target.getBoundingClientRect();
    const rail = railRef.current?.getBoundingClientRect();
    if (!rail || rail.width === 0) return button;
    return { top: button.top, bottom: button.bottom, left: rail.left, right: rail.right };
  }, []);
  const getRailTooltipHorizontalBounds = useCallback(() => {
    const rail = railRef.current?.getBoundingClientRect();
    if (!rail || rail.left <= 0) return undefined;
    return { left: 12, right: rail.left };
  }, []);
  const railTooltip = useViewportTooltip({
    className: "viewport-tooltip",
    placement: "beside",
    getAnchorRect: getRailTooltipAnchorRect,
    getHorizontalBounds: getRailTooltipHorizontalBounds,
  });
  /** What the panel paints along its grip's axis: the height at the bottom
   *  (a short window can hold it below `height`), the width at the right (a
   *  narrow one can hold it below the remembered width). Only that axis, so a
   *  resize across it (a bottom panel widening with the window) re-renders
   *  nothing. */
  const [painted, setPainted] = useState<number>();
  useEffect(() => {
    const section = sectionRef.current;
    if (!visible || !section || typeof ResizeObserver === "undefined") return;
    // An unchanged size sets nothing: even a same-value update can cost the
    // panel a render before React bails out.
    let last: number | undefined;
    const measure = () => {
      const box = section.getBoundingClientRect();
      const next = Math.round(side ? box.width : box.height);
      if (next === last) return;
      last = next;
      setPainted(next);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(section);
    measure();
    return () => observer.disconnect();
  }, [visible, side]);
  const cancelRenameRef = useRef(false);
  const menuIndex = menu ? panes.findIndex((pane) => pane.sessionId === menu.sessionId) : -1;
  // The menu's terminal can go away under it (closed elsewhere, or a remote
  // owner reaped it). Drop the menu too, or it would hold the rail open and
  // keep a dismissable layer registered with nothing on screen.
  useEffect(() => {
    if (menu && menuIndex < 0) setMenu(undefined);
  }, [menu, menuIndex]);
  const menuOpen = visible && menuIndex >= 0;
  const open = hovered || focusWithin || editing !== undefined || menuOpen;
  const closeMenu = useCallback(() => setMenu(undefined), []);
  useMenuNavigation({ open: menuOpen, menuRef, triggerRef: menuTriggerRef, onClose: closeMenu });
  useDismissOnOutsidePointer(menuOpen, menuRef, closeMenu);
  // Keep the menu on screen: it opens to the left of the pointer (the rail
  // sits at the right edge) and moves up when it would run off the bottom.
  useLayoutEffect(() => {
    const element = menuRef.current;
    if (!menu || !element) return;
    const overflow = element.getBoundingClientRect().bottom - window.innerHeight + 8;
    element.style.top = `${overflow > 0 ? menu.y - overflow : menu.y}px`;
  }, [menu, menuOpen]);

  useEffect(() => () => clearTimeout(hoverTimer.current), []);

  useEffect(() => {
    if (visible) return;
    clearTimeout(hoverTimer.current);
    pointerFocusRef.current = false;
    railTooltip.hide();
    setMenu(undefined);
    setEditing(undefined);
    setHot(undefined);
    setHovered(false);
    setFocusWithin(false);
    setFocusRequest(undefined);
  }, [railTooltip.hide, visible]);

  useEffect(() => {
    if (!open) railTooltip.hide();
  }, [open, railTooltip.hide]);

  useEffect(() => {
    const sessionIds = new Set(panes.map((pane) => pane.sessionId));
    setUnseen((current) => {
      const remaining = [...current].filter((id) => sessionIds.has(id));
      return remaining.length === current.size ? current : new Set(remaining);
    });
    setRestarts((current) => {
      const remaining = Object.entries(current).filter(([id]) => sessionIds.has(id));
      return remaining.length === Object.keys(current).length ? current : Object.fromEntries(remaining);
    });
  }, [panes]);

  useEffect(() => {
    if (!visible || !selectedId) return;
    setUnseen((current) => {
      if (!current.has(selectedId)) return current;
      const next = new Set(current);
      next.delete(selectedId);
      return next;
    });
  }, [visible, selectedId]);

  // Saved history comes back as a working shell the first time it is shown,
  // not as a dead screen with a button. Lazy, so a relaunch does not start a
  // login shell for every terminal of every thread at once.
  const selectedStatus = selected?.status;
  useEffect(() => {
    if (!visible || disconnected || !selectedId || selectedStatus !== "restored") return;
    setRestarts((current) => current[selectedId] ? current : { ...current, [selectedId]: 1 });
  }, [visible, disconnected, selectedId, selectedStatus]);

  const hover = (next: boolean) => {
    clearTimeout(hoverTimer.current);
    hoverTimer.current = setTimeout(() => setHovered(next), next ? RAIL_OPEN_DELAY_MS : RAIL_CLOSE_DELAY_MS);
  };
  const restart = (pane: IntegratedTerminalPane) => {
    setRestarts((current) => ({ ...current, [pane.sessionId]: (current[pane.sessionId] ?? 0) + 1 }));
    setFocusRequest((current) => ({ sessionId: pane.sessionId, count: (current?.count ?? 0) + 1 }));
  };
  const openMenu = (event: MouseEvent<HTMLButtonElement>, pane: IntegratedTerminalPane) => {
    event.preventDefault();
    menuTriggerRef.current = event.currentTarget;
    // The Menu key and Shift+F10 report no pointer position: anchor to the tab.
    const rect = event.currentTarget.getBoundingClientRect();
    const fromKeyboard = event.clientX === 0 && event.clientY === 0;
    setMenu({
      sessionId: pane.sessionId,
      x: fromKeyboard ? rect.right : event.clientX,
      y: fromKeyboard ? rect.bottom : event.clientY,
    });
  };
  const markUnseen = (sessionId: string) => setUnseen((current) =>
    current.has(sessionId) ? current : new Set(current).add(sessionId));
  const focusTab = (index: number) =>
    listRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[index]?.focus();
  const changeHeight = (value: number) => terminals.setHeight(threadKey, Math.max(140, Math.min(560, value)));
  /** In a short window the panel paints shorter than its remembered height.
   *  Resizing starts from what is on screen, or a drag down would move
   *  nothing until it had covered the difference. */
  const paintedHeight = (grip: HTMLElement) =>
    Math.round(grip.parentElement?.getBoundingClientRect().height ?? height);
  /** Shrinking goes from the painted height. Growing never drops below the
   *  remembered height: the panel cannot paint taller in this window, and
   *  pressing the grip or asking it to grow must not forget that height. */
  const resizeFrom = (painted: number, delta: number) => {
    const next = painted + delta;
    changeHeight(delta >= 0 ? Math.max(next, height) : next);
  };
  /** The right terminal's grip, on the same model: shrinking goes from the
   *  painted width (a narrow window paints it below the remembered width),
   *  growing never forgets the remembered width. A thread with no remembered
   *  width takes the painted one as its first. */
  const paintedWidth = (grip: HTMLElement) =>
    Math.round(grip.parentElement?.getBoundingClientRect().width ?? rememberedWidth ?? TERMINAL_SIDE_MIN_WIDTH);
  const resizeWidthFrom = (painted: number, delta: number) => {
    const next = painted + delta;
    terminals.setWidth(threadKey, clampTerminalSideWidth(
      delta >= 0 ? Math.max(next, rememberedWidth ?? next) : next,
    ));
  };
  const maximized = Boolean(terminals.maximizedByThread[threadKey]);
  const toggleMaximized = () => terminals.setMaximized(threadKey, !maximized);
  const resize = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    // A bottom terminal grows upward, a right one leftward.
    const start = side ? event.clientX : event.clientY;
    const target = event.currentTarget;
    const startSize = side ? paintedWidth(target) : paintedHeight(target);
    // Dragging a maximized terminal gives the column back and sizes from
    // where it is. Only on movement: a double-click's presses must not.
    let restored = !maximized;
    const move = (next: globalThis.PointerEvent) => {
      const position = side ? next.clientX : next.clientY;
      if (!restored && position !== start) {
        restored = true;
        terminals.setMaximized(threadKey, false);
      }
      if (side) resizeWidthFrom(startSize, start - position);
      else resizeFrom(startSize, start - position);
    };
    const end = () => {
      target.removeEventListener("pointermove", move);
      target.removeEventListener("lostpointercapture", end);
    };
    target.addEventListener("pointermove", move);
    target.addEventListener("lostpointercapture", end, { once: true });
  };
  const navigate = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const next = event.key === "ArrowDown" ? (index + 1) % panes.length
      : event.key === "ArrowUp" ? (index + panes.length - 1) % panes.length
      : event.key === "Home" ? 0 : event.key === "End" ? panes.length - 1 : -1;
    if (next < 0) return;
    event.preventDefault();
    const pane = panes[next]!;
    terminals.selectTerminal(threadKey, pane.sessionId);
    focusTab(next);
  };
  /** A click on a tab means "take me to that shell": select it and put the
   *  keyboard in it. Arrow keys still move through the list without leaving. */
  const openTerminal = (pane: IntegratedTerminalPane) => {
    terminals.selectTerminal(threadKey, pane.sessionId);
    setFocusRequest((current) => ({ sessionId: pane.sessionId, count: (current?.count ?? 0) + 1 }));
  };
  const cycleTerminal = (delta: 1 | -1) => {
    if (panes.length <= 1) return;
    const currentIndex = Math.max(0, panes.findIndex((pane) => pane.sessionId === selectedId));
    const nextIndex = (currentIndex + delta + panes.length) % panes.length;
    openTerminal(panes[nextIndex]!);
  };
  const handlePanelKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (!visible || editing !== undefined) return;
    const primaryMod = event.metaKey || event.ctrlKey;
    if (event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
      if (event.key === "PageDown") {
        event.preventDefault();
        cycleTerminal(1);
        return;
      }
      if (event.key === "PageUp") {
        event.preventDefault();
        cycleTerminal(-1);
        return;
      }
    }
    if (!primaryMod || event.altKey || !event.shiftKey) return;
    if (event.key === "]" || event.key === "}" || event.code === "BracketRight") {
      event.preventDefault();
      cycleTerminal(1);
      return;
    }
    if (event.key === "[" || event.key === "{" || event.code === "BracketLeft") {
      event.preventDefault();
      cycleTerminal(-1);
      return;
    }
    if (event.key.toLowerCase() === "t" && !disconnected) {
      event.preventDefault();
      terminals.createTerminal(threadKey, selected?.cwd, selected?.remote);
    }
  };
  const startRename = (pane: IntegratedTerminalPane, label: string) => {
    cancelRenameRef.current = false;
    setEditing(pane.sessionId);
    setName(label);
  };
  const finishRename = (save: boolean) => {
    if (!editing) return;
    // The input unmounts next; a blur it raises on the way out must not save again.
    cancelRenameRef.current = true;
    const index = panes.findIndex((pane) => pane.sessionId === editing);
    if (save && name.trim()) terminals.renameTerminal(editing, name.trim());
    setEditing(undefined);
    requestAnimationFrame(() => focusTab(index));
  };
  const labels = panes.map((pane) => terminalLabel(pane, ordinals.get(pane.sessionId) ?? 1));
  const states = panes.map((pane) => terminalState(pane, unseen.has(pane.sessionId)));
  const editingIndex = panes.findIndex((pane) => pane.sessionId === editing);
  const dock = onDockChange ? dockAction(placement) : undefined;

  return (
    <section ref={sectionRef} className="thread-terminal-panel" aria-label="Thread terminals" hidden={!visible}
      style={{ "--integrated-terminal-height": `${height}px` } as CSSProperties}
      onKeyDown={handlePanelKeyDown}>
      {side ? (
        <div className="integrated-terminal__resize-handle is-vertical" role="separator" tabIndex={0}
          aria-label={maximized ? "Resize terminal, maximized" : "Resize terminal"} aria-orientation="vertical"
          aria-valuemin={TERMINAL_SIDE_MIN_WIDTH} aria-valuemax={TERMINAL_SIDE_MAX_WIDTH}
          aria-valuenow={clampTerminalSideWidth(Math.min(
            painted ?? rememberedWidth ?? TERMINAL_SIDE_MIN_WIDTH,
            rememberedWidth ?? Number.POSITIVE_INFINITY,
          ))}
          onPointerDown={resize} onDoubleClick={toggleMaximized} onKeyDown={(event) => {
            if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
              event.preventDefault();
              if (maximized) terminals.setMaximized(threadKey, false);
              resizeWidthFrom(paintedWidth(event.currentTarget), event.key === "ArrowLeft" ? 16 : -16);
            }
            if (event.key === "Enter") { event.preventDefault(); toggleMaximized(); }
          }} />
      ) : (
        <div className="integrated-terminal__resize-handle" role="separator" tabIndex={0}
          aria-label={maximized ? "Resize terminal, maximized" : "Resize terminal"} aria-orientation="horizontal" aria-valuemin={140} aria-valuemax={560} aria-valuenow={Math.min(height, painted ?? height)}
          onPointerDown={resize} onDoubleClick={toggleMaximized} onKeyDown={(event) => {
            if (event.key === "ArrowUp" || event.key === "ArrowDown") {
              event.preventDefault();
              if (maximized) terminals.setMaximized(threadKey, false);
              resizeFrom(paintedHeight(event.currentTarget), event.key === "ArrowUp" ? 16 : -16);
            }
            if (event.key === "Enter") { event.preventDefault(); toggleMaximized(); }
          }} />
      )}
      <div className="thread-terminal-panel__body">
        <div className="thread-terminal-panel__screens">
          {panes.map((pane, index) => {
            const state = states[index]!;
            const ended = state === "exited" || state === "failed";
            const restartCount = restarts[pane.sessionId] ?? 0;
            return (
              <div key={pane.sessionId} role="tabpanel" id={`terminal-panel-${pane.sessionId}`}
                aria-labelledby={`terminal-tab-${pane.sessionId}`} hidden={pane !== selected}>
                <IntegratedTerminal key={restartCount} desktopApi={desktopApi} fileViewerContext={fileViewerContext} threadKey={threadKey} sessionId={pane.sessionId}
                  attachOnly={!pane.pending} newSession={pane.newSession} cwd={pane.cwd} remote={pane.remote} height={height} chrome="hosted"
                  resume={restartCount > 0} disconnected={disconnected}
                  visible={visible && pane === selected} onClose={() => terminals.closeTerminal(pane)}
                  onExit={() => terminals.handleExit(threadKey)} onHiddenOutput={() => markUnseen(pane.sessionId)}
                  focusRequest={focusRequest?.sessionId === pane.sessionId ? focusRequest.count : undefined}
                  pendingCommand={terminals.pendingCommandBySession[pane.sessionId]}
                  onPendingCommandConsumed={(commandId) => terminals.consumePendingCommand(pane.sessionId, commandId)}
                  label={labels[index]}
                  onAttachSnippet={onAttachSnippet} />
                {ended ? (
                  <div className="thread-terminal-panel__ended">
                    <span className={`thread-terminal-panel__dot is-${state}`} aria-hidden="true" />
                    <span className="thread-terminal-panel__ended-text">
                      <b>{state === "failed" ? `Exited with code ${pane.exitCode}` : "Shell exited"}</b>
                    </span>
                    <button type="button" className="thread-terminal-panel__new-here" disabled={disconnected} onClick={() => restart(pane)}>
                      <svg {...ICON_PROPS}><path d="M3.5 8a4.5 4.5 0 1 0 1.4-3.3M3.5 3v2.4h2.4" /></svg>
                      Restart shell
                    </button>
                    <button type="button" className="thread-terminal-panel__end-close"
                      onClick={() => terminals.closeTerminal(pane)}>
                      Close
                    </button>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
        {/* The aside holds the strip's 40px in the layout. The rail inside it
            flies out over the terminal, so the shell never reflows. */}
        <aside className="thread-terminal-panel__sidebar" aria-label="Terminal sessions">
          <div ref={railRef} className={open ? "thread-terminal-panel__rail is-open" : "thread-terminal-panel__rail"}
            onPointerEnter={() => hover(true)} onPointerLeave={() => hover(false)}
            onPointerDown={() => { pointerFocusRef.current = true; }}
            onPointerUp={() => { pointerFocusRef.current = false; }}
            onFocus={() => {
              // Only keyboard focus opens the rail. A click focuses its tab on
              // mousedown, and opening then would slide the rail out under a
              // pointer that has not let go yet. Hover opens it for pointers.
              if (pointerFocusRef.current) return;
              setFocusWithin(true);
            }}
            onBlur={(event) => {
              if (!railRef.current?.contains(event.relatedTarget as Node | null)) setFocusWithin(false);
            }}>
            <div className="thread-terminal-panel__actions">
              <span className="thread-terminal-panel__heading">
                <span className="thread-terminal-panel__eyebrow">Terminals</span>
                {panes.length > 1 ? <span className="thread-terminal-panel__count" aria-hidden="true">{panes.length}</span> : null}
                {remote ? (
                  <InstanceChip icon={remote.celestialIcon} instanceId={remote.instanceId} label={remote.instanceLabel} />
                ) : null}
              </span>
              <button type="button" aria-label="New terminal" disabled={disconnected}
                onMouseEnter={(event) => railTooltip.show(event.currentTarget, "New terminal")}
                onMouseLeave={railTooltip.hide}
                onFocus={(event) => railTooltip.show(event.currentTarget, "New terminal")}
                onBlur={railTooltip.hide}
                onClick={() => {
                  railTooltip.hide();
                  terminals.createTerminal(threadKey, selected?.cwd, selected?.remote);
                }}>
                <svg {...ICON_PROPS}><path d="M8 3v10M3 8h10" /></svg>
              </button>
            </div>
            <div className="thread-terminal-panel__list">
              <div ref={listRef} role="tablist" aria-label="Terminals" aria-orientation="vertical">
                {panes.map((pane, index) => {
                  const label = labels[index]!;
                  const state = states[index]!;
                  const detail = terminalDetail(pane, state);
                  return (
                    <button className="thread-terminal-panel__row" key={pane.sessionId} type="button" role="tab" id={`terminal-tab-${pane.sessionId}`}
                      aria-controls={`terminal-panel-${pane.sessionId}`} aria-selected={pane === selected}
                      tabIndex={pane === selected ? 0 : -1}
                      onClick={() => openTerminal(pane)}
                      onPointerEnter={() => setHot(pane.sessionId)} onPointerLeave={() => setHot(undefined)}
                      onFocus={() => setHot(pane.sessionId)} onBlur={() => setHot(undefined)}
                      onKeyDown={(event) => {
                        navigate(event, index);
                        if (event.key === "F2") { event.preventDefault(); startRename(pane, label); }
                        if (event.key === "Delete") { event.preventDefault(); terminals.closeTerminal(pane); }
                      }} onDoubleClick={() => startRename(pane, label)}
                      onContextMenu={(event) => openMenu(event, pane)}>
                      <span className="thread-terminal-panel__text">
                        <span className="thread-terminal-panel__name">{label}</span>
                        <small className={state === "failed" ? "is-failed" : undefined}>{detail}</small>
                        {detail !== STATE_WORD[state] && state !== "starting"
                          ? <span className="thread-terminal-panel__state">, {STATE_WORD[state]}</span>
                          : null}
                      </span>
                      <span className="thread-terminal-panel__tile" aria-hidden="true">
                        {terminalMonogram(label)}
                        <span className={`thread-terminal-panel__dot is-${state}`} />
                      </span>
                    </button>
                  );
                })}
              </div>
              <div className="thread-terminal-panel__close-list">
                {panes.map((pane, index) => {
                  const closeLabel = `Close ${labels[index]}`;
                  return (
                    <button key={pane.sessionId} type="button"
                      className={`thread-terminal-panel__close${pane === selected || hot === pane.sessionId ? " is-shown" : ""}`}
                      aria-label={closeLabel}
                      tabIndex={open ? 0 : -1}
                      onPointerEnter={() => setHot(pane.sessionId)}
                      onPointerLeave={() => setHot(undefined)}
                      onMouseEnter={(event) => {
                        if (open) railTooltip.show(event.currentTarget, closeLabel);
                      }}
                      onMouseLeave={railTooltip.hide}
                      onFocus={(event) => {
                        setHot(pane.sessionId);
                        railTooltip.show(event.currentTarget, closeLabel);
                      }}
                      onBlur={() => {
                        setHot(undefined);
                        railTooltip.hide();
                      }}
                      onClick={() => {
                        railTooltip.hide();
                        terminals.closeTerminal(pane);
                      }}>
                      <svg {...ICON_PROPS}><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" /></svg>
                    </button>
                  );
                })}
              </div>
              {editing && editingIndex >= 0 ? (
                <form className="thread-terminal-panel__rename" style={{ "--row-index": editingIndex } as CSSProperties}
                  onSubmit={(event) => { event.preventDefault(); finishRename(true); }}>
                  <input aria-label="Terminal name" autoFocus value={name} maxLength={80}
                    onFocus={(event) => event.currentTarget.select()}
                    onChange={(event) => setName(event.target.value)}
                    onBlur={() => { if (!cancelRenameRef.current) finishRename(true); }}
                    onKeyDown={(event) => {
                      if (event.key === "Escape") {
                        event.preventDefault();
                        finishRename(false);
                      }
                    }} />
                </form>
              ) : null}
            </div>
            {onDockChange && dock ? (
              <button type="button" className={`thread-terminal-panel__dock${placement.fellBack ? " is-fell-back" : ""}`}
                aria-label={dock.label}
                onMouseEnter={(event) => railTooltip.show(event.currentTarget, dock.label)}
                onMouseLeave={railTooltip.hide}
                onFocus={(event) => railTooltip.show(event.currentTarget, dock.label)}
                onBlur={railTooltip.hide}
                onClick={() => {
                  railTooltip.hide();
                  onDockChange(dock.target);
                }}>
                <span className="thread-terminal-panel__dock-text" aria-hidden="true">{dock.text}</span>
                <span className="thread-terminal-panel__tile" aria-hidden="true">
                  <svg {...ICON_PROPS}>
                    <rect x="2.5" y="3" width="11" height="10" rx="1.5" />
                    {dock.glyph === "right" ? <path d="M9.5 3v10" /> : <path d="M2.5 9.5h11" />}
                  </svg>
                  {placement.fellBack ? <span className="thread-terminal-panel__dot is-fell-back" /> : null}
                </span>
              </button>
            ) : null}
          </div>
        </aside>
      </div>
      {railTooltip.tooltipNode}
      {menu && menuOpen ? createPortal(<TerminalMenu
        menuRef={menuRef}
        menu={menu}
        pane={panes[menuIndex]!}
        label={labels[menuIndex]!}
        state={states[menuIndex]!}
        disconnected={disconnected}
        onClose={closeMenu}
        onRename={(pane, label) => startRename(pane, label)}
        onCopyPath={(pane) => { if (pane.cwd) void copyText(pane.cwd, desktopApi); }}
        onNewHere={(pane) => terminals.createTerminal(threadKey, pane.cwd, pane.remote)}
        onRestart={restart}
        onCloseTerminal={(pane) => terminals.closeTerminal(pane)}
      />, document.body) : null}
    </section>
  );
}

function TerminalMenu({ menuRef, menu, pane, label, state, disconnected, onClose, onRename, onCopyPath, onNewHere, onRestart, onCloseTerminal }: {
  menuRef: RefObject<HTMLDivElement | null>;
  menu: { x: number; y: number };
  pane: IntegratedTerminalPane;
  label: string;
  state: TerminalState;
  disconnected: boolean;
  onClose: () => void;
  onRename: (pane: IntegratedTerminalPane, label: string) => void;
  onCopyPath: (pane: IntegratedTerminalPane) => void;
  onNewHere: (pane: IntegratedTerminalPane) => void;
  onRestart: (pane: IntegratedTerminalPane) => void;
  onCloseTerminal: (pane: IntegratedTerminalPane) => void;
}) {
  const ended = state === "exited" || state === "failed" || state === "saved";
  const act = (run: () => void) => () => { onClose(); run(); };
  return (
    <div ref={menuRef} className="terminal-menu" role="menu" aria-label={`${label} terminal`} tabIndex={-1}
      style={{ left: menu.x, top: menu.y }}>
      <button type="button" role="menuitem" className="terminal-menu__item" onClick={act(() => onRename(pane, label))}>
        Rename<kbd>F2</kbd>
      </button>
      <button type="button" role="menuitem" className="terminal-menu__item" disabled={!pane.cwd}
        onClick={act(() => onCopyPath(pane))}>
        Copy path
      </button>
      <button type="button" role="menuitem" className="terminal-menu__item" disabled={disconnected} onClick={act(() => onNewHere(pane))}>
        New terminal here
      </button>
      {ended ? (
        <button type="button" role="menuitem" className="terminal-menu__item" disabled={disconnected} onClick={act(() => onRestart(pane))}>
          Restart shell
        </button>
      ) : null}
      <div className="terminal-menu__separator" role="separator" />
      <button type="button" role="menuitem" className="terminal-menu__item is-danger" onClick={act(() => onCloseTerminal(pane))}>
        Close terminal<kbd>Del</kbd>
      </button>
    </div>
  );
}
