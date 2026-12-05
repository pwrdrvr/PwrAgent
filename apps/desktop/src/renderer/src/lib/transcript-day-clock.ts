// The local calendar day that transcript times are labelled against
// ("8:51 AM" today, "Yesterday 8:51 AM"). Rows are memoized and never
// re-render on their own, so every mounted time subscribes here and hears
// when the day changes. One timer serves them all, armed only while any is
// subscribed.
//
// The timer checks the wall clock at least once a minute instead of sleeping
// until midnight: on macOS timers stop while the machine sleeps, so a timeout
// armed for midnight before the lid closed would fire hours after waking.

/** Longest wait between checks, so a wake from sleep is noticed within it. */
export const LOCAL_DAY_CHECK_MS = 60_000;

const dayListeners = new Set<() => void>();
let dayTimer: ReturnType<typeof setTimeout> | undefined;
let localDay: number | undefined;

export function startOfLocalDay(time: number): number {
  const date = new Date(time);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/** The start of the current local day, as of the last check. */
export function readLocalDay(): number {
  // With no timer armed nothing keeps the cached day current.
  if (localDay === undefined || dayTimer === undefined) {
    localDay = startOfLocalDay(Date.now());
  }
  return localDay;
}

function armDayTimer(): void {
  const now = Date.now();
  const today = new Date(now);
  const nextDay = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1).getTime();
  dayTimer = setTimeout(() => {
    const day = startOfLocalDay(Date.now());
    armDayTimer();
    // A timer that fires early finds the same day and only re-arms.
    if (day === localDay) return;
    localDay = day;
    for (const listener of dayListeners) listener();
  }, Math.min(nextDay - now, LOCAL_DAY_CHECK_MS));
}

export function subscribeToLocalDay(listener: () => void): () => void {
  dayListeners.add(listener);
  if (dayTimer === undefined) {
    localDay = startOfLocalDay(Date.now());
    armDayTimer();
  }
  return () => {
    dayListeners.delete(listener);
    if (dayListeners.size === 0 && dayTimer !== undefined) {
      clearTimeout(dayTimer);
      dayTimer = undefined;
    }
  };
}
