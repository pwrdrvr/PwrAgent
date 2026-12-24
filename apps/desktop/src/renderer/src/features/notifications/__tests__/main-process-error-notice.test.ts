import { describe, expect, it } from "vitest";
import {
  buildMainProcessErrorNotice,
  mainProcessErrorNoticeId,
} from "../main-process-error-notice";

describe("buildMainProcessErrorNotice", () => {
  it("formats a disk-full error with actionable guidance and copyable details", () => {
    const notice = buildMainProcessErrorNotice({
      fingerprint: "disk-full",
      origin: "uncaughtException",
      kind: "disk-full",
      name: "Error",
      message: "ENOSPC: no space left on device, write",
      code: "ENOSPC",
      stack: "Error: ENOSPC: no space left on device, write\n    at writeSync (node:fs:1:1)",
      occurredAt: "2026-12-24T18:00:00.000Z",
      count: 3,
    });

    expect(notice.id).toBe(mainProcessErrorNoticeId("disk-full"));
    expect(notice.title).toBe("Disk is full");
    expect(notice.tone).toBe("error");
    expect(notice.autoDismiss).toBe(false);
    expect(notice.revealOnArrival).toBe(true);
    expect(notice.facts).toEqual([
      { label: "Code", value: "ENOSPC" },
      { label: "Occurrences", value: "3" },
    ]);
    expect(notice.copyText).toContain("ENOSPC: no space left on device");
    expect(notice.copyText).toContain("at writeSync");
  });

  it("formats an unexpected main-process exception with a stable fingerprint id", () => {
    const notice = buildMainProcessErrorNotice({
      fingerprint: "Error|Command receipt unavailable|at desktopClient",
      origin: "uncaughtException",
      kind: "unexpected",
      name: "Error",
      message: "Command receipt unavailable\nsecond line",
      stack: "Error: Command receipt unavailable\n    at desktopClient",
      occurredAt: "2026-12-24T18:00:00.000Z",
      count: 1,
    });

    expect(notice.id).toBe(
      mainProcessErrorNoticeId("Error|Command receipt unavailable|at desktopClient"),
    );
    expect(notice.title).toBe("Unexpected app error");
    expect(notice.message).toBe("Command receipt unavailable");
    expect(notice.facts).toBeUndefined();
    expect(notice.tone).toBe("error");
    expect(notice.autoDismiss).toBe(false);
    expect(notice.copyText).toContain("at desktopClient");
  });
});
