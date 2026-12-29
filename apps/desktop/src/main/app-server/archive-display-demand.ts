/** Only a complete active projection can supply an ID for a scoped check.
 * Other link reads need a full refresh against the same observation. */
type LinkDisplay = { candidateId?: string };
type ScheduleDisplay = (caller: string, link?: LinkDisplay) => void;

/**
 * A display can join a shared read before or after it acquires its provider
 * observation. Keep only the requesting caller and this read's scheduling
 * callback. The registry fences and deduplicates the actual refresh.
 */
export class ArchiveDisplayDemand {
  private schedule?: ScheduleDisplay;

  constructor(private caller?: string | (() => string | undefined)) {}

  get currentCaller(): string | undefined {
    return typeof this.caller === "function" ? this.caller() : this.caller;
  }

  readonly request: ScheduleDisplay = (caller, link) => {
    // A link is evaluated after its index settles. Forward it only to the
    // observation that answered it, never as demand on a future binding.
    if (link) return this.schedule?.(caller, link);
    if (typeof this.caller !== "function") this.caller = caller;
    this.schedule?.(caller);
  };

  bind(schedule: ScheduleDisplay): void {
    this.schedule = schedule;
    const caller = this.currentCaller;
    if (caller !== undefined) schedule(caller);
  }
}
