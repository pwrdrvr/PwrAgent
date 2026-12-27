// Sanitized GitHub REST shapes. A failed push workflow left four checks
// queued after classification. A different workflow passed on the same SHA.
export function queuedBuild(sha: string) {
  const ci = {
    id: 71, check_suite_id: 501, head_sha: sha, head_branch: "main", name: "CI", event: "push",
    workflow_id: 10, run_number: 12, run_attempt: 1, status: "completed", conclusion: "failure",
  };
  const assets = { ...ci, id: 72, check_suite_id: 502, name: "Assets", workflow_id: 11, conclusion: "success" };
  const job = (id: number, name: string, run: typeof ci, queued: boolean) => ({
    id, name, head_sha: sha, app: { slug: "github-actions" }, check_suite: { id: run.check_suite_id },
    html_url: `https://github.com/example/app/actions/runs/${run.id}/job/${id}`,
    status: queued ? "queued" : "completed", conclusion: queued ? null : "success",
  });
  const checks = [
    job(101, "Classify changes", ci, false),
    ...["macOS", "Windows", "License", "Linux"].map((name, i) => job(102 + i, name, ci, true)),
    job(106, "Assets", assets, false),
  ];
  return { ci, assets, checks };
}
