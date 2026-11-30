import type { IDisposable, Terminal } from "@xterm/xterm";
import type { IWebglAddonOptions, WebglAddon } from "@xterm/addon-webgl";

export type TerminalRendererKind = "webgl" | "dom";

export type WebglAddonConstructor = new (options?: IWebglAddonOptions) => WebglAddon;

export type TerminalWebglController = {
  readonly active: boolean;
  clearTextureAtlas: () => void;
  dispose: () => void;
};

const patchedPrototypes = new WeakSet<object>();

/**
 * Chromium 146 (Electron 41) rejects `CanvasRenderingContext2D.font` values
 * that begin with leading whitespace and silently keeps `"10px sans-serif"`.
 * `@xterm/addon-webgl`'s `TextureAtlas` formats non-italic cells as
 * `` `${italic ? "italic" : ""} ${weight} ${size}px ${family}` ``, which starts
 * with a space and caused every non-italic glyph in WebGL terminals to fall
 * back to `10px sans-serif` (losing both Geist Mono and Symbols Nerd Font Mono).
 *
 * Feature-detect the rejection on a scratch canvas once and patch the `font`
 * setter to trim leading whitespace only on prototypes whose engine rejects it.
 */
export function ensureCanvasFontAcceptsLeadingWhitespace(
  probeContext?: { font: string } | null,
  prototypes?: readonly object[],
): boolean {
  let ctx = probeContext;
  if (ctx === undefined) {
    if (typeof document === "undefined") return false;
    try {
      ctx = document.createElement("canvas").getContext("2d");
    } catch {
      return false;
    }
  }
  if (!ctx) return false;
  ctx.font = "10px sans-serif";
  ctx.font = " normal 12px monospace";
  if (ctx.font !== "10px sans-serif") return false;

  const targets: object[] = prototypes
    ? [...prototypes]
    : [
        ...(typeof CanvasRenderingContext2D !== "undefined" ? [CanvasRenderingContext2D.prototype] : []),
        ...(typeof OffscreenCanvasRenderingContext2D !== "undefined" ? [OffscreenCanvasRenderingContext2D.prototype] : []),
      ];

  let patched = false;
  for (const proto of targets) {
    if (patchedPrototypes.has(proto)) {
      patched = true;
      continue;
    }
    const descriptor = Object.getOwnPropertyDescriptor(proto, "font");
    if (!descriptor?.configurable || !descriptor.set || !descriptor.get) continue;
    const saved = descriptor;
    Object.defineProperty(proto, "font", {
      configurable: true,
      enumerable: saved.enumerable,
      get(this: unknown) {
        return saved.get?.call(this);
      },
      set(this: unknown, value: string) {
        const normalized = typeof value === "string" && value.length > 0 && value.charCodeAt(0) <= 32
          ? value.trimStart()
          : value;
        saved.set?.call(this, normalized);
      },
    });
    patchedPrototypes.add(proto);
    patched = true;
  }
  return patched;
}

/**
 * Attaches `@xterm/addon-webgl` with GPU custom box-drawing/Powerline glyphs
 * and falls back gracefully to xterm's built-in DOM renderer if WebGL2 is
 * unavailable or if the GPU context is later lost.
 */
export function attachTerminalWebglRenderer(
  terminal: Terminal,
  WebglAddonCtor: WebglAddonConstructor,
  options?: {
    onRendererChange?: (renderer: TerminalRendererKind) => void;
  },
): TerminalWebglController {
  ensureCanvasFontAcceptsLeadingWhitespace();
  let addon: WebglAddon | undefined;
  let contextLossDisposable: IDisposable | undefined;
  let active = false;
  let disposed = false;

  const disposeAddon = (notifyDomFallback: boolean) => {
    contextLossDisposable?.dispose();
    contextLossDisposable = undefined;
    const current = addon;
    addon = undefined;
    const wasActive = active;
    active = false;
    if (current) {
      try {
        current.dispose();
      } catch {
        // Ignore teardown failures after context loss or terminal disposal.
      }
    }
    if (notifyDomFallback && wasActive && !disposed) {
      options?.onRendererChange?.("dom");
    }
  };

  try {
    const candidate = new WebglAddonCtor({ customGlyphs: true });
    addon = candidate;
    contextLossDisposable = candidate.onContextLoss(() => {
      disposeAddon(true);
    });
    terminal.loadAddon(candidate);
    active = true;
    options?.onRendererChange?.("webgl");
  } catch {
    disposeAddon(false);
    options?.onRendererChange?.("dom");
  }

  return {
    get active() {
      return active;
    },
    clearTextureAtlas() {
      if (!active || !addon) return;
      try {
        addon.clearTextureAtlas();
      } catch {
        disposeAddon(true);
      }
    },
    dispose() {
      disposed = true;
      disposeAddon(false);
    },
  };
}
