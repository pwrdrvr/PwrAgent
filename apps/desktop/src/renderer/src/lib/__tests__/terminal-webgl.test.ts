import { describe, expect, it, vi } from "vitest";
import type { IDisposable, Terminal } from "@xterm/xterm";
import {
  attachTerminalWebglRenderer,
  ensureCanvasFontAcceptsLeadingWhitespace,
  type TerminalRendererKind,
  type WebglAddonConstructor,
} from "../terminal-webgl";

function fakeTerminal(loadAddonImpl?: () => void): Terminal {
  return {
    loadAddon: vi.fn(() => {
      loadAddonImpl?.();
    }),
  } as unknown as Terminal;
}

describe("attachTerminalWebglRenderer", () => {
  it("loads WebGL with customGlyphs enabled and falls back to DOM on context loss", () => {
    const rendererChanges: TerminalRendererKind[] = [];
    let onContextLossCb: (() => void) | undefined;
    const disposeSpy = vi.fn();
    const clearAtlasSpy = vi.fn();
    const contextLossDisposeSpy = vi.fn();
    let receivedOptions: unknown;

    class FakeWebglAddon {
      constructor(options?: unknown) {
        receivedOptions = options;
      }
      onContextLoss(listener: () => void): IDisposable {
        onContextLossCb = listener;
        return { dispose: contextLossDisposeSpy };
      }
      clearTextureAtlas = clearAtlasSpy;
      dispose = disposeSpy;
    }

    const terminal = fakeTerminal();
    const controller = attachTerminalWebglRenderer(
      terminal,
      FakeWebglAddon as unknown as WebglAddonConstructor,
      { onRendererChange: (kind) => rendererChanges.push(kind) },
    );

    expect(receivedOptions).toEqual({ customGlyphs: true });
    expect(controller.active).toBe(true);
    expect(rendererChanges).toEqual(["webgl"]);

    controller.clearTextureAtlas();
    expect(clearAtlasSpy).toHaveBeenCalledTimes(1);

    // Simulate WebGL context loss -> graceful fallback to DOM renderer.
    onContextLossCb?.();
    expect(controller.active).toBe(false);
    expect(disposeSpy).toHaveBeenCalledTimes(1);
    expect(contextLossDisposeSpy).toHaveBeenCalledTimes(1);
    expect(rendererChanges).toEqual(["webgl", "dom"]);

    // Subsequent dispose / clearTextureAtlas calls are safe no-ops.
    controller.clearTextureAtlas();
    controller.dispose();
    expect(clearAtlasSpy).toHaveBeenCalledTimes(1);
    expect(disposeSpy).toHaveBeenCalledTimes(1);
  });

  it("falls back to DOM cleanly when WebGL construction or loadAddon throws", () => {
    const rendererChanges: TerminalRendererKind[] = [];
    class ThrowingWebglAddon {
      constructor() {
        throw new Error("WebGL2 context unavailable");
      }
    }

    const controller = attachTerminalWebglRenderer(
      fakeTerminal(),
      ThrowingWebglAddon as unknown as WebglAddonConstructor,
      { onRendererChange: (kind) => rendererChanges.push(kind) },
    );

    expect(controller.active).toBe(false);
    expect(rendererChanges).toEqual(["dom"]);
    expect(() => controller.clearTextureAtlas()).not.toThrow();
    expect(() => controller.dispose()).not.toThrow();
  });

  it("disposes the WebglAddon candidate when terminal.loadAddon throws during activation", () => {
    const rendererChanges: TerminalRendererKind[] = [];
    const disposeSpy = vi.fn();
    const contextLossDisposeSpy = vi.fn();
    class FailingActivateAddon {
      onContextLoss() {
        return { dispose: contextLossDisposeSpy };
      }
      dispose = disposeSpy;
    }

    const controller = attachTerminalWebglRenderer(
      fakeTerminal(() => {
        throw new Error("webgl activation failed");
      }),
      FailingActivateAddon as unknown as WebglAddonConstructor,
      { onRendererChange: (kind) => rendererChanges.push(kind) },
    );

    expect(controller.active).toBe(false);
    expect(disposeSpy).toHaveBeenCalledTimes(1);
    expect(contextLossDisposeSpy).toHaveBeenCalledTimes(1);
    expect(rendererChanges).toEqual(["dom"]);
  });

  it("trims leading whitespace on canvas font setters only when the host engine rejects it", () => {
    class StrictCanvasContext {
      private current = "10px sans-serif";
      get font(): string {
        return this.current;
      }
      set font(value: string) {
        if (value.startsWith(" ")) return;
        this.current = value;
      }
    }

    const strict = new StrictCanvasContext();
    expect(ensureCanvasFontAcceptsLeadingWhitespace(strict, [StrictCanvasContext.prototype])).toBe(true);
    strict.font = ' normal 12px "Geist Mono", "Symbols Nerd Font Mono", monospace';
    expect(strict.font).toBe('normal 12px "Geist Mono", "Symbols Nerd Font Mono", monospace');

    // Calling again is idempotent.
    const second = new StrictCanvasContext();
    expect(ensureCanvasFontAcceptsLeadingWhitespace(second, [StrictCanvasContext.prototype])).toBe(false);

    // Engines that already accept leading whitespace are untouched.
    class PermissiveCanvasContext {
      private current = "10px sans-serif";
      get font(): string {
        return this.current;
      }
      set font(value: string) {
        this.current = value.trim();
      }
    }
    const permissive = new PermissiveCanvasContext();
    expect(ensureCanvasFontAcceptsLeadingWhitespace(permissive, [PermissiveCanvasContext.prototype])).toBe(false);
  });
});
