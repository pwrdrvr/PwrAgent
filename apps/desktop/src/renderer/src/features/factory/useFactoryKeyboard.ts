import { useEffect, useRef } from "react";
import type { FactoryHomeView } from "./factory-view-preferences";

/**
 * Pure input guard for Factory keyboard triage.
 * Never intercepts shortcuts while the operator is typing in an input, textarea,
 * select, contenteditable element, combobox, or textbox.
 */
export function isFactoryKeyboardTypingTarget(target: EventTarget | null): boolean {
  if (!target || !(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.isContentEditable) return true;
  return Boolean(target.closest('[role="combobox"], [role="textbox"], [role="menu"], [role="listbox"]'));
}

export interface FactoryKeyboardHandlers {
  enabled: boolean;
  overlayOpen: boolean;
  scopeOpen: boolean;
  homeView: FactoryHomeView;
  canMergeAll: boolean;
  isArmedMerge: boolean;
  boardDrawerOpen: boolean;
  onStep: (delta: 1 | -1) => void;
  onSetHomeView: (view: FactoryHomeView) => void;
  onToggleBoardSubView: () => void;
  onToggleScope: () => void;
  onMergeKey: () => void;
  onMergeAll: () => void;
  onReviewKey: () => void;
  onFixOrFeedbackKey: () => void;
  onPrimaryEnter: () => void;
  onSnooze: () => void;
  onOpenThread: () => void;
  onOpenGithub: () => void;
  onCopyLink: () => void;
  onNewBrief: () => void;
  onOpenShortcuts: () => void;
  onDisarmMerge: () => void;
  onCloseBoardDrawer: () => void;
}

/**
 * Keyboard-first triage shortcuts for Factory v3 (`HANDOFF.md §7`).
 * Modals own Escape via `useModalDialog`; this listener yields whenever an overlay
 * is open or `event.defaultPrevented` is already set.
 */
export function useFactoryKeyboard(handlers: FactoryKeyboardHandlers): void {
  const ref = useRef(handlers);
  ref.current = handlers;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const h = ref.current;
      if (!h.enabled || event.defaultPrevented) return;
      if (event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
      if (isFactoryKeyboardTypingTarget(event.target)) return;
      // Modals (sheets & slide-overs) own keyboard handling while open.
      if (h.overlayOpen || document.querySelector('[role="dialog"][aria-modal="true"]')) return;

      const key = event.key;
      if (key === "Escape") {
        if (h.scopeOpen) return; // useMenuNavigation owns closing the scope menu.
        if (h.isArmedMerge) {
          event.preventDefault();
          h.onDisarmMerge();
          return;
        }
        if (h.homeView === "board" && h.boardDrawerOpen) {
          event.preventDefault();
          h.onCloseBoardDrawer();
        }
        return;
      }

      if (h.scopeOpen) return;

      if (h.homeView === "dreaming" && !["1", "2", "3", "4", "p", "?"].includes(key)) return;
      switch (key) {
        case "j":
        case "ArrowDown":
          if (h.homeView === "queue") {
            event.preventDefault();
            h.onStep(1);
          }
          return;
        case "k":
        case "ArrowUp":
          if (h.homeView === "queue") {
            event.preventDefault();
            h.onStep(-1);
          }
          return;
        case "1":
          event.preventDefault();
          h.onSetHomeView("queue");
          return;
        case "2":
          event.preventDefault();
          h.onSetHomeView("board");
          return;
        case "3":
          event.preventDefault();
          h.onSetHomeView("backlog");
          return;
        case "4":
          event.preventDefault();
          h.onSetHomeView("dreaming");
          return;
        case "t":
          if (h.homeView === "board") {
            event.preventDefault();
            h.onToggleBoardSubView();
          }
          return;
        case "p":
          event.preventDefault();
          h.onToggleScope();
          return;
        case "m":
          event.preventDefault();
          h.onMergeKey();
          return;
        case "M":
          if (h.homeView === "queue" && h.canMergeAll) {
            event.preventDefault();
            h.onMergeAll();
          }
          return;
        case "r":
          event.preventDefault();
          h.onReviewKey();
          return;
        case "f":
          event.preventDefault();
          h.onFixOrFeedbackKey();
          return;
        case "Enter":
          // Let focused buttons/links handle their own Enter click unless armed merge.
          if (h.isArmedMerge) {
            event.preventDefault();
            h.onMergeKey();
            return;
          }
          if (event.target instanceof HTMLElement && event.target.closest("button, a[href], summary")) {
            return;
          }
          event.preventDefault();
          h.onPrimaryEnter();
          return;
        case "s":
          event.preventDefault();
          h.onSnooze();
          return;
        case "o":
          event.preventDefault();
          h.onOpenThread();
          return;
        case "g":
          event.preventDefault();
          h.onOpenGithub();
          return;
        case "c":
          event.preventDefault();
          h.onCopyLink();
          return;
        case "n":
          event.preventDefault();
          h.onNewBrief();
          return;
        case "?":
          event.preventDefault();
          h.onOpenShortcuts();
          return;
        default:
          return;
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
}
