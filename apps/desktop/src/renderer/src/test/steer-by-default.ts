import { act } from "@testing-library/react";
import { _resetKeybindingsStoreForTests } from "../lib/keybindings-store";

/** Settings → Keyboard → Steer by default, as the keybindings file holds it. */
export function setSteerByDefaultForTests(enabled: boolean): void {
  act(() => {
    _resetKeybindingsStoreForTests(enabled
      ? { overrides: {}, filePath: "/Users/operator/.pwragent/keybindings.toml", steerByDefault: true }
      : undefined);
  });
}
