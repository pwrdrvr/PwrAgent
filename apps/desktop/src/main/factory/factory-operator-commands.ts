import { createFactoryStandingStorage } from "../storage/factory-admission-storage";
import type { createOwnerFactoryLanding } from "./factory-landing";
import type { createOwnerFactoryPublication } from "./factory-publication";
import type { createOwnerFactoryStanding } from "./factory-standing";
import { createFactoryStandingWake } from "./factory-standing-wake";

// Validation and forge dependencies are loaded only by the first explicit command.
export function lazyFactoryCommand<Args extends unknown[], Result>(load: () => Promise<(...args: Args) => Promise<Result>>) {
  let command: ReturnType<typeof load> | undefined;
  return async (...args: Args) => {
    command ??= load().catch((error: unknown) => {
      command = undefined;
      throw error;
    });
    return (await command)(...args);
  };
}

export function createFactoryOperatorCommands(options: {
  publication: Parameters<typeof createOwnerFactoryPublication>[0];
  landing: Parameters<typeof createOwnerFactoryLanding>[0];
  standing: Omit<Parameters<typeof createOwnerFactoryStanding>[0], "publication" | "landing" | "headPassing" | "github" | "prepareCreatePolicy">;
  readPrStatus: Parameters<typeof createFactoryStandingWake>[0]["readPrStatus"];
}) {
  const factoryPublication = lazyFactoryCommand(async () => {
    const { createOwnerFactoryPublication } = await import("./factory-publication");
    return createOwnerFactoryPublication(options.publication);
  });
  const factoryLanding = lazyFactoryCommand(async () => {
    const { createOwnerFactoryLanding } = await import("./factory-landing");
    return createOwnerFactoryLanding(options.landing);
  });
  const now = options.standing.now ?? Date.now;
  const wake = createFactoryStandingWake({
    leaseHeld: () => options.standing.leaseHeld(),
    hasPassingWake: (key, head) => createFactoryStandingStorage().hasPassingWake(key, head, now()),
    readPrStatus: options.readPrStatus,
  });
  const command = lazyFactoryCommand(async () => {
    const { createOwnerFactoryStanding } = await import("./factory-standing");
    const standing = createOwnerFactoryStanding({
      ...options.standing, publication: factoryPublication, landing: factoryLanding,
      github: options.publication.github, prepareCreatePolicy: (...args) => options.publication.prepareCreatePolicy(...args),
      headPassing: (job) => wake.headPassing(job),
    });
    return (params: unknown) => standing.command(params);
  });
  return { factoryPublication, factoryLanding, factoryStanding: { command }, observeStandingPr: (event: Parameters<typeof wake.observe>[0]) => wake.observe(event) };
}
