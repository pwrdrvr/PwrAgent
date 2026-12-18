import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";
import report from "./model-request-report.cjs";
import { currentSha, hydrationResult, legacyMcpResult, mainSha, mcpResult, openCodeMcpResult, openCodeRoutes, result, runUrl, source, splitMcpResult, splitResult } from "./fixtures/model-request-report.fixture.mjs";

function stripDetails(markdown) {
  return markdown.replace(/<details>[\s\S]*?<\/details>/g, "");
}

function fixtureApi({ associated = true, eventBase = mainSha, exactBase = mainSha, baseRef = "main" } = {}) {
  const pull = {
    number: 14, state: "open",
    head: { sha: currentSha, ref: "topic", repo: { id: 2 } },
    base: { sha: eventBase, ref: baseRef, repo: { id: 1 } },
  };
  const run = {
    event: "pull_request", id: 20, workflow_id: 5, run_number: 6, run_attempt: 1,
    head_sha: currentSha, head_branch: "topic", head_repository: { id: 2, owner: { login: "fork" } },
    pull_requests: associated ? [{ number: 14, base: { sha: eventBase, ref: baseRef } }] : [],
    conclusion: "success",
  };
  const exact = { id: 10, run_attempt: 1, head_sha: exactBase };
  const recent = { id: 11, run_attempt: 1, head_sha: "c".repeat(40) };
  const context = { repo: { owner: "example", repo: "repo" }, payload: { repository: { id: 1 }, workflow_run: run } };
  const core = { info: vi.fn() };
  const withData = (data) => Promise.resolve({ data });
  const artifacts = new Map();
  const downloads = new Map();
  function upload({ id, run_attempt: attempt }, archive, kind = "default") {
    const offset = kind === "hydration" ? 90 : kind === "wire" ? 75 : kind === "mcp" ? 50 : 0;
    const artifactId = id * 100 + attempt + offset;
    const retained = artifacts.get(id) ?? [];
    const name = kind === "hydration" ? "federation-hydration-results"
      : kind === "wire" ? "model-request-five-turn-results"
      : kind === "mcp" ? "model-request-mcp-results"
      : "model-request-results";
    retained.push({ name: `${name}-attempt-${attempt}`, id: artifactId, size_in_bytes: archive.length });
    artifacts.set(id, retained);
    downloads.set(artifactId, archive);
  }
  const comments = [];
  const github = {
    paginate: (endpoint, params) => endpoint(params),
    rest: {
      pulls: { get: vi.fn(() => withData(pull)), list: vi.fn(async () => [pull]) },
      actions: {
        listWorkflowRuns: vi.fn(({ head_sha }) => withData({
          workflow_runs: head_sha ? [exact].filter((candidate) => candidate.head_sha === head_sha) : [recent],
        })),
        // Return retained uploads even when the API call requests one name.
        listWorkflowRunArtifacts: vi.fn(({ run_id }) => withData({ artifacts: artifacts.get(run_id) ?? [] })),
        downloadArtifact: vi.fn(async ({ artifact_id }) => {
          if (!downloads.has(artifact_id)) throw new Error("archive gone");
          return { data: downloads.get(artifact_id) };
        }),
      },
      issues: {
        listComments: vi.fn(async () => comments),
        createComment: vi.fn(async ({ body }) => {
          comments.push({ id: 99, user: { login: "github-actions[bot]" }, body });
        }),
        updateComment: vi.fn(async ({ body }) => { comments.at(-1).body = body; }),
      },
    },
  };
  return { github, context, core, pull, run, exact, recent, upload, downloads, comments };
}

