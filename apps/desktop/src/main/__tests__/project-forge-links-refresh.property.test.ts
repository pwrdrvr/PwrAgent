import fc from "fast-check";
import { expect, it } from "vitest";
import type { ProjectForgeLink } from "@pwragent/shared/contracts/project-forge-links";
import { createProjectForgeLinksStore } from "../../renderer/src/features/navigation/project-forge-links-store";
import type { NamedForgeRemote } from "../pr-status/git-remote";
import {
  createProjectForgeLinksReader,
  parseGitHubRepositoryMetadata,
  selectProjectForgeLinks,
} from "../pr-status/project-forge-links";

/**
 * The project card's refresh path, renderer to main, on one clock.
 *
 * Promise: when a card opens and its window last asked about the project at
 * least 30 s ago, the card shows the checkout's current remotes. A failed Git
 * read keeps what the card showed. A failing forge never changes links the
 * card already showed in full for the same remotes, and once the forge has
 * been healthy for the 60 s retry window, the full answer is back. The
 * renderer store, the IPC hop and the
 * main reader are the real ones; Git and the forge are fakes whose answers
 * the scenario controls, and a lookup's Git read takes `latencyMs` of clock.
 */

const REFRESH_MS = 30_000;
const POOL: Record<string, NamedForgeRemote> = {
  origin: remote("origin", "alice/app"),
  upstream: remote("upstream", "acme/app"),
  mirror: remote("mirror", "mirror-org/app"),
};
const FORGE: Record<string, unknown> = {
  "alice/app": { full_name: "alice/app", fork: true, parent: { full_name: "acme/app" }, permissions: { push: true } },
  "acme/app": { full_name: "acme/app", fork: false, permissions: { push: false } },
  "mirror-org/app": { full_name: "mirror-org/app", fork: false, permissions: { push: false } },
};

function remote(name: string, nameWithOwner: string): NamedForgeRemote {
  const [owner, repo] = nameWithOwner.split("/") as [string, string];
  return { name, provider: "github", repo: { host: "github.com", owner, repo } };
}

type Command =
  | { kind: "advance"; ms: number }
  | { kind: "setRemotes"; names: string[] }
  | { kind: "gitFails"; fails: boolean }
  | { kind: "forgeFails"; fails: boolean }
  | { kind: "open" };

const command: fc.Arbitrary<Command> = fc.oneof(
  fc.record({ kind: fc.constant("advance" as const), ms: fc.constantFrom(1_000, 10_000, 29_000, 31_000, 70_000, 6 * 60_000) }),
  fc.record({
    kind: fc.constant("setRemotes" as const),
    names: fc.subarray(Object.keys(POOL), { minLength: 0 }),
  }),
  fc.record({ kind: fc.constant("gitFails" as const), fails: fc.boolean() }),
  fc.record({ kind: fc.constant("forgeFails" as const), fails: fc.boolean() }),
  fc.constant({ kind: "open" as const }),
  fc.constant({ kind: "open" as const }),
);

type Scenario = { latencyMs: number; commands: Command[] };
const scenario: fc.Arbitrary<Scenario> = fc.record({
  latencyMs: fc.constantFrom(0, 2_000),
  commands: fc.array(command, { minLength: 1, maxLength: 30, size: "max" }),
});

const expectedFor = (names: readonly string[]): ProjectForgeLink[] => {
  const remotes = names.map((name) => POOL[name]!);
  return selectProjectForgeLinks(remotes, (r) =>
    parseGitHubRepositoryMetadata(FORGE[`${r.repo.owner}/${r.repo.repo}`]));
};

