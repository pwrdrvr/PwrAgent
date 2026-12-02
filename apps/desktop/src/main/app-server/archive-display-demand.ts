/**
 * A display can join a shared read before or after it acquires its provider
 * observation. Keep only the requesting caller and this read's scheduling
 * callback. The registry fences and deduplicates the actual refresh.
 */
export class ArchiveDisplayDemand {
  private schedule?: (caller: string) => void;

  constructor(private caller?: string) {}

  readonly request = (caller: string): void => {
    this.caller = caller;
    this.schedule?.(caller);
  };

  bind(schedule: (caller: string) => void): void {
    this.schedule = schedule;
    if (this.caller !== undefined) schedule(this.caller);
  }
}
