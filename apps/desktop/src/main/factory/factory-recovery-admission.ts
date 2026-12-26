/** Why PR Late recovery would refuse a thread, or undefined when it would admit one. */
export type FactoryThreadHold = (threadRef: string) => string | undefined;

/** How long one setup read answers for every pull request in its project. */
export const FACTORY_RECOVERY_ADMISSION_MS = 60_000;

type Ports = {
  /** Lists every thread, model and account. Undefined while this process does not own Factory. */
  read(projectKey: string): Promise<FactoryThreadHold | undefined>;
  /** Whether this process may recover the project now. A reading says nothing about another owner. */
  owns(projectKey: string): boolean;
  /** A new object whenever the saved Factory settings change. */
  settings(): unknown;
  /** Windows show something else for these threads. */
  changed(threadRefs: string[]): void;
  failed(error: unknown): void;
  now?(this: void): number;
};

type Reading = { hold: FactoryThreadHold; settings: unknown; at: number };

type Project = {
  reading?: Reading;
  /** Reads started so far. Unlike the clock, this never runs backwards. */
  started: number;
  running?: Promise<void>;
  /** What windows show for each thread, or null once two windows were given different answers. */
  shown: Map<string, string | undefined | null>;
};

/**
 * What the last owner setup read said about PR Late recovery, per project.
 *
 * Recovery takes its own fresh reading before it claims a head, so this never
 * admits a repair. It lets scheduling, activity and status explain a refusal
 * without a setup read for every pull request on every poll. It answers only
 * for the settings it read and only while this process owns Factory: anything
 * else is unknown, which is not a reason to hold.
 */
export function createFactoryRecoveryAdmission(ports: Ports) {
  const { now = () => Date.now() } = ports;
  const projects = new Map<string, Project>();
  function entry(projectKey: string) {
    let project = projects.get(projectKey);
    if (!project) projects.set(projectKey, project = { started: 0, shown: new Map() });
    return project;
  }

  /** The last answer for each thread, however old. Await `refresh` first where a repair could start. */
  function holds(projectKey: string): FactoryThreadHold {
    const { reading } = entry(projectKey);
    if (!reading || reading.settings !== ports.settings()) return () => undefined;
    // Ownership is a database read, so one answers for every held thread.
    let owned: boolean | undefined;
    return (threadRef) => {
      const hold = reading.hold(threadRef);
      return hold && (owned ??= ports.owns(projectKey)) ? hold : undefined;
    };
  }

  function current({ reading }: Project) {
    // A clock set backwards leaves a reading from the future. Its age is unknown.
    const age = reading && now() - reading.at;
    return age !== undefined && age >= 0 && age < FACTORY_RECOVERY_ADMISSION_MS && reading?.settings === ports.settings();
  }

  async function read(projectKey: string, project: Project) {
    project.started += 1;
    // Stamp the start: a change that lands during the read makes it stale.
    const stamp = { settings: ports.settings(), at: now() };
    let hold: FactoryThreadHold | undefined;
    try {
      hold = ports.owns(projectKey) ? await ports.read(projectKey) : undefined;
    } catch (error) {
      // Recovery cannot read the setup either, so it would refuse every thread.
      ports.failed(error);
      hold = () => "Cannot read this project's Factory setup.";
    }
    project.reading = hold && { ...stamp, hold };
    const answer = holds(projectKey);
    const changed = [...project.shown].flatMap(([threadRef, shown]) => answer(threadRef) === shown ? [] : [threadRef]);
    for (const threadRef of changed) project.shown.delete(threadRef);
    if (changed.length) ports.changed(changed);
  }

  async function run(projectKey: string, project: Project) {
    await (project.running ??= read(projectKey, project).finally(() => { project.running = undefined; }));
  }

  /** `refused`: recovery just declined, so only a reading that starts from now on explains it. */
  async function refresh(projectKey: string, refused = false): Promise<void> {
    const project = entry(projectKey);
    const asked = project.started;
    while (project.running) await project.running;
    if (current(project) && ports.owns(projectKey) && (!refused || project.started > asked)) return;
    await run(projectKey, project);
    // A save during the read already made it out of date.
    if (project.reading && project.reading.settings !== ports.settings()) await run(projectKey, project);
  }

  /** `holds` for one window's list. It never waits: the window hears if a newer reading differs. */
  function show(projectKey: string): FactoryThreadHold {
    const { shown } = entry(projectKey);
    const answer = holds(projectKey);
    let refreshing: Promise<void> | undefined;
    return (threadRef) => {
      refreshing ??= refresh(projectKey);
      const hold = answer(threadRef);
      shown.set(threadRef, shown.has(threadRef) && shown.get(threadRef) !== hold ? null : hold);
      return hold;
    };
  }

  return { holds, refresh, show };
}
