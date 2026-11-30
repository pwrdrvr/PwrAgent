import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useClaudeSignIn } from "../useClaudeSignIn";

describe("useClaudeSignIn", () => {
  it("cancels an in-flight sign-in, invokes cancelSignIn, and clears toast state", async () => {
    const signInGate = Promise.withResolvers<void>();
    const signIn = vi.fn(() => signInGate.promise);
    const cancelSignIn = vi.fn(async () => {
      signInGate.reject(new DOMException("Claude Code sign-in was cancelled.", "AbortError"));
    });
    const openSettings = vi.fn();

    const { result } = renderHook(() =>
      useClaudeSignIn(signIn, openSettings, { cancelSignIn }),
    );

    act(() => {
      result.current.controls.onSignIn?.();
    });
    expect(result.current.controls.signingIn).toBe(true);
    expect(result.current.notice?.title).toBe("Claude Code sign-in");

    await act(async () => {
      result.current.controls.onCancel?.();
      await Promise.resolve();
    });

    expect(cancelSignIn).toHaveBeenCalledOnce();
    expect(result.current.controls.signingIn).toBe(false);
    expect(result.current.controls.cancelled).toBe(true);
    expect(result.current.controls.error).toBeUndefined();
    expect(result.current.notice).toBeUndefined();
  });

  it("records inline errors and suppresses the Open Claude settings toast while Get Started is open", async () => {
    const signIn = vi.fn(async () => {
      throw new Error("Claude Code sign-in did not finish.");
    });
    const openSettings = vi.fn();

    const { result } = renderHook(() =>
      useClaudeSignIn(signIn, openSettings, { suppressToast: true }),
    );

    await act(async () => {
      result.current.controls.onSignIn?.();
      await Promise.resolve();
    });

    expect(result.current.controls.signingIn).toBe(false);
    expect(result.current.controls.error).toBe("Claude Code sign-in did not finish.");
    expect(result.current.controls.cancelled).toBeFalsy();
    expect(result.current.notice).toBeUndefined();
  });
});
