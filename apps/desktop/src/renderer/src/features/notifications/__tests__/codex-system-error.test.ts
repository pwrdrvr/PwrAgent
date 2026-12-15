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
  gate.detail("local", "first");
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
  gate.detail("local", "first");
  gate.started("local", "second");
  gate.status("local", show);
  vi.runAllTimers();
  expect(show).toHaveBeenCalledOnce();
  gate.status("local", show);
  gate.detail("peer", "first");
  gate.dispose();
  expect(vi.getTimerCount()).toBe(0);
  vi.runAllTimers();
  expect(show).toHaveBeenCalledOnce();
});

it.each(["before status", "while pending", "after completion"])("ignores an earlier turn's detail %s", (order) => {
  const gate = createCodexSystemErrorGate();
  const show = vi.fn();
  gate.started("local", "second");
  if (order === "before status") gate.detail("local", "first");
  gate.status("local", show);
  if (order === "after completion") gate.finished("local", "second");
  if (order !== "before status") gate.detail("local", "first");
  vi.runAllTimers();
  expect(show).toHaveBeenCalledOnce();
  expect(gate.activeTurn("local")).toBe(order === "after completion" ? undefined : "second");
});

it("preserves a standalone error when another turn starts and fails during the delay", () => {
  const gate = createCodexSystemErrorGate();
  const first = vi.fn();
  const second = vi.fn();
  gate.started("local", "first");
  gate.status("local", first);
  gate.started("local", "second");
  gate.status("local", second);
  gate.detail("local", "second");
  vi.runAllTimers();
  expect(first).toHaveBeenCalledOnce();
  expect(second).not.toHaveBeenCalled();
});
