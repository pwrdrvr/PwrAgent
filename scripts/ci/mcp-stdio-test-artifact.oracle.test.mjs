import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { parse } from "yaml";

const action = parse(readFileSync(new URL("../../.github/actions/restore-mcp-stdio-test-fixture/action.yml", import.meta.url), "utf8"));
const script = action.runs.steps.find(({ id }) => id === "lookup").with.script;
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const findArtifact = new AsyncFunction("core", "context", "github", "process", script);

const name = "mcp-stdio-relay-test-fingerprint";
const artifact = { id: 17, name, expired: false, workflow_run: { id: 42, head_branch: "main", head_repository_id: 7, repository_id: 7 } };
const publisher = { id: 42, path: ".github/workflows/mcp-stdio-test-fixture.yml", head_branch: "main", event: "push", conclusion: "success" };

async function lookup(artifacts, run = publisher) {
  const context = { repo: { owner: "pwrdrvr", repo: "PwrAgent" }, payload: { repository: { id: 7 } } };
  const listArtifactsForRepo = vi.fn(async () => ({ data: { artifacts } }));
  const getWorkflowRun = vi.fn(async () => ({ data: run }));
  const core = { setOutput: vi.fn(), info: vi.fn() };
  await findArtifact(core, context, { rest: { actions: { listArtifactsForRepo, getWorkflowRun } } }, { env: { ARTIFACT_NAME: name } });
  expect(listArtifactsForRepo).toHaveBeenCalledWith({ owner: "pwrdrvr", repo: "PwrAgent", name, per_page: 100 });
  return { outputs: core.setOutput.mock.calls, runLookups: getWorkflowRun.mock.calls };
}

it("selects the exact artifact from the successful main publisher", async () => {
  expect(await lookup([artifact])).toEqual({
    outputs: [["run", 42], ["artifact", 17]],
    runLookups: [[{ owner: "pwrdrvr", repo: "PwrAgent", run_id: 42 }]],
  });
});

it("ignores missing, expired, mismatched, branch and fork artifacts", async () => {
  for (const artifacts of [
    [],
    [{ ...artifact, expired: true }],
    [{ ...artifact, name: "mcp-stdio-relay-test-other-fingerprint" }],
    [{ ...artifact, workflow_run: { ...artifact.workflow_run, head_branch: "topic" } }],
    [{ ...artifact, workflow_run: { ...artifact.workflow_run, head_repository_id: 9 } }],
  ]) {
    expect(await lookup(artifacts)).toEqual({ outputs: [], runLookups: [] });
  }
});

it.each([
  { path: ".github/workflows/other.yml" },
  { event: "pull_request_target" },
  { conclusion: "failure" },
])("rejects artifacts from a run with unexpected provenance %j", async (overrides) => {
  expect((await lookup([artifact], { ...publisher, ...overrides })).outputs).toEqual([]);
});
