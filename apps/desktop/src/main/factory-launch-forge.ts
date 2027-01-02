import type { FactoryLaunchInput } from "./factory-automatic-scheduler";
import type { FactoryLaunchTarget } from "./factory-launch-git";
import type { ThreadGitRunner } from "./app-server/thread-git-actions";
import type { ForgeCiClient } from "./pr-status/forge-ci-client";
import { createGithubPullRequest } from "./pr-status/github-pr-tool-client";
import { ForgeReadError } from "./pr-status/forge-tool-contract";

type Request = ForgeCiClient["requestGithub"];
type Ref = { ref?: string; sha?: string; repo?: { full_name?: string } };
type Pull = { number?: number; html_url?: string; draft?: boolean; state?: string; head?: Ref; base?: Ref; title?: string };

function route({ origin }: FactoryLaunchTarget) {
  return `repos/${encodeURIComponent(origin.owner)}/${encodeURIComponent(origin.repo)}/pulls`;
}

export function confirmedPull(
  target: FactoryLaunchTarget,
  pull: Pull,
  draft = false,
  operator = false,
  allowDraftAny = false,
) {
  const { host, owner, repo } = target.origin;
  const name = `${owner}/${repo}`.toLowerCase();
  const url = `https://${host}/${owner}/${repo}/pull/${pull.number}`;
  if (!pull.number || !Number.isSafeInteger(pull.number) || pull.number <= 0
    || pull.html_url?.toLowerCase() !== url.toLowerCase() || pull.state !== "open"
    || (!allowDraftAny && pull.draft !== draft)
    || pull.head?.repo?.full_name?.toLowerCase() !== name || pull.base?.repo?.full_name?.toLowerCase() !== name
    || pull.head.ref !== target.branch || pull.head.sha !== target.headOid
    || pull.base.ref !== target.baseBranch || (operator ? !/^[a-f0-9]{40}$/.test(pull.base.sha ?? "") : pull.base.sha !== target.baseOid)) {
    throw new Error("Check the existing PR. Its state, repository, head or base differs from the reviewed branch.");
  }
  return { prUrl: url, prNumber: pull.number, prTitle: pull.title };
}

export async function findFactoryLaunchPull(
  target: FactoryLaunchTarget,
  request: Request,
  closed?: Set<number>,
  draft = false,
  operator = false,
  options?: { allowDraftAny?: boolean; reportClosedAtHead?: boolean },
) {
  const head = encodeURIComponent(`${target.origin.owner}:${target.branch}`);
  const rows = await request({ ...target.origin, provider: "github" }, {
    path: `${route(target)}?state=all&head=${head}&per_page=100`,
  });
  if (!Array.isArray(rows) || rows.length >= 100) throw new Error("Could not confirm PR history for this branch.");
  const repo = `${target.origin.owner}/${target.origin.repo}`.toLowerCase();
  let found;
  for (const row of rows as Pull[]) {
    if (row?.state === "closed" && row.head?.ref === target.branch && row.head.sha) {
      if (row.head.sha === target.headOid && options?.reportClosedAtHead
        && row.number && Number.isSafeInteger(row.number) && row.number > 0
        && row.head.repo?.full_name?.toLowerCase() === repo && row.base?.repo?.full_name?.toLowerCase() === repo) {
        throw new Error(`PR #${row.number} for this commit is closed. Reopen it on GitHub or add a new commit.`);
      }
      if (row.head.sha !== target.headOid) {
        if (row.number && Number.isSafeInteger(row.number) && row.number > 0
          && row.head.repo?.full_name?.toLowerCase() === repo && row.base?.repo?.full_name?.toLowerCase() === repo) {
          closed?.add(row.number);
        }
        continue;
      }
    }
    if (found) throw new Error("Several PRs match this branch. Reconcile them in Factory.");
    found = confirmedPull(target, row, draft, operator, options?.allowDraftAny === true);
  }
  return found;
}

export async function createFactoryLaunchPull(
  target: FactoryLaunchTarget,
  request: Request,
  description: { title: string; body: string },
  prepareDispatch: () => Promise<void>,
) {
  const created = await createGithubPullRequest(request, { ...target.origin, provider: "github" },
    { ...description, head: target.branch, base: target.baseBranch, draft: false }, {
      prepareDispatch: async () => {
        try {
          await prepareDispatch();
        } catch (error) {
          throw new ForgeReadError("cancelled", error instanceof Error ? error.message : "PR Late authorization changed.");
        }
      },
    });
  return confirmedPull(target, created as Pull);
}

// Format only a known template. An arbitrary checklist cannot be completed safely by guessing.
export async function factoryLaunchDescription(input: FactoryLaunchInput, git: ThreadGitRunner) {
  const { worktreePath: cwd, headOid, baseOid } = input;
  const title = (await git(cwd, ["show", "-s", "--format=%s", headOid])).trim();
  if (!title || title.length > 250) throw new Error("Give the final commit a usable PR title.");
  // Read just the top level of the three supported locations (including
  // mixed-case filenames and template directories), not the entire docs tree.
  const listing = await git(cwd, ["ls-tree", "--name-only", "-z", baseOid]);
  const root = listing.split("\0");
  const paths = [...root];
  for (const folder of [".github", "docs"]) {
    if (root.includes(folder)) {
      const entries = await git(cwd, ["ls-tree", "--name-only", "-z", baseOid, "--", folder + "/"]);
      paths.push(...entries.split("\0"));
    }
  }
  const templates = paths.filter((path) => /^(?:(?:\.github|docs)\/)?pull_request_template(?:\..*)?$/i.test(path));
  const summary = `- ${title}`;
  const checks = input.item.run?.done.findLast((step) => step.stepId === "verify")?.verification;
  if (!checks?.commands.length || checks.commands.some((command) => command.exitCode !== 0)) {
    throw new Error("Verification evidence is incomplete.");
  }
  const verification = checks.commands.map(({ command }) => `- \`${command}\` passed`).join("\n");
  const notes = `Independent review and verification covered \`${headOid}\` against \`${baseOid}\`.`;
  if (templates.length === 0) return { title, body: `${summary}\n\n## Verification\n\n${verification}\n\n${notes}` };
  const template = templates.length === 1 && /\.md$/i.test(templates[0]!)
    ? (await git(cwd, ["show", `${baseOid}:${templates[0]}`])).trim() : "";
  const shape = template.replace(/<!-- UI change: before\/after screenshots with completely made-up data\. See docs\/pull-request-guidance\.md\. No visible UI change: write "No UI change\." Never leave this empty\. -->/, "").replace(/\s+/g, " ").trim();
  if (shape !== "## Summary - ## Screenshots ## Verification - ## Notes -") {
    throw new Error("This project requires a custom PR template. Complete its required sections before publication.");
  }
  const changed = (await git(cwd, ["diff", "--no-renames", "--name-only", "-z", `${baseOid}...${headOid}`])).split("\0");
  if (changed.some((path) => /(^|\/)(renderer|ui|assets)\/|\.(tsx|jsx|css|html|svg)$/i.test(path))) {
    throw new Error("Attach the required before and after screenshots before opening this PR.");
  }
  return { title, body: [
    "## Summary", summary, "## Screenshots", "No UI change.", "## Verification", verification, "## Notes", notes,
  ].join("\n\n") };
}
