import fc from "fast-check";
import { expect, it } from "vitest";
import report from "./model-request-report.cjs";
import { hydrationResult, legacyMcpResult, mainSha, mcpResult, openCodeMcpResult, result, runUrl, source, splitMcpResult, splitResult } from "./fixtures/model-request-report.fixture.mjs";

function stripDetails(markdown) {
  return markdown.replace(/<details>[\s\S]*?<\/details>/g, "");
}

it("accepts only bounded numeric measurements and keeps untrusted text out of the report", () => {
  fc.assert(fc.property(
    fc.integer({ min: 1, max: 800 }),
    fc.constantFrom("ceilings", "observed"),
    fc.constantFrom(0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1, null, "| @owner <script>", ["9"]),
    (value, location, invalid) => {
      const input = result(value, 100);
      expect(report.validateResult(input)).toBe(input);
      const values = input.results[0][location];
      values.firstInstructionBytes = invalid;
      expect(report.validateResult(input)).toBeUndefined();
    },
  ));
  const badProvider = result(100, 110);
  badProvider.results[0].provider = { toString: "codex" };
  expect(report.validateResult(badProvider)).toBeUndefined();
  badProvider.results[0].provider = "claude";
  expect(report.validateResult(badProvider)).toBeUndefined();
});

it("compares each provider with its own baseline regardless of artifact order", () => {
  fc.assert(fc.property(
    fc.tuple(...Array.from({ length: 6 }, () => fc.integer({ min: 1, max: 600 }))),
    fc.boolean(), fc.boolean(),
    ([codex, claude, antigravity, codexBase, claudeBase, antigravityBase], currentReversed, baseReversed) => {
      const current = result(codex, claude, antigravity);
      const baseline = result(codexBase, claudeBase, antigravityBase);
      if (currentReversed) current.results.reverse();
      if (baseReversed) baseline.results.reverse();
      const comment = report.renderComment({
        current, baseline, source, baselineRun: { id: 10, sha: mainSha }, exactBase: true, runUrl,
      });
      for (const [provider, before, after, limit] of [
        ["Codex", codexBase, codex, 300],
        ["Claude", claudeBase, claude, 340],
        ["Antigravity", antigravityBase, antigravity, 380],
      ]) {
        const row = comment.split("\n").find((line) => line.startsWith(`| ${provider} | First turn total body bytes |`));
        const [, , , base, measured, impact, ceiling, status] = row.split("|").map((column) => column.trim());
        expect({ base, measured, ceiling, status }).toEqual({
          base: `${before} B`, measured: `${after} B`, ceiling: `${limit} B`, status: after <= limit ? "✅" : "❌",
        });
        expect(impact.split(" (")[0]).toBe(after === before
          ? "0"
          : `${after > before ? "+" : "−"}${Math.abs(after - before)} B`);
      }
      expect(comment).toContain(codex > 300 || claude > 340 || antigravity > 380 ? "exceeded one or more ceilings" : "stayed within their ceilings");
    },
  ), { examples: [[[300, 340, 380, 299, 341, 378], false, true], [[300, 340, 381, 299, 341, 380], true, false]] });
});

it("changes the conversation status only when the conversation exceeds its ceiling", () => {
  fc.assert(fc.property(
    fc.integer({ min: 300, max: 500 }), fc.integer({ min: 1, max: 500 }), fc.constantFrom("none", "bytes", "calls"),
    (titleBytes, titleCalls, regression) => {
      const baseline = splitResult(300, 200);
      const current = splitResult(regression === "bytes" ? 301 : 300, 200);
      if (regression === "calls") current.results[0].observed.firstCalls = 2;
      current.results[0].title.first = { bytes: titleBytes + titleCalls, calls: titleCalls };
      expect(report.validateResult(current)).toBe(current);
      const comment = report.renderComment({ current, baseline, source, runUrl, exactBase: true });
      expect(comment).toContain(regression === "bytes"
        ? "| Codex | First turn conversation bytes | 300 B | 301 B | +1 B (+0.3%) | 300 B | ❌ |"
        : "| Codex | First turn conversation bytes | 300 B | 300 B | 0 | 300 B | ✅ |");
      expect(comment).toContain(regression === "calls"
        ? "| Codex | First turn conversation calls | 1 | 2 | +1 (+100.0%) | 1 | ❌ |"
        : "| Codex | First turn conversation calls | 1 | 1 | 0 | 1 | ✅ |");
      expect(comment).toContain(regression === "none" ? "stayed within their ceilings" : "exceeded one or more ceilings");
      expect(comment).toContain("<summary>Thread title requests</summary>");
      expect(comment).toContain(`| Default first turn | Codex | 0 B | ${titleBytes + titleCalls} B | 0 | ${titleCalls} |`);
    },
  ), { numRuns: 5, examples: [[300, 1, "none"], [300, 1, "bytes"], [300, 1, "calls"]] });
});

