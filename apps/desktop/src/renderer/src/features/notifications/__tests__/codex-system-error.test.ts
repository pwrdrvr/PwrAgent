import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createCodexSystemErrorGate } from "../codex-system-error";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it("delivers standalone errors once without letting duplicate statuses postpone them", () => {
  const gate = createCodexSystemErrorGate();
  const show = vi.fn();
  gate.status("local", show);
  vi.advanceTimersByTime(300);
  gate.status("local", show);
  expect(show).not.toHaveBeenCalled();
  vi.advanceTimersByTime(50);
  expect(show).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["detail first", "status first"])("suppresses only the paired fallback, %s", (order) => {
  const gate = createCodexSystemErrorGate();
  const local = vi.fn();
  const peer = vi.fn();
  gate.status("peer", peer);
  if (order === "status first") gate.status("local", local);
  gate.detail("local");
  gate.status("local", local);
  vi.runAllTimers();
  expect(local).not.toHaveBeenCalled();
  expect(peer).toHaveBeenCalledOnce();
  gate.status("local", local);
  vi.runAllTimers();
  expect(local).toHaveBeenCalledOnce();
});

it("lets a fresh turn report its own error and cancels pending work on unmount", () => {
  const gate = createCodexSystemErrorGate();
  const show = vi.fn();
  gate.detail("local");
  gate.started("local");
  gate.status("local", show);
  vi.runAllTimers();
  expect(show).toHaveBeenCalledOnce();
  gate.status("local", show);
  gate.detail("peer");
  gate.dispose();
  expect(vi.getTimerCount()).toBe(0);
  vi.runAllTimers();
  expect(show).toHaveBeenCalledOnce();
});
