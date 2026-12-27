import { join } from "node:path";
import { expect } from "vitest";
import { runJourneyCheck } from "./factory-journey-project";
import { FACTORY_PR_LATE_SKILLS } from "@pwragent/shared/factory-workflow";
import { SqliteFactoryLaunchSpendStore } from "@pwragent/sqlite-storage/factory-launch-spend-store";
import { SqliteFactoryWorkflowRunStore } from "@pwragent/sqlite-storage/factory-workflow-run-store";
import { defaultThreadGitRunner } from "../../app-server/thread-git-actions";
import { createFactoryAutomaticScheduler } from "../../factory-automatic-scheduler";
import { factoryLaunchStages } from "../../factory-launch-owner";
import { createFactoryLaunchPublisher, type FactoryLaunchPublication } from "../../factory-launch-publish";
import { factoryLaunchAuthority } from "../../factory/factory-launch-authority";
import { factoryLaunchChecks } from "../../factory/factory-launch-checks";
import { createFactoryLaunchReview } from "../../factory/factory-launch-review";
import { inspectLaunchReview, verifyLaunchSignatures } from "../../factory/factory-launch-review-runtime";
import type { LaunchReviewPorts } from "../../factory/factory-launch-review-ports";
import { createFactoryLaunchVerify } from "../../factory/factory-launch-verify";
import { collectFactoryLocalItems } from "../../factory/factory-local-threads";
import type { StateDb } from "../../state/state-db";
import type { journeyRepository, journeySetup } from "./factory-journey-project";
import { journeyTurns } from "./factory-journey-turns";

type Project = ReturnType<typeof journeyRepository>;

