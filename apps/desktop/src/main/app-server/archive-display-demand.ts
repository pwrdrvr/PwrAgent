/**
 * A display can join a shared read before or after it acquires its provider
 * observation. Keep only the requesting caller and this read's scheduling
 * callback. The registry fences and deduplicates the actual refresh.
 */
export class ArchiveDisplayDemand {
  private schedule?: (caller: string) => void;

  constructor(private caller?: string | (() => string | undefined)) {}

  get currentCaller(): string | undefined {
    return typeof this.caller === "function" ? this.caller() : this.caller;
  }

  readonly request = (caller: string): void => {
    if (typeof this.caller !== "function") this.caller = caller;
    this.schedule?.(caller);
  };

  bind(schedule: (caller: string) => void): void {
    this.schedule = schedule;
    const caller = this.currentCaller;
    if (caller !== undefined) schedule(caller);
  }
}
