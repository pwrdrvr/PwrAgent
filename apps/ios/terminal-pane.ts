import { clampTerminalColumns, clampTerminalRows } from "../../packages/federation/src/pty-resize";
import { terminalParser, type TerminalParser } from "../../packages/federation/src/terminal-parser";
import type { QueryResult } from "../../packages/federation/src/pwf3-client/operations";
import type { TerminalHandle } from "../../packages/federation/src/pwf3-client/terminal-streams";

const palette = [
  "#181818", "#ee7774", "#90cf91", "#e7c268", "#81acf1", "#d799da", "#72cacf", "#d7d3cf",
  "#848484", "#ffa09b", "#ace5af", "#ffe491", "#a0c4ff", "#ebacee", "#9de5e9", "#ffffff",
];
function ansi(value: number, rgb: boolean) {
  if (rgb) return "#" + value.toString(16).padStart(6, "0");
  if (value < 16) return palette[value]!;
  if (value >= 232) {
    const v = 8 + 10 * (value - 232);
    return "rgb(" + [v, v, v].join() + ")";
  }
  const color = value - 16;
  const byte = (n: number) => n ? 55 + 40 * n : 0;
  return "rgb(" + [Math.floor(color / 36), Math.floor(color / 6) % 6, color % 6].map(byte).join() + ")";
}

function bounds(view: HTMLElement, ruler: HTMLElement) {
  const cell = ruler.getBoundingClientRect();
  const width = cell.width / 10 || 8, height = cell.height || 18;
  return {
    columns: clampTerminalColumns(Math.floor(view.clientWidth / width) || 80),
    rows: clampTerminalRows(Math.floor(view.clientHeight / height) || 24),
    width, height,
  };
}

type Run = { fg: string; bg: string; style: string; text: string; cells: number };

/** Work is bounded by visible cells, regardless of scrollback length. OSC
 * links, window titles and response sequences never become actions. */
function row(parser: TerminalParser, index: number, cursor: number) {
  const line = parser.buffer.active.getLine(index);
  const runs: Run[] = [];
  for (let x = 0; line && x < parser.cols; x++) {
    const cell = line.getCell(x);
    if (!cell || !cell.getWidth()) continue;
    const width = cell.getWidth();
    const caret = cursor >= x && cursor < x + width;
    let fg = cell.isFgDefault() ? "" : ansi(cell.getFgColor(), cell.isFgRGB());
    let bg = cell.isBgDefault() ? "" : ansi(cell.getBgColor(), cell.isBgRGB());
    if (cell.isInverse()) [fg, bg] = [bg || "#000", fg || "#f7f3eb"];
    const style = (cell.isBold() ? "bold " : "") + (cell.isItalic() ? "italic " : "")
      + (cell.isUnderline() ? "underline " : "") + (cell.isDim() ? "dim " : "") + (caret ? "caret" : "");
    const text = cell.isInvisible() ? " ".repeat(width) : cell.getChars() || " ";
    const last = runs.at(-1);
    if (last && last.fg === fg && last.bg === bg && last.style === style && width === 1) {
      last.text += text;
      last.cells++;
    } else runs.push({ text, fg, bg, style, cells: width });
  }
  return runs;
}

const controls: Readonly<Record<string, string>> = {
  Enter: "\r", Escape: "\x1b", Tab: "\t", Backspace: "\x7f", Delete: "\x1b[3~",
  PageUp: "\x1b[5~", PageDown: "\x1b[6~", "Ctrl-C": "\x03",
};
const cursors: Readonly<Record<string, string>> = {
  ArrowUp: "A", ArrowDown: "B", ArrowRight: "C", ArrowLeft: "D", Home: "H", End: "F",
};
function keyCode(key: string, application: boolean) {
  if (Object.hasOwn(cursors, key)) return (application ? "\x1bO" : "\x1b[") + cursors[key];
  if (Object.hasOwn(controls, key)) return controls[key];
}