function archiveFixture(body, member = "model-request-result.json") {
  const directory = mkdtempSync(path.join(os.tmpdir(), "model-request-archive-"));
  try {
    const archive = path.join(directory, "artifact.zip");
    const writeArchive = [
      "import sys",
      "import zipfile",
      "with zipfile.ZipFile(sys.argv[1], 'w', zipfile.ZIP_DEFLATED) as archive:",
      "    archive.writestr(sys.argv[2], sys.stdin.buffer.read())",
    ].join("\n");
    execFileSync("python3", ["-c", writeArchive, archive, member], { input: body });
    return readFileSync(archive);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

it.skipIf(process.platform === "win32").each([true, false])(
  "publishes a stacked PR's CI measurements when the run association is %s",
  async (associated) => {
    const api = fixtureApi({ associated, baseRef: "feature/parent" });
    api.upload(api.run, archiveFixture(JSON.stringify({ ...result(100, 200), baseSha: mainSha })));
    await report.publish(api);
    expect(api.comments).toHaveLength(1);
    expect(api.comments[0].body).toContain("First turn total body bytes");
    expect(api.github.rest.pulls.list).toHaveBeenCalledTimes(associated ? 0 : 1);
  },
);

it("leaves an unassociated run alone when two open PRs share its exact head", async () => {
  const api = fixtureApi({ associated: false, baseRef: "feature/parent" });
  api.run.conclusion = "failure";
  const other = { ...api.pull, number: 15, base: { ...api.pull.base, ref: "main" } };
  api.github.rest.pulls.list.mockResolvedValue([other, api.pull]);
  await report.publish(api);
  expect(api.comments).toHaveLength(0);
  expect(api.github.rest.actions.listWorkflowRunArtifacts).not.toHaveBeenCalled();
});

it.skipIf(process.platform === "win32")("rechecks the base branch before writing the report", async () => {
  const api = fixtureApi({ associated: false, baseRef: "feature/parent" });
  api.upload(api.run, archiveFixture(JSON.stringify({ ...result(100, 200), baseSha: mainSha })));
  api.github.rest.pulls.get.mockResolvedValueOnce({
    data: { ...api.pull, base: { ...api.pull.base, ref: "main" } },
  });
  await report.publish(api);
  expect(api.comments).toHaveLength(0);
  expect(api.github.rest.pulls.get).toHaveBeenCalledTimes(1);
});

it.skipIf(process.platform === "win32").each(["feature/parent", "main"])(
  "matches a fork wire run to its tested base ref when the current base is %s",
  async (baseRef) => {
    const api = fixtureApi({ associated: false, baseRef, eventBase: "d".repeat(40) });
    const request = { bytes: 100, requestCeiling: 80, nativeBytes: 20, pwragentBytes: 0, toolBytes: 20, toolCeiling: 30 };
    const row = { version: 2, provider: "acp:qwen", requests: Array(10).fill(request),
      testedBase: { sha: mainSha, ref: "feature/parent" } };
    api.upload(api.run, archiveFixture(JSON.stringify(row) + "\n", "model-request-five-turn.jsonl"), "wire");
    await report.publish(api);
    expect(api.comments).toHaveLength(baseRef === "feature/parent" ? 1 : 0);
  },
);

it.skipIf(process.platform === "win32")("publishes all-route wire measurements independently of the legacy artifacts", async () => {
  const api = fixtureApi({ baseRef: "feature/parent" });
  const request = (index) => ({
    bytes: 10_000 + index * 1_000, requestCeiling: 18_000, nativeBytes: 1_125, pwragentBytes: 0,
    toolBytes: 2_000 + index * 100, toolCeiling: 3_000,
  });
  const providers = ["codex", "claude", "acp:antigravity", ...openCodeRoutes, "acp:gemini", "acp:kimi", "acp:opencode", "acp:qwen", "acp:grok"];
  const rows = providers.map((provider) => ({ version: 2, provider, requests: Array.from({ length: 10 }, (_, index) => request(index)) }));
  const jsonl = rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
  const artifact = archiveFixture(jsonl, "model-request-five-turn.jsonl");
  api.upload(api.run, artifact, "wire");
  await report.publish(api);
  const body = api.comments[0].body;
  expect(body).toContain("Five-turn model requests");
  expect(body).toContain("| Qwen Code | 10,000 | 1,125 | 0 | 12,000 | 14,000 | 16,000 | 19,000 | 2,900 | 3,000 | ❌ |");
  expect(body).toContain("| Grok Build |");
  expect(body.split("\n").filter((line) => line.endsWith("❌ |"))).toHaveLength(providers.length);
  expect(api.github.rest.actions.listWorkflowRuns).not.toHaveBeenCalled();
  expect(report.readArtifact(archiveFixture(jsonl + JSON.stringify(rows[0]), "model-request-five-turn.jsonl"), "wire")).toBeUndefined();
  rows[0].requests[0].nativeBytes = "@owner";
  expect(report.validateWireResult(rows)).toBeUndefined();
});

it.skipIf(process.platform === "win32")("selects the real first parent of the checked-out merge for associated and fork runs", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "model-request-merge-"));
  try {
    const git = (...args) => execFileSync("git", [
      "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false",
      "-c", "core.hooksPath=.git/disabled-hooks", ...args,
    ], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    git("init", "-b", "main");
    git("commit", "--allow-empty", "-m", "Original base");
    const eventBase = git("rev-parse", "HEAD");
    git("checkout", "-b", "topic");
    git("commit", "--allow-empty", "-m", "PR change");
    git("checkout", "main");
    git("commit", "--allow-empty", "-m", "Main advanced");
    git("merge", "--no-ff", "--no-edit", "topic");
    const exactBase = git("rev-parse", "HEAD^1");
    expect(exactBase).not.toBe(eventBase);
    git("clone", "--depth=1", pathToFileURL(root).href, "shallow");
    const recorded = report.testedMergeBase(path.join(root, "shallow"));
    expect(recorded).toBe(exactBase);

    const prArchive = archiveFixture(JSON.stringify({ ...result(100, 200), baseSha: recorded }));
    const baseArchive = archiveFixture(JSON.stringify(result(100, 200)));
    for (const associated of [true, false]) {
      const api = fixtureApi({ associated, eventBase: associated ? eventBase : exactBase, exactBase });
      api.upload(api.run, prArchive);
      api.upload(api.exact, baseArchive);
      api.upload(api.recent, baseArchive);
      await report.publish(api);
      expect(api.github.rest.actions.listWorkflowRuns).toHaveBeenCalledWith(expect.objectContaining({ head_sha: exactBase }));
      expect(api.comments[0].body).toContain(runUrl(api.exact.id));
      expect(api.comments[0].body).not.toContain("latest available successful");
      if (!associated) {
        expect(api.github.rest.pulls.list).toHaveBeenCalledWith(expect.objectContaining({ head: "fork:topic" }));
        expect(api.github.rest.pulls.list.mock.calls[0][0]).not.toHaveProperty("base");
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === "win32")("tries a recent baseline when the exact archive fails download or validation", async () => {
  const api = fixtureApi();
  api.upload(api.run, archiveFixture(JSON.stringify({ ...result(100, 200), baseSha: mainSha })));
  api.upload(api.exact, archiveFixture(JSON.stringify({ ...result(100, 200), version: 1 })));
  api.upload(api.recent, archiveFixture(JSON.stringify(result(105, 200))));

  await report.publish(api);
  expect(api.comments[0].body).toContain(runUrl(api.recent.id));
  expect(api.comments[0].body).toContain("latest available successful");
  api.downloads.delete(api.exact.id * 100 + api.exact.run_attempt);
  api.comments.length = 0;
  await report.publish(api);
  expect(api.comments[0].body).toContain(runUrl(api.recent.id));
  expect(api.core.info).toHaveBeenCalledWith(expect.stringContaining("Could not read model request artifact"));
});

it("skips successful attempts and reports failed attempts without a matching upload", async () => {
  const api = fixtureApi();
  api.upload(api.run, Buffer.from("retained upload from attempt one"));
  api.run.run_attempt = 2;
  await report.publish(api);
  expect(api.comments).toHaveLength(0);
  api.run.conclusion = "failure";
  await report.publish(api);
  expect(api.comments).toHaveLength(1);
  expect(api.comments[0].body).toContain(`${currentSha} 6 2 missing`);
  expect(api.github.rest.actions.downloadArtifact).not.toHaveBeenCalled();
});

it.skipIf(process.platform === "win32")("reads only the expected JSON member and rejects oversized results", () => {
  const valid = JSON.stringify(result(100, 200));
  const archive = archiveFixture(valid);
  // The REST download returns binary data as an ArrayBuffer.
  expect(report.readArtifact(Uint8Array.from(archive).buffer)).toEqual(result(100, 200));
  expect(report.readArtifact(archiveFixture(valid, "ignored.json"))).toBeUndefined();
  expect(report.readArtifact(archiveFixture(` ${" ".repeat(20_000)}${valid}`))).toBeUndefined();
  expect(report.readArtifact(Buffer.alloc(20_000))).toBeUndefined();
});

it.skipIf(process.platform === "win32")("updates one bot comment, preserving a valid attempt across partial reruns and stale heads", async () => {
  const api = fixtureApi();
  api.comments.push({ id: 42, user: { login: "someone-else" }, body: "<!-- pwragent-model-request -->" });
  api.run.conclusion = "failure";
  await report.publish(api);
  expect(api.comments[1].body).toContain("did not produce");

  const measured = archiveFixture(JSON.stringify({ ...result(100, 200), baseSha: mainSha }));
  api.run.run_attempt = 2;
  api.run.conclusion = "success";
  api.upload(api.run, measured);
  await report.publish(api);
  const currentBody = api.comments[1].body;
  expect(currentBody).toContain(`${currentSha} 6 2 result`);
  expect(currentBody).toContain("First turn total body bytes");

  api.run.run_attempt = 1;
  api.upload(api.run, measured);
  await report.publish(api);
  api.run.run_attempt = 3;
  api.run.conclusion = "failure";
  await report.publish(api);
  api.run.run_attempt = 4;
  api.upload(api.run, measured);
  api.pull.head.sha = "d".repeat(40);
  await report.publish(api);
  expect(api.comments[1].body).toBe(currentBody);
  expect(api.github.rest.issues.createComment).toHaveBeenCalledTimes(1);
  expect(api.github.rest.issues.updateComment).toHaveBeenCalledTimes(1);
  expect(api.github.rest.issues.updateComment).toHaveBeenCalledWith(expect.objectContaining({ comment_id: 99 }));
});

it.skipIf(process.platform === "win32")("publishes large-catalog deltas from a legacy main upload and flags missing newer history", async () => {
  const api = fixtureApi();
  const source = mcpResult(100, 350, 220);
  source.results[2].fullSchemasAdvertised[1] = true;
  source.toolUse[0].observed.calls = 4;
  source.toolUse = source.toolUse.slice(0, 1);
  const member = "model-request-mcp-result.json";
  api.upload(api.run, archiveFixture(JSON.stringify({ ...result(100, 200), baseSha: mainSha })));
  api.upload(api.run, archiveFixture(JSON.stringify(source), member), "mcp");
  api.upload(api.exact, archiveFixture(JSON.stringify(result(100, 200))));
  api.upload(api.exact, archiveFixture(JSON.stringify(legacyMcpResult(105, 300, 220)), member), "mcp");
  await report.publish(api);

  const body = api.comments[0].body;
  expect(body).toContain("| Claude | First turn total body bytes | 300 B | 350 B | **+50 B (+16.7%)** | 300 B | ❌ |");
  expect(body).toContain("Antigravity advertised full fixture schemas on the follow-up");
  expect(body).toContain("The selected main run has no Kimi K3 measurement");
  expect(body).toContain("This CI attempt has no tool-use measurement for Claude, Antigravity, Codex · Kimi K3");
  expect(body).toContain("The selected main run has no tool-use measurement for Codex");
  expect(body).toContain("| Codex | Total model calls | — | 4 | — | 3 | ❌ |");

  api.run.run_attempt = 2;
  api.upload(api.run, archiveFixture(JSON.stringify({ ...result(100, 200), baseSha: mainSha })));
  await report.publish(api);
  expect(api.comments[0].body).toContain("This CI attempt has no usable 240-tool measurement");
  expect(api.comments[0].body).not.toContain("**+50 B");
});

it("reports Antigravity catalog deltas across routes and compares scripted calls within one route", () => {
  const native = { ...mcpResult(100, 200, 240), version: 3, antigravityNative: true };
  native.results[2].fullSchemasAdvertised = [true, true];
  const gateway = { ...mcpResult(100, 200, 140), version: 3, antigravityNative: false };
  const render = (currentMcp, baselineMcp) => report.renderComment({
    current: result(100, 200), baseline: result(100, 200),
    currentMcp, baselineMcp, source: { sha: currentSha, id: 20, number: 6, attempt: 1, conclusion: "success" },
    baselineRun: { id: 10, sha: mainSha }, exactBase: true, runUrl,
  });

  expect(report.validateMcpResult(native)).toBe(native);
  expect(report.validateMcpResult(gateway)).toBe(gateway);
  expect(report.validateMcpResult({ ...native, antigravityNative: "@owner" })).toBeUndefined();
  const nativeComment = render(native, native);
  expect(nativeComment).toContain("Antigravity uses native stdio and is expected to advertise a subset");
  expect(nativeComment).not.toContain("❌ Antigravity advertised");
  expect(nativeComment).toContain("| Antigravity | Model calls after tool results | 2 | 2 | 0 |");

  const gatewayComment = render(gateway, native);
  expect(gatewayComment).toContain("| Antigravity | First turn total body bytes | 240 B | 140 B | −100 B");
  expect(gatewayComment).toContain("Antigravity used a different MCP route");
  expect(gatewayComment).toContain("| Antigravity | Model calls after tool results | — | 2 | — |");
  expect(gatewayComment).toContain("| Claude | Model calls after tool results | 2 | 2 | 0 |");

  gateway.results[2].fullSchemasAdvertised[0] = true;
  expect(render(gateway, native)).toContain("❌ Antigravity advertised full fixture schemas on the first turn.");
});

it.skipIf(process.platform === "win32")("publishes primary and continuation deltas when the exact baseline predates the title split", async () => {
  const api = fixtureApi();
  const current = { ...splitResult(100, 200), baseSha: mainSha };
  const baseline = result(120, 200);
  baseline.results[0].ceilings.firstCalls = 2;
  const currentMcp = { ...splitMcpResult(100, 200), baseSha: mainSha };
  const baselineMcp = { ...mcpResult(120, 200), version: 4, baseSha: null, antigravityNative: false };
  currentMcp.toolUse[0].observed.continuationBytes = 330;
  currentMcp.toolUse[0].title = { bytes: 110, calls: 1 };
  const member = "model-request-mcp-result.json";
  api.upload(api.run, archiveFixture(JSON.stringify(current)));
  api.upload(api.run, archiveFixture(JSON.stringify(currentMcp), member), "mcp");
  api.upload(api.exact, archiveFixture(JSON.stringify(baseline)));
  api.upload(api.exact, archiveFixture(JSON.stringify(baselineMcp), member), "mcp");
  await report.publish(api);
  const body = api.comments[0].body;
  expect(body).toContain("Historical totals combine both.");
  expect(body).toContain("| Codex | First turn conversation bytes | — | 100 B | — | 300 B | ✅ |");
  expect(body).toContain("| Codex | First turn conversation calls | — | 1 | — | 1 | ✅ |");
  expect(body).toContain("| Codex | First turn primary body | 120 B | 100 B | −20 B");
  expect(body).not.toContain("**Ceiling changes**");
  expect(body.split("### 240 configured MCP tools")[1]).toContain("| Codex | First turn conversation bytes | — | 100 B | — | 300 B | ✅ |");
  expect(body).toContain("| Codex | First turn tool definitions | 40 B | 40 B | 0 |");
  expect(body).toContain("| Codex | Total conversation bytes | — | 529 B | — | 600 B | ✅ |");
  expect(body).toContain("| Codex | Continuation body bytes | 325 B | 330 B | **+5 B (+1.5%)** |");
  expect(body).toContain("| Antigravity | Peak tool definitions | 40 B | 40 B | 0 |");
  expect(body).toContain("| Scripted MCP tool use | Codex | — | 110 B | — | 1 |");
  expect(body).toContain(runUrl(api.exact.id));
});

it("shows separate title measurements for compatible MCP baselines", () => {
  const currentMcp = splitMcpResult(100, 200);
  const baselineMcp = splitMcpResult(110, 200);
  currentMcp.results[0].first.title = { bytes: 200, calls: 2 };
  baselineMcp.results[0].first.title = { bytes: 150, calls: 1 };
  currentMcp.toolUse[0].observed.bytes = 605;
  const body = report.renderComment({ currentMcp, baselineMcp, source, runUrl });
  expect(body).toContain("| Codex | First turn conversation bytes | 110 B | 100 B | −10 B");
  expect(body).toContain("| Codex | Total conversation bytes | 529 B | 605 B | **+76 B (+14.4%)** | 600 B | ❌ |");
  expect(body).toContain("| 240 tools first turn | Codex | 150 B | 200 B | 1 | 2 |");
});

it.skipIf(process.platform === "win32").each(["missing", "invalid"])(
  "publishes MCP separately when the default upload is %s",
  async (defaultUpload) => {
    const api = fixtureApi();
    api.run.conclusion = "failure";
    const member = "model-request-mcp-result.json";
    const mcp = { ...mcpResult(100, 350, 220), version: 4, antigravityNative: false, baseSha: mainSha };
    if (defaultUpload === "invalid") api.upload(api.run, archiveFixture("{}"));
    api.upload(api.run, archiveFixture(JSON.stringify(mcp), member), "mcp");
    // The exact base also has only the MCP artifact.
    api.upload(api.exact, archiveFixture(JSON.stringify(legacyMcpResult(105, 300, 220)), member), "mcp");

    await report.publish(api);
    const body = api.comments[0]?.body;
    expect(body).toContain("did not produce a usable default model request measurement");
    expect(body).toContain("| Claude | First turn total body bytes | 300 B | 350 B | **+50 B (+16.7%)** | 300 B | ❌ |");
    expect(body).toContain(runUrl(api.exact.id));

    // A newer attempt with zero uploads preserves the useful report for this head.
    api.run.run_attempt = 2;
    await report.publish(api);
    expect(api.comments[0]?.body).toBe(body);
  },
);

it.skipIf(process.platform === "win32")("publishes completed MCP catalog and exercise rows from a partial artifact", async () => {
  const api = fixtureApi();
  api.run.conclusion = "failure";
  const member = "model-request-mcp-result.json";
  const partial = { ...mcpResult(100, 350, 220), version: 4, antigravityNative: false, baseSha: mainSha };
  partial.results = partial.results.filter(({ provider }) => provider === "claude");
  partial.toolUse[0].observed.calls = 4;
  api.upload(api.run, archiveFixture(JSON.stringify({ ...result(100, 200), baseSha: mainSha })));
  api.upload(api.run, archiveFixture(JSON.stringify(partial), member), "mcp");
  api.upload(api.exact, archiveFixture(JSON.stringify(result(100, 200))));
  const legacy = legacyMcpResult(100, 300, 220);
  expect(report.validateMcpResult({ ...legacy, results: [] })).toBeUndefined();
  expect(report.validateMcpResult({ ...partial, results: [], thirdParty: null, toolUse: [] })).toBeUndefined();
  expect(report.validateMcpResult({ ...partial, results: [partial.results[0], partial.results[0]] })).toBeUndefined();
  expect(report.validateMcpResult({ ...partial, results: [], thirdParty: null })).toBeDefined();
  api.upload(api.exact, archiveFixture(JSON.stringify({
    ...partial, baseSha: null, results: legacy.results.filter(({ provider }) => provider === "codex"),
  }), member), "mcp");

  await report.publish(api);
  const body = api.comments[0]?.body;
  expect(body).toContain("This CI attempt has no 240-tool measurement for Codex, Antigravity.");
  expect(body).toContain("The selected main run has no 240-tool measurement for Claude.");
  expect(body).toContain("| Claude | First turn total body bytes | — | 350 B | — | 300 B | ❌ |");
  expect(body).toContain("Codex with Kimi K3");
  expect(body).toContain("| Codex | Total model calls | 4 | 4 | 0 | 3 | ❌ |");
});

it("accepts the complete pre-migration wire matrix only as version 1", () => {
  const request = { bytes: 100, requestCeiling: 120, nativeBytes: 20, pwragentBytes: 10, toolBytes: 30, toolCeiling: 40 };
  const providers = [
    "codex", "claude", "acp:antigravity", "codex:kimi-k3", "codex:custom-default",
    "acp:gemini", "acp:kimi", "acp:opencode", "acp:qwen", "acp:grok",
  ];
  const rows = providers.map((provider) => ({ version: 1, provider, requests: Array(10).fill(request) }));
  expect(report.validateWireResult(rows)).toBe(rows);
  expect(report.renderComment({ currentWire: rows, source, runUrl })).toContain("10/10 routes");
  expect(report.validateWireResult(rows.map((row) => ({ ...row, version: 2 })))).toBeUndefined();
  expect(report.validateWireResult([{ ...rows[0], provider: openCodeRoutes[0] }])).toBeUndefined();
  expect(report.validateWireResult([rows[0], { ...rows[1], version: 2 }])).toBeUndefined();
});

it("reports missing models by wire version even when both model rows are absent", () => {
  const request = { bytes: 100, requestCeiling: 120, nativeBytes: 20, pwragentBytes: 10, toolBytes: 30, toolCeiling: 40 };
  const render = (version) => {
    const currentWire = [{ version, provider: "codex", requests: Array(10).fill(request) }];
    expect(report.validateWireResult(currentWire)).toBe(currentWire);
    return report.renderComment({ currentWire, source, runUrl });
  };
  expect(render(1)).toContain("Codex · Kimi K3, Codex · DeepSeek V4.1 Flash Fast");
  expect(render(1)).not.toContain("OpenCode · Kimi K3");
  expect(render(2)).toContain("OpenCode · Kimi K3, OpenCode · DeepSeek V4.1 Flash Fast");
  expect(render(2)).not.toContain("Codex · Kimi K3");
});

it("compares only like harnesses and models across the OpenCode migration", () => {
  const currentMcp = openCodeMcpResult(100, 200);
  const baselineMcp = splitMcpResult(100, 200);
  expect(report.validateMcpResult(currentMcp)).toBe(currentMcp);
  expect(report.validateMcpResult(baselineMcp)).toBe(baselineMcp);
  const body = report.renderComment({ currentMcp, baselineMcp, source, runUrl });
  expect(body).toContain("5 catalogs, 5 tool-use");
  expect(body).toContain("no 240-tool measurement for OpenCode · Kimi K3, OpenCode · DeepSeek V4.1 Flash Fast");
  expect(body).toContain("no tool-use measurement for OpenCode · Kimi K3, OpenCode · DeepSeek V4.1 Flash Fast");
  expect(body).toContain("| 240 tools first turn | OpenCode · Kimi K3 | — |");
  expect(body).not.toContain("Codex · Kimi K3");
  expect(body).not.toContain("Codex · DeepSeek");
  for (const name of ["Codex", "Claude", "Antigravity"]) {
    expect(body).toContain(`| Scripted MCP tool use | ${name} | 0 B | 0 B |`);
  }
  for (const key of ["results", "toolUse"]) {
    for (const provider of ["codex:kimi-k3", "codex:custom-default", "acp:kimi", "acp:opencode", openCodeRoutes[1]]) {
      const bad = structuredClone(currentMcp);
      bad[key][3].provider = provider;
      expect(report.validateMcpResult(bad)).toBeUndefined();
    }
  }
  currentMcp.results.pop();
  currentMcp.toolUse.pop();
  const partial = report.renderComment({ currentMcp, source, runUrl });
  expect(partial).toContain("no 240-tool measurement for OpenCode · DeepSeek V4.1 Flash Fast");
  expect(partial).toContain("no tool-use measurement for OpenCode · DeepSeek V4.1 Flash Fast");
});

it("folds passing detail tables into details disclosures while keeping a compact top-level summary", () => {
  const wireRequest = {
    bytes: 10_000, requestCeiling: 18_000, nativeBytes: 1_125, pwragentBytes: 0, toolBytes: 2_000, toolCeiling: 3_000,
  };
  const wireProviders = ["codex", "claude", "acp:antigravity", ...openCodeRoutes, "acp:gemini", "acp:kimi", "acp:opencode", "acp:qwen", "acp:grok"];
  const currentWire = wireProviders.map((provider) => ({ version: 2, provider, requests: Array(10).fill(wireRequest) }));
  const body = report.renderComment({
    current: { ...splitResult(100, 200), baseSha: mainSha },
    baseline: splitResult(100, 200),
    currentMcp: { ...openCodeMcpResult(100, 200), baseSha: mainSha },
    baselineMcp: openCodeMcpResult(100, 200),
    currentWire,
    currentHydration: hydrationResult({ baseSha: mainSha }),
    baselineHydration: hydrationResult({ baseSha: null }),
    source,
    baselineRun: { id: 10, sha: mainSha },
    baselineMcpRun: { id: 10, sha: mainSha },
    baselineHydrationRun: { id: 10, sha: mainSha },
    exactBase: true,
    exactMcpBase: true,
    exactHydrationBase: true,
    runUrl,
  });

  const topLevel = stripDetails(body);
  expect(topLevel).toContain("<!-- pwragent-model-request -->");
  expect(topLevel).toContain("| Default requests | ✅ |");
  expect(topLevel).toContain("| MCP (240 tools and tool use) | ✅ |");
  expect(topLevel).toContain("| Five-turn wire | ✅ |");
  expect(topLevel).toContain("| Federation hydration | ✅ |");
  expect(topLevel).not.toContain("| Provider | Metric |");
  expect(topLevel).not.toContain("| Route | First request |");
  expect(topLevel).not.toContain("| Scenario | Backends |");
  expect(topLevel).not.toContain("| Scenario | Metric |");
  expect(topLevel).not.toContain("Real agent processes sent these HTTP request bodies");
  expect(topLevel).not.toContain("**Budget breaches**");
  expect(topLevel).not.toContain("**Increases vs main**");
  const nonEmptyTopLevelLines = topLevel.split("\n").filter((line) => line.trim().length > 0);
  expect(nonEmptyTopLevelLines.length).toBeLessThanOrEqual(12);
});

it("keeps breaches, regressions, ceiling changes, and missing-case warnings visible at top level outside details", () => {
  const current = { ...splitResult(301, 210), baseSha: mainSha };
  current.results[0].ceilings.nextBytes = 60_010;
  const baseline = splitResult(300, 200);
  baseline.results[0].ceilings.nextBytes = 60_000;
  baseline.results[1].ceilings.firstCalls = 2;
  const currentMcp = { ...openCodeMcpResult(100, 350, 200), baseSha: mainSha };
  currentMcp.results[2].fullSchemasAdvertised[0] = true;
  const baselineMcp = openCodeMcpResult(100, 300, 200);
  const passingWireReq = {
    bytes: 10_000, requestCeiling: 18_000, nativeBytes: 1_125, pwragentBytes: 0, toolBytes: 2_000, toolCeiling: 3_000,
  };
  const currentWire = [
    {
      version: 2,
      provider: "codex",
      requests: [
        ...Array(9).fill(passingWireReq),
        { ...passingWireReq, bytes: 19_000 },
      ],
    },
    {
      version: 2,
      provider: "claude",
      requests: [
        ...Array(9).fill(passingWireReq),
        { ...passingWireReq, toolBytes: 3_500 },
      ],
    },
    {
      version: 2,
      provider: "acp:qwen",
      requests: [
        ...Array(9).fill(passingWireReq),
        { ...passingWireReq, bytes: 19_500, toolBytes: 3_400 },
      ],
    },
  ];
  const currentHydration = hydrationResult({
    baseSha: mainSha, acpDecoded: 60_010, acpActivity: 512, revisitDecoded: 500,
  });
  currentHydration.scenarios[0].ceilings.decodedBytes = 60_005;
  currentHydration.scenarios = currentHydration.scenarios.slice(0, 3);
  const baselineHydration = hydrationResult({ baseSha: null });
  baselineHydration.scenarios[1].ceilings.gzipBytes = 10_000;

  const body = report.renderComment({
    current, baseline, currentMcp, baselineMcp, currentWire, currentHydration, baselineHydration,
    source,
    baselineRun: { id: 10, sha: mainSha },
    baselineMcpRun: { id: 10, sha: mainSha },
    baselineHydrationRun: { id: 10, sha: mainSha },
    exactBase: true, exactMcpBase: true, exactHydrationBase: true, runUrl,
  });

  const topLevel = stripDetails(body);
  expect(topLevel).toContain("**Budget breaches**");
  expect(topLevel).toContain("❌ **Default** · Codex · First turn conversation bytes: 301 B > 300 B");
  expect(topLevel).toContain("❌ **240 MCP tools** · Claude · First turn conversation bytes: 350 B > 300 B");
  expect(topLevel).toContain("❌ Antigravity advertised full fixture schemas on the first turn.");
  expect(topLevel).toContain("| Five-turn wire | ❌ | 3/10 routes · 3 routes exceeded ceiling |");
  expect(topLevel).toContain("- ❌ **Five-turn wire** · Codex: request body 19,000 B > 18,000 B");
  expect(topLevel).toContain("- ❌ **Five-turn wire** · Claude: peak tools 3,500 B > 3,000 B");
  expect(topLevel).toContain("- ❌ **Five-turn wire** · Qwen Code: request body 19,500 B > 18,000 B, peak tools 3,400 B > 3,000 B");
  expect(topLevel).toContain("No five-turn measurement for Antigravity, OpenCode · Kimi K3, OpenCode · DeepSeek V4.1 Flash Fast, Gemini CLI, Kimi Code, OpenCode, Grok Build in this attempt.");
  // Rounded-value collision (60,010 vs 60,005 both round to 58.6 KiB) uses exact bytes.
  expect(topLevel).toContain("❌ **Federation hydration** · ACP initial · Decoded bytes: 60,010 B > 60,005 B");
  // Zero baseline delta must never show Infinity%.
  expect(topLevel).toContain("❌ **Federation hydration** · ACP initial · Activity details bytes: 512 B > 0 B · Δ +512 B");
  expect(topLevel).not.toContain("Infinity");
  expect(topLevel).not.toContain("NaN");
  expect(topLevel).toContain("**Increases vs main**");
  expect(topLevel).toContain("**Default** · Claude:");
  expect(topLevel).toContain("**Federation hydration** · Revisit stable: Decoded bytes +80 B (+19.0%)");
  expect(topLevel).toContain("**Ceiling changes**");
  expect(topLevel).toContain("Codex · Follow-up conversation bytes from 60,000 B to 60,010 B");
  expect(topLevel).toContain("Claude · First turn conversation calls from 2 to 1");
  expect(topLevel).toContain("Federation hydration · ACP initial · Decoded bytes from 60,000 B to 60,005 B");
  expect(topLevel).toContain("Federation hydration · Codex initial · Gzip bytes from 9.8 KiB to 11.7 KiB");
  expect(topLevel).toContain("This CI attempt has no Federation hydration measurement for Revisit +1 turn, Revisit metadata-only, Revisit active-turn settle.");

  // Partial wire coverage without breaches shows a top-level warning status and missing-route note.
  const partialWireBody = report.renderComment({
    currentWire: [
      { version: 2, provider: "codex", requests: Array(10).fill(passingWireReq) },
      { version: 2, provider: "claude", requests: Array(10).fill(passingWireReq) },
    ],
    source,
    runUrl,
  });
  const partialWireTop = stripDetails(partialWireBody);
  expect(partialWireTop).toContain("| Five-turn wire | ⚠️ | 2/10 routes · within ceilings (partial coverage) |");
  expect(partialWireTop).toContain("No five-turn measurement for Antigravity, OpenCode · Kimi K3, OpenCode · DeepSeek V4.1 Flash Fast, Gemini CLI, Kimi Code, OpenCode, Qwen Code, Grok Build in this attempt.");
  expect(partialWireTop).not.toContain("**Budget breaches**");
});

it.skipIf(process.platform === "win32")("publishes federation hydration budgets with exact, fallback, and missing main baselines", async () => {
  const member = "federation-hydration-result.json";
  const prHydration = hydrationResult({ baseSha: mainSha, acpDecoded: 45_000, acpGzip: 17_000 });
  const mainHydration = hydrationResult({ baseSha: null, acpDecoded: 42_000, acpGzip: 12_400 });

  // 1. Exact main baseline present.
  const api = fixtureApi();
  api.upload(api.run, archiveFixture(JSON.stringify({ ...splitResult(100, 200), baseSha: mainSha })));
  api.upload(api.run, archiveFixture(JSON.stringify(prHydration), member), "hydration");
  api.upload(api.exact, archiveFixture(JSON.stringify(splitResult(100, 200))));
  api.upload(api.exact, archiveFixture(JSON.stringify(mainHydration), member), "hydration");
  await report.publish(api);

  const exactBody = api.comments[0].body;
  expect(stripDetails(exactBody)).toContain("| Federation hydration | ❌ |");
  expect(stripDetails(exactBody)).toContain("❌ **Federation hydration** · ACP initial · Gzip bytes: 16.6 KiB > 15.6 KiB · Δ +4.5 KiB (+37.1%)");
  expect(stripDetails(exactBody)).toContain("**Federation hydration** · ACP initial: Decoded bytes +2.9 KiB (+7.1%)");
  expect(exactBody).toContain("| ACP initial | Decoded bytes | 42,000 B | 45,000 B | **+2.9 KiB (+7.1%)** | 60,000 B | ✅ |");
  expect(exactBody).toContain("| ACP initial | Gzip bytes | 12,400 B | 17,000 B | **+4.5 KiB (+37.1%)** | 16,000 B | ❌ |");
  expect(exactBody).toContain("| Revisit stable | Entries sent | 0 | 0 | 0 | 0 | ✅ |");
  expect(exactBody).toContain(runUrl(api.exact.id));

  // 2. Main has no hydration artifact yet (older main runs): no failure, breaches still surface at top level.
  const noBaseApi = fixtureApi();
  noBaseApi.upload(noBaseApi.run, archiveFixture(JSON.stringify({ ...splitResult(100, 200), baseSha: mainSha })));
  noBaseApi.upload(noBaseApi.run, archiveFixture(JSON.stringify(prHydration), member), "hydration");
  noBaseApi.upload(noBaseApi.exact, archiveFixture(JSON.stringify(splitResult(100, 200))));
  await report.publish(noBaseApi);

  const noBaseTop = stripDetails(noBaseApi.comments[0].body);
  expect(noBaseTop).toContain("No `main` Federation hydration baseline is available yet.");
  expect(noBaseTop).toContain("❌ **Federation hydration** · ACP initial · Gzip bytes: 16.6 KiB > 15.6 KiB");
  expect(noBaseApi.comments[0].body).toContain("| ACP initial | Gzip bytes | — | 17,000 B | — | 16,000 B | ❌ |");

  // 3. Exact base lacks hydration, recent main has it: links both baselines cleanly.
  const fallbackApi = fixtureApi();
  fallbackApi.upload(fallbackApi.run, archiveFixture(JSON.stringify({ ...splitResult(100, 200), baseSha: mainSha })));
  fallbackApi.upload(fallbackApi.run, archiveFixture(JSON.stringify(prHydration), member), "hydration");
  fallbackApi.upload(fallbackApi.exact, archiveFixture(JSON.stringify(splitResult(100, 200))));
  fallbackApi.upload(fallbackApi.recent, archiveFixture(JSON.stringify(mainHydration), member), "hydration");
  await report.publish(fallbackApi);

  const fallbackTop = stripDetails(fallbackApi.comments[0].body);
  expect(fallbackTop).toContain("Federation hydration deltas use a recent successful `main` measurement");
  expect(fallbackTop).toContain(`Default baseline [\`${mainSha.slice(0, 7)}\`](${runUrl(fallbackApi.exact.id)})`);
  expect(fallbackTop).toContain(`Hydration baseline [\`${"c".repeat(7)}\`](${runUrl(fallbackApi.recent.id)})`);

  // 4. Older PR without hydration artifact omits Federation hydration completely.
  const legacyPrApi = fixtureApi();
  legacyPrApi.upload(legacyPrApi.run, archiveFixture(JSON.stringify({ ...splitResult(100, 200), baseSha: mainSha })));
  legacyPrApi.upload(legacyPrApi.exact, archiveFixture(JSON.stringify(splitResult(100, 200))));
  await report.publish(legacyPrApi);
  expect(legacyPrApi.comments[0].body).not.toContain("Federation hydration");
  expect(legacyPrApi.comments[0].body).not.toContain("federation-hydration-results");
});

it.skipIf(process.platform === "win32")("enforces fork-PR baseSha matching and archive limits for standalone hydration artifacts", async () => {
  const member = "federation-hydration-result.json";
  const valid = hydrationResult({ baseSha: mainSha });
  const archive = archiveFixture(JSON.stringify(valid), member);
  expect(report.readArtifact(Uint8Array.from(archive).buffer, "hydration")).toEqual(valid);
  expect(report.readArtifact(archiveFixture(JSON.stringify(valid), "wrong.json"), "hydration")).toBeUndefined();
  expect(report.readArtifact(archiveFixture(` ${" ".repeat(20_000)}${JSON.stringify(valid)}`, member), "hydration")).toBeUndefined();

  // Unassociated fork PR with matching baseSha publishes standalone hydration.
  const matchingFork = fixtureApi({ associated: false, eventBase: mainSha });
  matchingFork.upload(matchingFork.run, archive, "hydration");
  await report.publish(matchingFork);
  expect(matchingFork.comments).toHaveLength(1);
  expect(stripDetails(matchingFork.comments[0].body)).toContain("| Federation hydration | ✅ |");

  // Unassociated fork PR with mismatched baseSha is refused.
  const mismatchedFork = fixtureApi({ associated: false, eventBase: "d".repeat(40) });
  mismatchedFork.upload(mismatchedFork.run, archive, "hydration");
  await report.publish(mismatchedFork);
  expect(mismatchedFork.comments).toHaveLength(0);

  // A main-shaped hydration artifact (baseSha: null) is refused as a PR upload.
  const nullBaseFork = fixtureApi({ associated: false, eventBase: mainSha });
  nullBaseFork.upload(nullBaseFork.run, archiveFixture(JSON.stringify(hydrationResult({ baseSha: null })), member), "hydration");
  await report.publish(nullBaseFork);
  expect(nullBaseFork.comments).toHaveLength(0);
});

it.skipIf(process.platform === "win32")("lists each run's artifacts once per run when complete and falls back to name filtering when truncated", async () => {
  const api = fixtureApi();
  const prDefault = archiveFixture(JSON.stringify({ ...splitResult(100, 200), baseSha: mainSha }));
  const prMcp = archiveFixture(JSON.stringify({ ...openCodeMcpResult(100, 200), baseSha: mainSha }), "model-request-mcp-result.json");
  const prHydration = archiveFixture(JSON.stringify(hydrationResult({ baseSha: mainSha })), "federation-hydration-result.json");
  const mainDefault = archiveFixture(JSON.stringify(splitResult(100, 200)));
  const mainMcp = archiveFixture(JSON.stringify(openCodeMcpResult(100, 200)), "model-request-mcp-result.json");
  const mainHydration = archiveFixture(JSON.stringify(hydrationResult({ baseSha: null })), "federation-hydration-result.json");

  api.upload(api.run, prDefault);
  api.upload(api.run, prMcp, "mcp");
  api.upload(api.run, prHydration, "hydration");
  api.upload(api.exact, mainDefault);
  api.upload(api.exact, mainMcp, "mcp");
  api.upload(api.exact, mainHydration, "hydration");

  await report.publish(api);
  expect(api.comments).toHaveLength(1);
  // One artifact listing for the PR run and one for the exact main run (2 total instead of 7).
  expect(api.github.rest.actions.listWorkflowRunArtifacts).toHaveBeenCalledTimes(2);

  // When a run has more than 100 retained artifacts (truncated page 1), fall back to name-filtered lookup.
  const truncatedApi = fixtureApi();
  const hiddenHydration = { id: 9999, name: "federation-hydration-results-attempt-1", size_in_bytes: prHydration.length };
  truncatedApi.downloads.set(hiddenHydration.id, prHydration);
  truncatedApi.github.rest.actions.listWorkflowRunArtifacts.mockImplementation(({ run_id, name }) => {
    if (run_id !== truncatedApi.run.id) return Promise.resolve({ data: { total_count: 0, artifacts: [] } });
    if (name === hiddenHydration.name) return Promise.resolve({ data: { total_count: 1, artifacts: [hiddenHydration] } });
    return Promise.resolve({
      data: {
        total_count: 105,
        artifacts: name ? [] : Array.from({ length: 100 }, (_, i) => ({
          id: i + 1, name: `unrelated-artifact-${i}`, size_in_bytes: 100,
        })),
      },
    });
  });

  await report.publish(truncatedApi);
  expect(truncatedApi.comments).toHaveLength(1);
  expect(stripDetails(truncatedApi.comments[0].body)).toContain("| Federation hydration | ✅ |");
  expect(truncatedApi.github.rest.actions.listWorkflowRunArtifacts).toHaveBeenCalledWith(
    expect.objectContaining({ run_id: truncatedApi.run.id, name: "federation-hydration-results-attempt-1" }),
  );
});
