/** Why PR Late recovery would refuse a thread, or undefined when it would admit one. */
export type FactoryThreadHold = (threadRef: string) => string | undefined;

/** How long one setup read answers for every pull request in its project. */
export const FACTORY_RECOVERY_ADMISSION_MS = 60_000;

type Ports = {
  /** Lists every thread, model and account. Undefined while this process does not own Factory. */
  read(projectKey: string): Promise<FactoryThreadHold | undefined>;
  /** A new object whenever the saved Factory settings change. */
  settings(): unknown;
  /** Something already shown for this project is no longer true. */
  changed(): void;
  failed(error: unknown): void;
  now?(this: void): number;
};

type Project = {
  hold?: FactoryThreadHold;
  settings?: unknown;
  readAt: number;
  reading?: Promise<void>;
  /** What each thread was last told, so an unchanged answer publishes nothing. */
  told: Map<string, string | undefined>;
};

/**
 * What the last owner setup read said about PR Late recovery, per project.
 *
 * Recovery takes its own fresh reading before it claims a head, so this never
 * admits a repair. It lets scheduling, activity and status explain a refusal
 * without a setup read for every pull request on every poll.
 */
export function createFactoryRecoveryAdmission(ports: Ports) {
  const { now = Date.now } = ports;
  const projects = new Map<string, Project>();
  function entry(projectKey: string) {
    let project = projects.get(projectKey);
    if (!project) projects.set(projectKey, project = { readAt: -Infinity, told: new Map() });
    return project;
  }

  async function read(projectKey: string, project: Project) {
    // Stamp the start: a change that lands during the read makes it stale.
    project.settings = ports.settings();
    project.readAt = now();
    try {
      project.hold = await ports.read(projectKey);
      // Nothing was learned. Asking again costs only an ownership check.
      if (!project.hold) project.readAt = -Infinity;
    } catch (error) {
      // Recovery reports its own failed read. Keep the last answer until the next one.
      ports.failed(error);
      return;
    }
    if ([...project.told].every(([threadRef, said]) => project.hold?.(threadRef) === said)) return;
    project.told.clear();
    ports.changed();
  }

  return {
    /** The last answer, however old. Await `refresh` first where a repair could start. */
    hold(projectKey: string, threadRef: string): string | undefined {
      const project = entry(projectKey);
      const hold = project.hold?.(threadRef);
      project.told.set(threadRef, hold);
      return hold;
    },
    /** `refused`: recovery just declined, so only a reading that starts from now on explains it. */
    async refresh(projectKey: string, refused = false): Promise<void> {
      const project = entry(projectKey);
      const asked = now();
      while (project.reading) await project.reading;
      if (project.settings === ports.settings()
        && (refused ? project.readAt >= asked : now() - project.readAt < FACTORY_RECOVERY_ADMISSION_MS)) return;
      project.reading = read(projectKey, project).finally(() => { project.reading = undefined; });
      await project.reading;
    },
  };
}