export function terminalPane(root: HTMLElement, failed: (message: string) => void) {
  const lifetime = new window.AbortController();
  const { signal } = lifetime;
  const view = document.createElement("div");
  view.className = "shell-output";
  view.tabIndex = 0;
  view.setAttribute("role", "region");
  view.setAttribute("aria-label", "Terminal output");
  const ruler = document.createElement("span");
  ruler.setAttribute("aria-hidden", "true");
  ruler.className = "shell-cell";
  ruler.textContent = "0000000000";
  const paper = document.createElement("div");
  const lines = document.createElement("div");
  paper.append(lines);
  view.append(ruler, paper);
  const keyboard = document.createElement("textarea");
  keyboard.rows = 1;
  keyboard.className = "shell-keyboard";
  keyboard.placeholder = "Type in terminal";
  keyboard.setAttribute("aria-label", "Type in terminal");
  keyboard.enterKeyHint = "enter";
  keyboard.autocapitalize = "off";
  keyboard.autocomplete = "off";
  keyboard.spellcheck = false;
  keyboard.setAttribute("autocorrect", "off");
  keyboard.disabled = true;
  const keys = document.createElement("div");
  keys.className = "shell-keys";
  const input = document.createElement("div");
  input.className = "shell-input";
  const ctrl = document.createElement("button");
  ctrl.textContent = "Ctrl";
  ctrl.type = "button";
  ctrl.className = "shell-ctrl";
  ctrl.disabled = true;
  const control = (value: boolean) => ctrl.setAttribute("aria-pressed", String(value));
  control(false);
  ctrl.onmousedown = event => event.preventDefault();
  ctrl.onclick = () => {
    control(ctrl.getAttribute("aria-pressed") !== "true");
    keyboard.focus({ preventScroll: true });
  };
  input.append(ctrl, keyboard);
  root.replaceChildren(view, keys, input);

  let parser: TerminalParser | undefined;
  let live: TerminalHandle | undefined;
  let frame: number | undefined;
  let grid = bounds(view, ruler);
  let follow = true;
  const signatures: string[] = [];
  function paint() {
    frame = undefined;
    if (!parser || signal.aborted) return;
    const b = parser.buffer.active;
    const base = b.baseY;
    const { height, width } = grid;
    const top = follow ? base : Math.min(base, Math.floor(Math.max(0, view.scrollTop) / height));
    paper.style.height = b.length * height + "px";
    lines.style.transform = "translateY(" + top * height + "px)";
    const count = Math.min(parser.rows + 2, b.length - top);
    for (let i = 0; i < count; i++) {
      const caret = live && i + top === base + b.cursorY ? Math.min(parser.cols - 1, b.cursorX) : -1;
      const runs = row(parser, top + i, caret);
      const signature = JSON.stringify(runs);
      if (signature === signatures[i]) continue;
      signatures[i] = signature;
      const line = lines.children[i] ?? document.createElement("div");
      line.replaceChildren(...runs.map(run => {
        const span = document.createElement("span");
        span.textContent = run.text;
        span.className = run.style;
        span.style.width = run.cells * width + "px";
        span.style.color = run.fg;
        span.style.backgroundColor = run.bg;
        return span;
      }));
      if (!line.parentNode) lines.append(line);
    }
    signatures.length = count;
    while (lines.childElementCount > count) lines.lastElementChild!.remove();
    if (follow) view.scrollTop = view.scrollHeight;
  }
  function schedule() {
    if (!signal.aborted) frame ??= window.requestAnimationFrame(paint);
  }
  view.onscroll = () => {
    follow = view.scrollHeight - view.scrollTop - view.clientHeight < grid.height;
    schedule();
  };
  function fit() {
    if (signal.aborted) return;
    const next = bounds(view, ruler);
    if (grid.width !== next.width || grid.height !== next.height) signatures.length = 0;
    grid = next;
    if (!live || !parser || (parser.cols === next.columns && parser.rows === next.rows)) return schedule();
    parser.resize(next.columns, next.rows);
    const handle = live;
    void handle.resize({ columns: next.columns, rows: next.rows }).catch(() => {
      if (live === handle) failed("Size change interrupted");
    });
    schedule();
  }
  const observer = window.ResizeObserver ? new window.ResizeObserver(fit) : undefined;
  observer?.observe(view);
  window.addEventListener("resize", fit, { signal });
  const send = (data: string) => {
    if (!live || signal.aborted || root.hasAttribute("inert") || !data) return;
    if (ctrl.getAttribute("aria-pressed") === "true") {
      control(false);
      if (/^[a-z@-_]$/i.test(data)) data = String.fromCharCode(data.toUpperCase().charCodeAt(0) & 31);
    }
    const handle = live;
    follow = true;
    schedule();
    void handle.input(new TextEncoder().encode(data)).catch(() => {
      if (live === handle) failed("Input interrupted. Check the prompt before typing again.");
    });
  };
  function key(name: string) { return keyCode(name, !!parser?.modes.applicationCursorKeysMode); }
  for (const [name, text] of [
    ["Escape", "Esc"], ["Tab", "Tab"], ["Ctrl-C", "^C"],
    ["ArrowLeft", "←"], ["ArrowUp", "↑"], ["ArrowDown", "↓"], ["ArrowRight", "→"],
  ] as const) {
    const button = document.createElement("button");
    button.textContent = text;
    button.setAttribute("aria-label", name);
    button.disabled = true;
    button.onmousedown = event => event.preventDefault();
    button.onclick = () => { send(key(name)!); keyboard.focus({ preventScroll: true }); };
    keys.append(button);
  }
  // iOS does not report deleteContentBackward in an empty textarea.
  // Keep one removable sentinel. Never save this field as a draft.
  const mark = "\u200b";
  const reset = () => { keyboard.value = mark; keyboard.setSelectionRange(1, 1); };
  keyboard.onfocus = reset;
  keyboard.onblur = () => { keyboard.value = ""; };
  keyboard.onkeydown = event => {
    if (!live || event.metaKey || event.isComposing || event.keyCode === 229) return;
    const value = event.ctrlKey && /^[a-z@-_]$/i.test(event.key)
      ? String.fromCharCode(event.key.toUpperCase().charCodeAt(0) & 31) : key(event.key);
    if (value === undefined) return;
    event.preventDefault();
    send(value);
    reset();
  };
  keyboard.onpaste = event => {
    event.preventDefault();
    const pasted = event.clipboardData?.getData("text/plain") ?? "";
    // No paste can inject an escape or submit multiple shell lines.
    if (!pasted || /[\p{Control}]/u.test(pasted) || pasted.length > 16384) {
      keyboard.setCustomValidity("Paste one line of up to 16,384 characters.");
      keyboard.reportValidity();
      keyboard.setCustomValidity("");
      return;
    }
    send(parser?.modes.bracketedPasteMode ? "\x1b[200~" + pasted + "\x1b[201~" : pasted);
    reset();
  };
  keyboard.oninput = event => {
    if ((event as InputEvent).isComposing) return;
    const text = keyboard.value.replace(mark, "");
    const type = (event as InputEvent).inputType;
    if (type === "insertFromPaste" || type === "insertFromDrop") return reset();
    const deletion = type === "deleteContentBackward";
    send(deletion ? "\x7f" : text.replace(/\r?\n/g, "\r"));
    reset();
  };
  const stop = () => {
    live = undefined;
    keyboard.value = "";
    keyboard.disabled = true;
    keys.hidden = input.hidden = true;
    schedule();
  };
  type Snapshot = QueryResult<"pty.snapshot">;
  let pending: (() => void) | undefined;
  return {
    size: { columns: grid.columns, rows: grid.rows },
    async write(data: Uint8Array, snapshot?: Snapshot) {
      if (signal.aborted) return;
      if (snapshot) parser = terminalParser(snapshot.session.columns, snapshot.session.rows);
      const screen = parser;
      if (!screen) throw new Error("Missing terminal snapshot");
      await new Promise<void>(resolve => {
        pending = resolve;
        const complete = () => {
          pending = undefined;
          schedule();
          resolve();
        };
        screen.write(data, () => {
          if (snapshot?.pendingEscape && !signal.aborted) screen.write(snapshot.pendingEscape, complete);
          else complete();
        });
      });
    },
    bind(handle: TerminalHandle) {
      if (signal.aborted) return;
      live = handle;
      ctrl.disabled = keyboard.disabled = false;
      for (const button of keys.querySelectorAll("button")) button.disabled = false;
      fit();
    },
    stop,
    dispose() {
      lifetime.abort();
      observer?.disconnect();
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      stop();
      pending?.();
      parser?.dispose();
      parser = undefined;
      root.replaceChildren();
    },
  };
}
