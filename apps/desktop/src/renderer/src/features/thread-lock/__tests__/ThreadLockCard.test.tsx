import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ThreadLock } from "@pwragent/shared/contracts/navigation";
import { pressEscape } from "../../../test/tab-walk";
import { describeThreadLockOrigin, ThreadLockCard } from "../ThreadLockCard";

afterEach(() => {
  cleanup();
});

const MOVED_AT = Date.UTC(2026, 11, 6, 18, 31);

const MOVED: ThreadLock = {
  lockedAt: MOVED_AT,
  source: "handoff",
  note: "Moved to Studio. Continue in “Fix flaky queue test” there.",
  continuation: {
    instanceId: "pwr_studio",
    backend: "claude",
    threadId: "thread-9",
    handoffId: "0f0e0d0c-0b0a-4908-8706-050403020100",
    instanceLabel: "Studio",
    title: "Fix flaky queue test",
    movedAt: MOVED_AT,
  },
};

describe("ThreadLockCard", () => {
  it("points a moved thread at the thread that took its work over", () => {
    const onOpenContinuation = vi.fn();
    render(<ThreadLockCard lock={MOVED} onUnlock={vi.fn(async () => undefined)} onOpenContinuation={onOpenContinuation} />);

    expect(screen.getByRole("heading", { name: "Moved to Studio" })).toBeInTheDocument();
    expect(screen.getByText(
      "This thread continues on Studio. Reply there so the work stays in one place.",
    )).toBeInTheDocument();
    // The stored note repeats what the card already says.
    expect(screen.queryByText(/Continue in “Fix flaky queue test” there/)).toBeNull();
    expect(screen.getByText(describeThreadLockOrigin(MOVED))).toBeInTheDocument();
    expect(describeThreadLockOrigin(MOVED)).toMatch(/^Moved · /);
    expect(screen.queryByRole("button", { name: "Edit Note" })).toBeNull();

    act(() => screen.getByRole("button", { name: "Open thread Fix flaky queue test" }).click());
    act(() => screen.getByRole("button", { name: "Open on Studio" }).click());
    expect(onOpenContinuation).toHaveBeenCalledTimes(2);
    expect(onOpenContinuation).toHaveBeenLastCalledWith(expect.objectContaining({
      backend: "claude",
      threadId: "thread-9",
      instanceId: "pwr_studio",
      instanceLabel: "Studio",
    }));
  });

  it("asks before unlocking a moved thread, starting on Cancel", async () => {
    const onUnlock = vi.fn(async () => undefined);
    render(<ThreadLockCard lock={MOVED} onUnlock={onUnlock} onOpenContinuation={vi.fn()} />);
    const unlockHere = screen.getByRole("button", { name: "Unlock Here…" });

    act(() => unlockHere.click());
    const confirm = screen.getByRole("dialog", { name: "Unlock this thread?" });
    expect(confirm).toHaveAccessibleDescription(
      "The work continues on Studio. Replying here starts a second copy of it.",
    );
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
    pressEscape();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(onUnlock).not.toHaveBeenCalled();

    act(() => unlockHere.click());
    await act(async () => {
      screen.getByRole("button", { name: "Unlock" }).click();
    });
    expect(onUnlock).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("names the machine generically when the move recorded no label", () => {
    const { instanceLabel: _label, ...continuation } = MOVED.continuation!;
    render(<ThreadLockCard lock={{ ...MOVED, continuation }} onOpenContinuation={vi.fn()} />);
    expect(screen.getByRole("heading", { name: "Moved to another machine" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Unlock Here…" })).toBeNull();
  });

  it("keeps the note card for a lock with no continuation", () => {
    render(<ThreadLockCard lock={{ lockedAt: MOVED_AT, source: "operator", note: "Waiting on review" }} />);
    expect(screen.getByRole("heading", { name: "Thread locked" })).toBeInTheDocument();
    expect(screen.getByText("Waiting on review")).toBeInTheDocument();
  });
});
