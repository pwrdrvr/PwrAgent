import type { FactoryLaunchInput } from "./factory-automatic-scheduler";
import type { FactoryLaunchTarget } from "./factory-launch-git";
import type { ThreadGitRunner } from "./app-server/thread-git-actions";
import type { ForgeCiClient } from "./pr-status/forge-ci-client";

type Request = ForgeCiClient["requestGithub"];
type Ref = { ref?: string; sha?: string; repo?: { full_name?: string } };
type Pull = { number?: number; html_url?: string; draft?: boolean; state?: string; head?: Ref; base?: Ref; title?: string };

function route({ origin }: FactoryLaunchTarget) {
  return `repos/${encodeURIComponent(origin.owner)}/${encodeURIComponent(origin.repo)}/pulls`;
}

function confirmedPull(target: FactoryLaunchTarget, pull: Pull) {
  const { host, owner, repo } = target.origin;
  const name = `${owner}/${repo}`.toLowerCase();
  const url = `https://${host}/${owner}/${repo}/pull/${pull.number}`;
  if (!pull.number || !Number.isSafeInteger(pull.number) || pull.number <= 0
    || pull.html_url?.toLowerCase() !== url.toLowerCase() || pull.state !== "open" || pull.draft !== false
    || pull.head?.repo?.full_name?.toLowerCase() !== name || pull.base?.repo?.full_name?.toLowerCase() !== name
    || pull.head.ref !== target.branch || pull.head.sha !== target.headOid
    || pull.base.ref !== target.baseBranch || pull.base.sha !== target.baseOid) {
    throw new Error("Check the existing PR. Its state, repository, head or base differs from the reviewed branch.");
  }
  return { prUrl: url, prNumber: pull.number, prTitle: pull.title };
}

export async function findFactoryLaunchPull(target: FactoryLaunchTarget, request: Request) {
  const head = encodeURIComponent(`${target.origin.owner}:${target.branch}`);
  const rows = await request({ ...target.origin, provider: "github" }, {
    path: `${route(target)}?state=all&head=${head}&per_page=100`,
  });
  if (!Array.isArray(rows) || rows.length >= 100) throw new Error("Could not confirm PR history for this branch.");
  let found;
  for (const row of rows as Pull[]) {
    if (row?.state === "closed" && row.head?.ref === target.branch && row.head.sha && row.head.sha !== target.headOid) continue;
    if (found) throw new Error("Several PRs match this branch. Reconcile them in Factory.");
    found = confirmedPull(target, row);
  }
  return found;
}

export async function createFactoryLaunchPull(
  target: FactoryLaunchTarget,
  request: Request,
  description: { title: string; body: string },
  prepareDispatch: () => Promise<void>,
) {
  const created = await request({ ...target.origin, provider: "github" }, {
    method: "POST", path: route(target), prepareDispatch,
    body: { ...description, head: target.branch, base: target.baseBranch, draft: false },
  });
  return confirmedPull(target, created as Pull);
}

// Format only a known template. An arbitrary checklist cannot be completed safely by guessing.
export async function factoryLaunchDescription(input: FactoryLaunchInput, git: ThreadGitRunner) {
  const { worktreePath: cwd, headOid, baseOid } = input;
  const title = (await git(cwd, ["show", "-s", "--format=%s", headOid])).trim();
  if (!title || title.length > 250) throw new Error("Give the final commit a usable PR title.");
  const listing = await git(cwd, [
    "ls-tree", "-r", "--name-only", "-z", baseOid, "--", ".github", "docs", "PULL_REQUEST_TEMPLATE.md", "pull_request_template.md",
  ]);
  const templates = listing.split("\0").filter((path) => /^(?:(?:.github|docs)\/)?pull_request_template(?:\.md|\/.*)$/i.test(path));
  const summary = `- ${title}`;
  const checks = input.item.run?.done.findLast((step) => step.stepId === "verify")?.verification;
  if (!checks?.commands.length || checks.commands.some((command) => command.exitCode !== 0)) {
    throw new Error("Verification evidence is incomplete.");
  }
  const verification = checks.commands.map(({ command }) => `- \`${command}\` passed`).join("\n");
  const notes = `Independent review and verification covered \`${headOid}\` against \`${baseOid}\`.`;
  if (templates.length === 0) return { title, body: `${summary}\n\n## Verification\n\n${verification}\n\n${notes}` };
  const template = (await git(cwd, ["show", `${baseOid}:${templates[0]}`])).trim();
  const shape = template.replace(/<!--[^]*?-->/g, "").replace(/\s+/g, " ").trim();
  if (templates.length !== 1 || shape !== "## Summary - ## Screenshots ## Verification - ## Notes -") {
    throw new Error("This project requires a custom PR template. Complete its required sections before publication.");
  }
  const paths = (await git(cwd, ["diff", "--no-renames", "--name-only", "-z", `${baseOid}...${headOid}`])).split("\0");
  if (paths.some((path) => /(^|\/)(renderer|ui|assets)\/|\.(tsx|jsx|css|html|svg)$/i.test(path))) {
    throw new Error("Attach the required before and after screenshots before opening this PR.");
  }
  return { title, body: [
    "## Summary", summary, "## Screenshots", "No UI change.", "## Verification", verification, "## Notes", notes,
  ].join("\n\n") };
}
