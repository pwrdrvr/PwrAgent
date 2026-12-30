import headless from "@xterm/headless";
import * as unicode11 from "@xterm/addon-unicode11";
import type { ITerminalAddon } from "@xterm/headless";
import { clampTerminalColumns, clampTerminalRows } from "./pty-resize";

/** Owner snapshots and a viewer must agree on cell and cursor positions.
 * Do not connect onData to the shell. Parsing a snapshot can generate input. */
export function terminalParser(columns: number, rows: number, addon?: ITerminalAddon) {
  const terminal = new headless.Terminal({
    cols: clampTerminalColumns(columns),
    rows: clampTerminalRows(rows),
    scrollback: 2_000,
    allowProposedApi: true,
  });
  if (addon) terminal.loadAddon(addon);
  // Browser bundling selects the addon's ESM build. The externalized
  // owner loads its CommonJS build through a default export.
  const addonModule: typeof unicode11 & { default?: typeof unicode11 } = unicode11;
  const { Unicode11Addon } = addonModule.default ?? addonModule;
  terminal.loadAddon(new Unicode11Addon());
  terminal.unicode.activeVersion = "11";
  return terminal;
}

export type TerminalParser = ReturnType<typeof terminalParser>;
