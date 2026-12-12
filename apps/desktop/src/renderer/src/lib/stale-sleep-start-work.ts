/**
 * Work done in this renderer process deciding whether a Codex sleep start
 * arrived after its turn ended. Each sleep notification costs one keyed
 * lookup, whatever the transcript length. Budget tests read this total to
 * keep that bound; nothing in the product reads it.
 */
export const staleSleepStartWork = {
  /** Sleep item keys looked up, one per Codex sleep notification. */
  lookups: 0,
};

export function resetStaleSleepStartWork(): void {
  staleSleepStartWork.lookups = 0;
}
