import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  formatTranscriptTime,
  formatTranscriptTimeTooltip,
  transcriptTimeDay,
} from "../transcript-time";

const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

// Local wall-clock dates, so the cases hold in any test time zone.
const at = (year: number, month: number, day: number, hour = 0, minute = 0, second = 0) =>
  new Date(year, month - 1, day, hour, minute, second).getTime();

describe("formatTranscriptTime", () => {
  const now = at(2026, 12, 4, 9, 30);

  it("prints the clock alone for a time earlier today", () => {
    expect(formatTranscriptTime(at(2026, 12, 4, 8, 51), now)).toBe(clock.format(at(2026, 12, 4, 8, 51)));
  });

  it("switches to Yesterday at local midnight, not 24 hours back", () => {
    expect(transcriptTimeDay(at(2026, 12, 4, 0, 0), now)).toBe("today");
    expect(transcriptTimeDay(at(2026, 12, 3, 23, 59), now)).toBe("yesterday");
    expect(formatTranscriptTime(at(2026, 12, 3, 23, 59), now)).toBe(
      `Yesterday ${clock.format(at(2026, 12, 3, 23, 59))}`,
    );
    expect(transcriptTimeDay(at(2026, 12, 2, 23, 59), now)).toBe("this-year");
  });

  it("treats Dec 31 as yesterday on Jan 1, and names its year", () => {
    const newYear = at(2027, 1, 1, 0, 5);
    expect(transcriptTimeDay(at(2026, 12, 31, 23, 0), newYear)).toBe("yesterday");
    expect(transcriptTimeDay(at(2026, 12, 30, 23, 0), newYear)).toBe("other-year");
    expect(formatTranscriptTime(at(2026, 12, 30, 23, 0), newYear)).toContain("2026");
  });

  it("gives the year only for another year", () => {
    expect(formatTranscriptTime(at(2026, 11, 28, 8, 51), now)).not.toContain("2026");
    expect(formatTranscriptTime(at(2025, 11, 28, 8, 51), now)).toContain("2025");
  });

  it("labels every time by the calendar day it falls on", () => {
    // Oracle: count local calendar days between the two dates.
    const dayNumber = (time: number) => {
      const date = new Date(time);
      return Math.round(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000);
    };
    fc.assert(
      fc.property(
        fc.integer({ min: at(2000, 1, 1), max: at(2060, 1, 1) }),
        fc.integer({ min: -3 * 86_400_000, max: 400 * 86_400_000 }),
        (nowTime, ago) => {
          const time = nowTime - ago;
          const days = dayNumber(nowTime) - dayNumber(time);
          const label = formatTranscriptTime(time, nowTime);
          const year = String(new Date(time).getFullYear());
          if (days === 0) {
            expect(label).toBe(clock.format(time));
          } else if (days === 1) {
            expect(label).toBe(`Yesterday ${clock.format(time)}`);
          } else if (new Date(time).getFullYear() === new Date(nowTime).getFullYear()) {
            expect(label).not.toContain(year);
            expect(label).not.toMatch(/^Yesterday/);
          } else {
            expect(label).toContain(year);
          }
        },
      ),
    );
  });
});

describe("formatTranscriptTimeTooltip", () => {
  it("gives the full local date and time to the second, never ISO UTC", () => {
    const label = formatTranscriptTimeTooltip(at(2026, 12, 4, 8, 51, 7));
    expect(label).toContain("2026");
    expect(label).toContain("07");
    expect(label).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
  });
});