it("requires coherent numeric title traffic in split artifacts", () => {
  for (const traffic of [{ bytes: 1, calls: 0 }, { bytes: 0, calls: 1 }, { bytes: 0, calls: -1 }, { bytes: 100, calls: "1" }]) {
    const current = splitResult(100, 200);
    const mcp = splitMcpResult(100, 200);
    expect(report.validateResult(current)).toBe(current);
    expect(report.validateMcpResult(mcp)).toBe(mcp);
    current.results[0].title.first = traffic;
    mcp.thirdParty.first.title = traffic;
    expect(report.validateResult(current)).toBeUndefined();
    expect(report.validateMcpResult(mcp)).toBeUndefined();
    mcp.thirdParty.first.title = { bytes: 0, calls: 0 };
    mcp.toolUse[0].title = traffic;
    expect(report.validateMcpResult(mcp)).toBeUndefined();
  }
});

it("shows missing baselines, fallback baselines and changes to the ceilings", () => {
  const current = result(100, 200);
  expect(report.renderComment({ current, source, runUrl })).toContain("baseline is unavailable");
  const baseline = result(100, 200);
  baseline.results[0].ceilings.firstCalls = 2;
  const comment = report.renderComment({
    current, source, runUrl, baseline, baselineRun: { id: 10, sha: mainSha }, exactBase: false,
  });
  expect(comment).toContain("latest available successful");
  expect(comment).toContain("First turn model calls from 2 to 1");
  expect(comment).toContain(runUrl(10));
});

it("requires every provider and rejects a primary body larger than its whole turn", () => {
  const current = result(105, 200, 330);
  expect(report.validateResult(current)).toBe(current);
  expect(report.validateResult({ ...current, results: current.results.slice(0, 2) })).toBeUndefined();
  expect(report.validateResult({ ...current, version: 1 })).toBeUndefined();
  expect(report.validateResult({ ...current, baseSha: "main" })).toBeUndefined();
  current.results[2].observed.firstPrimaryBytes += 1;
  expect(report.validateResult(current)).toBeUndefined();
});

it("selects each artifact independently from the completed attempt", () => {
  const kinds = ["default", "mcp", "wire", "hydration"];
  const names = {
    default: "model-request-results",
    mcp: "model-request-mcp-results",
    wire: "model-request-five-turn-results",
    hydration: "federation-hydration-results",
  };
  fc.assert(fc.property(
    fc.array(fc.subarray(kinds), { minLength: 1, maxLength: 8 }),
    (reruns) => {
      const artifacts = [];
      const completed = new Map();
      for (const [index, uploads] of [kinds, ...reruns].entries()) {
        const attempt = index + 1;
        for (const kind of uploads) {
          const id = attempt * 100 + kinds.indexOf(kind);
          artifacts.unshift({ id, name: `${names[kind]}-attempt-${attempt}`, size_in_bytes: 500 });
          completed.set(`${attempt}:${kind}`, id);
        }
        // GitHub retains prior uploads under the same run ID. A redelivery
        // can describe only what that attempt uploaded for each kind.
        for (let delivered = attempt; delivered > 0; delivered--) {
          for (const kind of kinds) {
            expect(report.findAttemptArtifact(artifacts, delivered, kind)?.id).toBe(completed.get(`${delivered}:${kind}`));
          }
        }
      }
    },
  ), { examples: [[[[], ["mcp", "hydration"], ["default", "wire"]]]] });
});

