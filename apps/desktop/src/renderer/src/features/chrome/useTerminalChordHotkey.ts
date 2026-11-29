import { useEffect, useRef } from "react";
import { matchTerminalChord } from "../../lib/keyboard-accel";

/**
 * Binds the window listener for Toggle Terminal. Call it once, from the
 * thread view that owns the integrated terminal; pass `undefined` while no
 * terminal can open, and the chord falls through.
 *
 * It listens in the capture phase: inside the terminal, xterm would
 * otherwise take the keystroke as input before it reached the window.
 */
export function useTerminalChordHotkey(onToggle: (() => void) | undefined): void {
  const onToggleRef = useRef(onToggle);
  useEffect(() => {
    onToggleRef.current = onToggle;
  });

  useEffect(() => {
    const handler = (event: KeyboardEvent): void => {
      const toggle = onToggleRef.current;
      if (!toggle || event.isComposing || !matchTerminalChord(event)) return;
      event.preventDefault();
      event.stopPropagation();
      // Held down, the chord would flicker the panel open and shut.
      if (event.repeat) return;
      toggle();
    };
    window.addEventListener("keydown", handler, true);
    return () => {
      window.removeEventListener("keydown", handler, true);
    };
  }, []);
}