export function journeyOwner(
  project: Project, setup: Pick<ReturnType<typeof journeySetup>, "read" | "library">,
  options: {
    /** The thread whose first turn stops before doing any work. */
    interrupted?: string;
    exhausted?: string; loseResponse?: string; failCheck?: string;
    /** The owner's own launch gate, when the test has one with more limits. */
    authority?: ReturnType<typeof factoryLaunchAuthority>;
    /** The provider, model and effort check that dispatch repeats before each turn. */
    select?: LaunchReviewPorts["select"];
  } = {},
) {
  const { root, projectKey, base, branches } = project;
  const events: string[] = [];
  const turns = journeyTurns(branches, events, options.exhausted, options.interrupted);
  const pulls = new Map<string, unknown>();
  const observed: FactoryLaunchPublication[] = [];
  const errors: unknown[] = [];
  const evidenceDir = join(root, "owner");
  const controls = { busy: true, lease: true, allowPublication: true };
  const repository = "sample/orchard";

  function start(db: StateDb) {
    const store = new SqliteFactoryWorkflowRunStore(db);
    const authority = options.authority ?? factoryLaunchAuthority({
      readSetup: setup.read, leaseHeld: () => controls.lease, store: new SqliteFactoryLaunchSpendStore(db),
      primaryRepository: async () => repository,
    });
    const review = createFactoryLaunchReview({
      ...turns, select: options.select, evidenceDir, inspect: inspectLaunchReview, verifySignedRange: verifyLaunchSignatures,
      reserveSpend: authority.reserveSpend, maxTurnUsd: input => input.automation.turnMaxUsd,
      savedPrompt: input => input.step.text ?? "",
      listSkills: async () => FACTORY_PR_LATE_SKILLS.map(name => ({ name })),
    });
    const verification = createFactoryLaunchVerify({
      evidenceDir, checks: {
        ...factoryLaunchChecks,
        async run(cwd, args, signal) {
          const branch = branches.find(item => item.worktreePath === cwd)!;
          events.push(branch.threadId + ":" + args[0]);
          if (options.failCheck === branch.threadId) return { exitCode: 1, stdout: "", stderr: "seeded test failure" };
          return runJourneyCheck(cwd, args, signal);
        },
      },
    });
    const publisher = createFactoryLaunchPublisher({
      evidenceDir, validate: input => verification.validate(input), validateReview: input => review.validate(input),
      resolveOrigin: async () => ({
        host: "github.com", owner: "sample", repo: "orchard",
        assertForge: () => { if (!controls.allowPublication) throw new Error("Publication denied by the fixture"); },
      }),
      async git(cwd, args, config) {
        // The URL check sees the test Forge. Git reads and writes only the local bare remote.
        if (args[0] === "remote" && args[1] === "get-url") {
          expect(project.git(cwd, ...args)).toBe(project.remote);
          return "https://github.com/" + repository + ".git";
        }
        const branch = branches.find(item => item.worktreePath === cwd)!;
        if (args[0] === "fetch" || args[0] === "push") events.push(branch.threadId + ":" + args[0]);
        return defaultThreadGitRunner(cwd, args, config);
      },
      requestGithub: async (_, request) => {
        if (request.method !== "POST") {
          const head = new URL(request.path, "https://example.invalid/").searchParams.get("head")!.split(":")[1]!;
          return pulls.has(head) ? [pulls.get(head)] : [];
        }
        await request.prepareDispatch!();
        request.beforeDispatch?.();
        const ref = (request.body as { head: string }).head;
        const sha = project.git(project.remote, "rev-parse", "refs/heads/" + ref);
        const history = store.get("codex", ref)!.done;
        expect(history.map(entry => entry.stepId)).toEqual(["investigate", "review", "rebase", "verify"]);
        for (const entry of history) expect(entry).toMatchObject({ headOid: sha, baseOid: base });
        expect(history.at(-1)?.verification?.signature).toBeTruthy();
        expect(request.body).toMatchObject({ base: "main", draft: false });
        events.push(ref + ":create");
        const number = pulls.size + 1;
        const repo = { full_name: repository };
        const pull = { number, html_url: "https://github.com/" + repository + "/pull/" + number,
          draft: false, state: "open", head: { ref, sha, repo }, base: { ref: "main", sha: base, repo } };
        pulls.set(ref, pull);
        if (ref === options.loseResponse) throw new Error("Simulated loss after acceptance");
        return pull;
      },
      attach: async input => { events.push(input.threadId + ":attach"); },
      observePublication: async publication => {
        events.push(publication.threadId + ":observe");
        observed.push(publication);
      },
    });
    const discover = () => collectFactoryLocalItems({
      listThreads: () => branches.map(({ threadId, worktreePath }) => ({
        source: "codex", id: threadId, title: threadId, titleSource: "explicit", threadStatus: "idle", updatedAt: 1,
        projectKey: worktreePath, inbox: { inInbox: false },
        linkedDirectories: [{ id: threadId, path: projectKey.slice("directory:".length), label: threadId,
          worktreePath, gitBranch: threadId, kind: "worktree" }],
        gitWorkingState: { baseBranch: "main", baseTipCommit: base, baseAheadCommitCount: 1, dirtyFiles: 0,
          dirtyAdditions: 0, dirtyDeletions: 0, untrackedFiles: 0, unpushedCommits: 1 },
      })),
      hasActiveTurn: () => controls.busy, isLiveReviewRunning: () => false, iterateThreadReviews: () => [],
      readWorkflowRun: (backend, threadId) => store.get(backend, threadId), readWorkflowLibrary: setup.library,
      readDeliveryRemoteName: () => "origin", readDeliveryBaseBranch: () => "main",
      readProjectAutopilotMode: () => "semi_auto", projectLabel: () => "Orchard",
    }, [projectKey]);
    const scheduler = createFactoryAutomaticScheduler({
      owner: factoryLaunchStages(setup.read, review, verification, publisher), store,
      ready: () => controls.lease, failed: error => errors.push(error),
      async confirm(item) {
        expect(controls.busy).toBe(false);
        expect(project.git(item.worktreePath!, "rev-parse", "HEAD")).toBe(item.headOid);
      },
      discover,
    });
    return {
      authority, store, approve: scheduler.approve, dispose: () => scheduler.dispose(),
      item: async (threadId: string) => (await discover()).find((item) => item.threadId === threadId)!,
      async wake() {
        scheduler.request();
        scheduler.request();
        await scheduler.drain();
        expect(errors).toEqual([]);
      },
    };
  }
  return { start, controls, pulls, events, observed };
}