it("matches MCP catalog deltas to the same provider, turn and metric in historical uploads", () => {
  fc.assert(fc.property(
    fc.tuple(...Array.from({ length: 5 }, () => fc.integer({ min: 1, max: 400 }))),
    fc.boolean(),
    ([base, current, baselineTools, currentTools, followUp], reversed) => {
      const currentMcp = mcpResult(401, current, 402);
      const baselineMcp = legacyMcpResult(403, base, 404);
      for (const [artifact, bytes, tools] of [[currentMcp, current, currentTools], [baselineMcp, base, baselineTools]]) {
        const claude = artifact.results.find(({ provider }) => provider === "claude");
        Object.assign(claude.first, { bytes: bytes + 400, primaryBytes: bytes + 400, toolBytes: 400 });
        Object.assign(claude.next, { bytes: followUp + 400, primaryBytes: followUp + 400, toolBytes: tools });
      }
      if (reversed) baselineMcp.results.reverse();
      expect(report.validateMcpResult(currentMcp)).toBe(currentMcp);
      expect(report.validateMcpResult(baselineMcp)).toBe(baselineMcp);
      const comment = report.renderComment({
        current: result(110, 120), currentMcp, baseline: result(119, 130), baselineMcp,
        source, baselineRun: { id: 10, sha: mainSha }, exactBase: true, runUrl,
      }).split("### 240 configured MCP tools")[1];
      expect(comment).toContain(`| Claude | First turn total body bytes | ${base + 400} B | ${current + 400} B |`);
      expect(comment).toContain(`| Claude | Follow-up total body bytes | ${followUp + 400} B | ${followUp + 400} B | 0 |`);
      const row = comment.split("\n").find((line) => line.startsWith("| Claude | Follow-up tool definitions |"));
      expect(row).toContain(`| ${baselineTools} B | ${currentTools} B |`);
      expect(row.includes("**+")).toBe(currentTools > baselineTools);
      expect(row.endsWith(currentTools > 40 ? "❌ |" : "✅ |")).toBe(true);
    },
  ), { examples: [[[101, 114, 39, 60, 111], true]] });
});

it("validates legacy and extended MCP artifacts without admitting data from untrusted text fields", () => {
  fc.assert(fc.property(
    fc.constantFrom("bytes", "primaryBytes", "toolBytes", "continuationBytes", "calls", "roundTripCalls"),
    fc.constantFrom(null, "| @owner", ["9"], {}, 1.5, Number.MAX_SAFE_INTEGER + 1, -1),
    (key, value) => {
      const legacy = legacyMcpResult(100, 200, 220);
      const extended = mcpResult(100, 200, 220);
      expect(report.validateMcpResult(legacy)).toBe(legacy);
      expect(report.validateMcpResult(extended)).toBe(extended);
      extended.toolUse[0].observed[key] = value;
      expect(report.validateMcpResult(extended)).toBeUndefined();
    },
  ));
  const extended = mcpResult(100, 200, 220);
  extended.results[0].provider = { toString: "codex" };
  expect(report.validateMcpResult(extended)).toBeUndefined();
  extended.results[0].provider = "codex";
  extended.results[1].provider = "codex";
  expect(report.validateMcpResult(extended)).toBeUndefined();
});