async function replay({ latencyMs, commands }: Scenario): Promise<void> {
  let now = 1_000_000;
  let remoteNames: string[] = ["origin", "upstream"];
  let gitFails = false;
  let forgeFails = false;
  let forgeHealthySince = now;
  const reader = createProjectForgeLinksReader({
    now: () => now,
    readRemotes: async () => {
      // Git answers after the IPC request has left the renderer.
      await Promise.resolve();
      now += latencyMs;
      if (gitFails) throw new Error("git config failed");
      return remoteNames.map((name) => POOL[name]!);
    },
    readRepository: async (repository) => {
      if (forgeFails) throw new Error("forge rate limited");
      return FORGE[`${repository.owner}/${repository.repo}`];
    },
  });
  let inFlight: Promise<unknown> = Promise.resolve();
  const store = createProjectForgeLinksStore({
    now: () => now,
    read: () => {
      const request = reader("/repo").then((links) => ({ status: "ready" as const, links }));
      inFlight = request;
      return request;
    },
  });
  let lastRequestAt: number | undefined;
  let shown: ProjectForgeLink[] | undefined;
  // The remotes the card last showed the forge's full answer for.
  let shownInFull: string | undefined;
  for (const [step, cmd] of commands.entries()) {
    if (cmd.kind === "advance") now += cmd.ms;
    else if (cmd.kind === "setRemotes") remoteNames = cmd.names;
    else if (cmd.kind === "gitFails") gitFails = cmd.fails;
    else if (cmd.kind === "forgeFails") {
      if (forgeFails && !cmd.fails) forgeHealthySince = now;
      forgeFails = cmd.fails;
    } else {
      const openedAt = now;
      const remotesKey = remoteNames.join(",");
      const asks = lastRequestAt === undefined || openedAt - lastRequestAt >= REFRESH_MS;
      store.refresh("p");
      await inFlight;
      await new Promise<void>((resolve) => setImmediate(resolve));
      const actual = store.get("p");
      let expected: ProjectForgeLink[] | undefined = shown;
      if (asks) {
        lastRequestAt = openedAt;
        if (gitFails) expected = shown ?? [];
        else if (forgeFails) {
          // Kept answers: only a card that showed these remotes in full is pinned.
          expected = shownInFull === remotesKey ? expectedFor(remoteNames) : actual;
        } else {
          // A repository whose last read failed is retried after 60 s.
          expected = openedAt - forgeHealthySince >= 60_000 || shownInFull === remotesKey
            ? expectedFor(remoteNames)
            : actual;
        }
      }
      expect({ step, openedAt, links: actual }).toEqual({ step, openedAt, links: expected });
      shown = actual;
      if (!gitFails && asks && JSON.stringify(actual) === JSON.stringify(expectedFor(remoteNames))) {
        shownInFull = remotesKey;
      }
    }
  }
}

// Shrunk: Git took 2 s, so main dated its lookup 2 s late. The renderer
// asked again 31 s after its first request, and main, counting 29 s, answered
// from its cache: the removed remote stayed for another 30 s. Main now dates
// a lookup from when it starts.
it("shows changed remotes to a card opened one refresh window later", () => replay({
  latencyMs: 2_000,
  commands: [
    { kind: "open" },
    { kind: "advance", ms: 29_000 },
    { kind: "setRemotes", names: [] },
    { kind: "open" },
  ],
}));

it("keeps the card's links when a later Git read fails", () => replay({
  latencyMs: 0,
  commands: [
    { kind: "open" },
    { kind: "gitFails", fails: true },
    { kind: "advance", ms: 31_000 },
    { kind: "open" },
  ],
}));

// Shrunk from a mutant that dropped the kept answer on a failed refresh: the
// repository's five-minute reuse expired during a forge outage, and the card
// lost its fork and upstream labels until the forge came back.
it("keeps the card's links through a forge outage", () => replay({
  latencyMs: 0,
  commands: [
    { kind: "open" },
    { kind: "forgeFails", fails: true },
    { kind: "advance", ms: 6 * 60_000 },
    { kind: "open" },
  ],
}));

it("shows current remotes whenever its window asks again", async () => {
  await fc.assert(fc.asyncProperty(scenario, replay), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});
