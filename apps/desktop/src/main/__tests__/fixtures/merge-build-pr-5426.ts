// Relevant fields from GitHub's check and workflow-run responses for PwrAgent #5426.
export const mergeSha = "000012254bcbe5fd52b289e0afe48043c0aa7ec7";
export const prHeadSha = "a3b1e7605014118d9a16e88899693da1ed9a5c9a";
export const repoUrl = "https://github.com/pwrdrvr/PwrAgent";
export const ciRunUrl = `${repoUrl}/actions/runs/49707282148`;
export const updaterRunUrl = `${repoUrl}/actions/runs/49707304386`;

export const workflowRuns = {
  workflow_runs: [
    {
      id: 49707304386,
      head_sha: mergeSha,
      name: "npm_and_yarn in /. for dompurify, dompurify, glob, protobufjs, protobufjs, semver, semver - Update #1793916980",
      event: "dynamic",
      check_suite_id: 134366000986,
    },
    { id: 49707282148, head_sha: mergeSha, name: "CI", event: "push", check_suite_id: 134365941410 },
  ],
};

export const failedCheckRuns = [
  { name: "Test", html_url: `${ciRunUrl}/job/153123260078`, check_suite: { id: 134365941410 } },
  { name: "Renderer layout (Chromium, shard 2 of 2)", html_url: `${ciRunUrl}/job/153119258121`, check_suite: { id: 134365941410 } },
  { name: "Dependabot", html_url: `${updaterRunUrl}/job/153118972915`, check_suite: { id: 134366000986 } },
].map((check) => ({ ...check, status: "completed", conclusion: "failure", app: { slug: "github-actions" } }));