it("strictly validates federation hydration schemas, integer bounds, scenario IDs, and backend slugs", () => {
  fc.assert(fc.property(
    fc.constantFrom("observed", "ceilings"),
    fc.constantFrom("decodedBytes", "gzipBytes", "entriesSent", "activityDetailsBytes", "reasoningBodyBytes"),
    fc.constantFrom(-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, null, "| @owner <script>", ["0"]),
    (location, key, invalid) => {
      const valid = hydrationResult({ baseSha: mainSha });
      expect(report.validateHydrationResult(valid)).toBe(valid);
      valid.scenarios[0][location][key] = invalid;
      expect(report.validateHydrationResult(valid)).toBeUndefined();
    },
  ));

  fc.assert(fc.property(
    fc.constantFrom("turns", "entries", "rawDecodedBytes", "rawGzipBytes"),
    fc.constantFrom(0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, null, "5"),
    (key, invalid) => {
      const valid = hydrationResult({ baseSha: null });
      valid.fixture[key] = invalid;
      expect(report.validateHydrationResult(valid)).toBeUndefined();
    },
  ));

  const base = hydrationResult({ baseSha: mainSha });
  expect(report.validateHydrationResult({ ...base, version: 2 })).toBeUndefined();
  expect(report.validateHydrationResult({ ...base, extra: true })).toBeUndefined();
  expect(report.validateHydrationResult({ ...base, baseSha: "main" })).toBeUndefined();
  expect(report.validateHydrationResult({ ...base, scenarios: [] })).toBeUndefined();

  const unknownScenario = hydrationResult({ baseSha: mainSha });
  unknownScenario.scenarios[0].id = "unknown-scenario";
  expect(report.validateHydrationResult(unknownScenario)).toBeUndefined();

  const duplicateScenario = hydrationResult({ baseSha: mainSha });
  duplicateScenario.scenarios[1].id = duplicateScenario.scenarios[0].id;
  expect(report.validateHydrationResult(duplicateScenario)).toBeUndefined();

  const incoherentActivity = hydrationResult({ baseSha: mainSha, acpDecoded: 100, acpActivity: 101 });
  expect(report.validateHydrationResult(incoherentActivity)).toBeUndefined();

  const incoherentReasoning = hydrationResult({ baseSha: mainSha, acpDecoded: 100 });
  incoherentReasoning.scenarios[0].observed.reasoningBodyBytes = 101;
  expect(report.validateHydrationResult(incoherentReasoning)).toBeUndefined();

  for (const badBackend of [
    "", "@owner", "https://evil.test", "acp|evil", "a__b", "codex.evil", "a".repeat(60),
    "a:_b", "c_", "GHSA-1234-5678-9abc", "abcdef1234567", "unallowlisted-backend",
  ]) {
    const invalidBackend = hydrationResult({ baseSha: mainSha });
    invalidBackend.scenarios[0].backends = [badBackend];
    expect(report.validateHydrationResult(invalidBackend)).toBeUndefined();
  }

  for (const goodBackend of ["codex", "claude", "acp", "acp:antigravity", "acp:gemini", "acp:opencode", "acp:claude-code"]) {
    const validBackend = hydrationResult({ baseSha: mainSha });
    validBackend.scenarios[0].backends = [goodBackend];
    expect(report.validateHydrationResult(validBackend)).toBe(validBackend);
  }

  for (const badLabel of ["", "   ", "line1\nline2", "tab\tlabel", "x".repeat(81)]) {
    const invalidLabel = hydrationResult({ baseSha: mainSha });
    invalidLabel.scenarios[0].label = badLabel;
    expect(report.validateHydrationResult(invalidLabel)).toBeUndefined();
  }
});

it("always renders canonical scenario labels and allowlisted backends instead of untrusted PR text", () => {
  const canonicalLabels = {
    "acp-initial": "ACP initial",
    "codex-initial": "Codex initial",
    "revisit-stable": "Revisit stable",
    "revisit-plus-one": "Revisit +1 turn",
    "revisit-metadata-only": "Revisit metadata-only",
    "revisit-active-turn-settle": "Revisit active-turn settle",
  };
  fc.assert(fc.property(
    fc.constantFrom(...Object.keys(canonicalLabels)),
    fc.constantFrom(
      "| @owner <script>alert(1)</script>",
      "[click](https://evil.test)",
      "www.evil.test",
      "ACP\n## Fake heading",
      "Label with `code` and #123",
      "**bold** _italic_ ~strike~",
      "GHSA-1234-5678-9abc",
      "abcdef1234567",
      "Spoofed prose pretending to be github-actions",
    ),
    fc.string({ maxLength: 20 }),
    (scenarioId, untrusted, noise) => {
      const candidate = `${noise}${untrusted}`;
      expect(report.sanitizeHydrationLabel(candidate, scenarioId)).toBe(canonicalLabels[scenarioId]);

      const currentHydration = hydrationResult({ baseSha: mainSha });
      const target = currentHydration.scenarios.find(({ id }) => id === scenarioId);
      target.label = untrusted.replace(/[\r\n]/g, " ");
      target.backends = ["acp:antigravity", "a:_b", "c_", "GHSA-1234-5678-9abc"];
      const comment = report.renderComment({ currentHydration, source, runUrl });
      expect(comment).not.toContain("@owner");
      expect(comment).not.toContain("<script>");
      expect(comment).not.toContain("evil.test");
      expect(comment).not.toContain("## Fake heading");
      expect(comment).not.toContain("GHSA-1234-5678-9abc");
      expect(comment).not.toContain("abcdef1234567");
      expect(comment).not.toContain("Spoofed prose");
      expect(comment).not.toContain("a:_b");
      expect(comment).toContain(`| ${canonicalLabels[scenarioId]} | Antigravity |`);
    },
  ), { examples: [["acp-initial", "www.evil.test", "0"], ["acp-initial", "GHSA-1234-5678-9abc", ""]] });
});

