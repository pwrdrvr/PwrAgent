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

it("requires the locked relay tests on all three native platforms", () => {
  const { jobs } = parse(readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8"));
  const relay = jobs["relay-tests"];
  expect(relay.strategy.matrix.os).toEqual(["ubuntu-latest", "macos-26", "windows-latest"]);
  expect(relay.steps).toContainEqual(expect.objectContaining({
    run: "cargo test --locked --manifest-path apps/desktop/native/mcp-stdio-relay/Cargo.toml",
  }));
  expect(jobs["test-result"].needs).toContain("relay-tests");
});

it("gives the macOS unit job read access to restore the relay for both attempts", () => {
  const workflow = parse(readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8"));
  const { permissions, steps } = workflow.jobs["test-macos"];
  expect(permissions).toMatchObject({ actions: "read", contents: "read" });
  const xcode = steps.findIndex((step) => step.parallel?.some((setup) => setup.id === "xcode"));
  expect(xcode).toBeGreaterThanOrEqual(0);
  const restore = steps.findIndex((step) => step.id === "mcp-stdio");
  expect(restore).toBeGreaterThan(xcode);
  expect(steps[restore]).toMatchObject({
    if: "github.event_name == 'pull_request'",
    uses: "./.github/actions/restore-mcp-stdio-test-fixture",
    env: { DEVELOPER_DIR: "${{ steps.xcode.outputs.developer-dir }}" },
  });
  for (const id of ["unit-tests", "unit-retry"]) {
    const attempt = steps.findIndex((step) => step.id === id);
    expect(attempt).toBeGreaterThan(restore);
    expect(steps[attempt].env.PWRAGENT_MCP_STDIO_TEST_ARTIFACT).toBe("${{ steps.mcp-stdio.outputs.directory }}");
  }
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