it("never prints identical rounded endpoints for distinct byte ceiling changes", () => {
  fc.assert(fc.property(
    fc.integer({ min: 1_024, max: 2_000_000 }),
    fc.integer({ min: 1, max: 50 }),
    (before, delta) => {
      const after = before + delta;
      const currentHydration = hydrationResult({ baseSha: mainSha });
      const baselineHydration = hydrationResult({ baseSha: null });
      baselineHydration.scenarios[0].ceilings.decodedBytes = before;
      currentHydration.scenarios[0].ceilings.decodedBytes = after;
      const comment = report.renderComment({
        currentHydration, baselineHydration, source, runUrl, exactHydrationBase: true,
      });
      const line = stripDetails(comment).split("\n").find((entry) => entry.includes("ACP initial · Decoded bytes from "));
      expect(line).toBeDefined();
      const [, fromText, toText] = line.match(/from (.+) to (.+)$/) ?? [];
      expect(fromText).toBeTruthy();
      expect(toText).toBeTruthy();
      expect(fromText).not.toBe(toText);
    },
  ), { examples: [[60_000, 10], [1_277_695, 5]] });
});

it("renders identical canonical comments regardless of provider or scenario order in any artifact", () => {
  const wireProviders = ["codex", "claude", "acp:antigravity", "acp:qwen"];
  const makeWire = () => wireProviders.map((provider) => ({
    version: 2,
    provider,
    requests: Array(10).fill({
      bytes: 10_000, requestCeiling: 18_000, nativeBytes: 1_000, pwragentBytes: 0, toolBytes: 2_000, toolCeiling: 3_000,
    }),
  }));
  const canonical = report.renderComment({
    current: { ...splitResult(100, 200), baseSha: mainSha },
    baseline: splitResult(100, 200),
    currentMcp: { ...openCodeMcpResult(100, 200), baseSha: mainSha },
    baselineMcp: openCodeMcpResult(100, 200),
    currentWire: makeWire(),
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

  fc.assert(fc.property(
    fc.boolean(), fc.boolean(), fc.boolean(), fc.boolean(), fc.boolean(), fc.boolean(), fc.boolean(),
    (revDef, revBaseDef, revMcp, revBaseMcp, revWire, revHyd, revBaseHyd) => {
      const current = { ...splitResult(100, 200), baseSha: mainSha };
      const baseline = splitResult(100, 200);
      const currentMcp = { ...openCodeMcpResult(100, 200), baseSha: mainSha };
      const baselineMcp = openCodeMcpResult(100, 200);
      const currentWire = makeWire();
      const currentHydration = hydrationResult({ baseSha: mainSha });
      const baselineHydration = hydrationResult({ baseSha: null });

      if (revDef) current.results.reverse();
      if (revBaseDef) baseline.results.reverse();
      if (revMcp) {
        currentMcp.results.reverse();
        currentMcp.toolUse.reverse();
      }
      if (revBaseMcp) {
        baselineMcp.results.reverse();
        baselineMcp.toolUse.reverse();
      }
      if (revWire) currentWire.reverse();
      if (revHyd) currentHydration.scenarios.reverse();
      if (revBaseHyd) baselineHydration.scenarios.reverse();

      const permuted = report.renderComment({
        current, baseline, currentMcp, baselineMcp, currentWire, currentHydration, baselineHydration,
        source,
        baselineRun: { id: 10, sha: mainSha },
        baselineMcpRun: { id: 10, sha: mainSha },
        baselineHydrationRun: { id: 10, sha: mainSha },
        exactBase: true,
        exactMcpBase: true,
        exactHydrationBase: true,
        runUrl,
      });
      expect(permuted).toBe(canonical);
    },
  ), {
    examples: [
      // Counterexamples that previously failed when MCP catalogs and title rows kept raw artifact order.
      [false, false, true, false, false, false, false],
      [true, false, false, false, false, false, false],
    ],
  });

  // Fallback hydration baseline warning still appears even without an explicit baselineHydrationRun object.
  const fallbackComment = report.renderComment({
    currentHydration: hydrationResult({ baseSha: mainSha }),
    baselineHydration: hydrationResult({ baseSha: null }),
    exactHydrationBase: false,
    source,
    runUrl,
  });
  expect(stripDetails(fallbackComment)).toContain("Federation hydration deltas use a recent successful `main` measurement");
});

it("compares federation hydration scenarios against their own baselines regardless of order and surfaces breaches at top level", () => {
  fc.assert(fc.property(
    fc.integer({ min: 0, max: 75_000 }),
    fc.integer({ min: 0, max: 20_000 }),
    fc.integer({ min: 0, max: 500 }),
    fc.integer({ min: 0, max: 75_000 }),
    fc.integer({ min: 0, max: 20_000 }),
    fc.integer({ min: 0, max: 5 }),
    fc.boolean(),
    fc.boolean(),
    (acpDecoded, acpGzip, acpActivityRaw, baseAcpDecoded, baseAcpGzip, revisitEntries, currentReversed, baseReversed) => {
      const acpActivity = Math.min(acpActivityRaw, acpDecoded);
      const currentHydration = hydrationResult({
        baseSha: mainSha, acpDecoded, acpGzip, acpActivity, revisitEntries,
      });
      const baselineHydration = hydrationResult({
        baseSha: null, acpDecoded: baseAcpDecoded, acpGzip: baseAcpGzip, acpActivity: 0, revisitEntries: 0,
      });
      if (currentReversed) currentHydration.scenarios.reverse();
      if (baseReversed) baselineHydration.scenarios.reverse();
      expect(report.validateHydrationResult(currentHydration)).toBe(currentHydration);
      expect(report.validateHydrationResult(baselineHydration)).toBe(baselineHydration);

      const comment = report.renderComment({
        current: { ...splitResult(100, 200), baseSha: mainSha },
        baseline: splitResult(100, 200),
        currentMcp: { ...openCodeMcpResult(100, 200), baseSha: mainSha },
        baselineMcp: openCodeMcpResult(100, 200),
        currentHydration,
        baselineHydration,
        source,
        baselineRun: { id: 10, sha: mainSha },
        baselineMcpRun: { id: 10, sha: mainSha },
        baselineHydrationRun: { id: 10, sha: mainSha },
        exactBase: true,
        exactMcpBase: true,
        exactHydrationBase: true,
        runUrl,
      });

      expect(comment).not.toContain("Infinity");
      expect(comment).not.toContain("NaN");

      const decodedRow = comment.split("\n").find((line) => line.startsWith("| ACP initial | Decoded bytes |"));
      const [, , , baseCol, prCol, , ceilingCol, statusCol] = decodedRow.split("|").map((cell) => cell.trim());
      expect({ baseCol, prCol, ceilingCol, statusCol }).toEqual({
        baseCol: `${baseAcpDecoded.toLocaleString("en-US")} B`,
        prCol: `${acpDecoded.toLocaleString("en-US")} B`,
        ceilingCol: "60,000 B",
        statusCol: acpDecoded <= 60_000 ? "✅" : "❌",
      });

      const hasBreach = acpDecoded > 60_000 || acpGzip > 16_000 || acpActivity > 0 || revisitEntries > 0;
      const topLevel = stripDetails(comment);
      expect(topLevel).toContain(`| Federation hydration | ${hasBreach ? "❌" : "✅"} |`);
      expect(topLevel.includes("**Budget breaches**")).toBe(hasBreach);
      expect(topLevel).not.toContain("| Scenario | Metric |");
      if (acpDecoded > 60_000) expect(topLevel).toContain("❌ **Federation hydration** · ACP initial · Decoded bytes:");
      if (acpGzip > 16_000) expect(topLevel).toContain("❌ **Federation hydration** · ACP initial · Gzip bytes:");
      if (acpActivity > 0) expect(topLevel).toContain("❌ **Federation hydration** · ACP initial · Activity details bytes:");
      if (revisitEntries > 0) expect(topLevel).toContain("❌ **Federation hydration** · Revisit stable · Entries sent:");
    },
  ), {
    examples: [
      [42_000, 12_400, 0, 0, 0, 0, false, true],
      [60_001, 16_001, 10, 42_000, 12_400, 2, true, false],
    ],
  });
});
