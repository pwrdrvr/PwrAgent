export const mainSha = "a".repeat(40);
export const currentSha = "b".repeat(40);
export const source = { sha: currentSha, id: 20, number: 6, attempt: 1, conclusion: "success" };
export const runUrl = (id) => `https://github.com/example/repo/actions/runs/${id}`;
const metric = (bytes) => ({
  firstBytes: bytes, firstCalls: 1, nextBytes: bytes + 10, nextCalls: 1,
  firstPrimaryBytes: bytes, firstInputBytes: 20, firstInstructionBytes: 30, firstToolBytes: 40,
  nextPrimaryBytes: bytes + 10, nextInputBytes: 25, nextInstructionBytes: 30, nextToolBytes: 40,
});
export const result = (codex, claude, antigravity = 150) => ({
  version: 2,
  baseSha: null,
  results: [
    { provider: "codex", observed: metric(codex), ceilings: metric(300) },
    { provider: "claude", observed: metric(claude), ceilings: metric(340) },
    { provider: "acp:antigravity", observed: metric(antigravity), ceilings: metric(380) },
  ],
});

const catalogRow = ({ provider, observed }) => ({
  provider,
  first: { bytes: observed.firstBytes, calls: 1, primaryBytes: observed.firstBytes, inputBytes: 20, instructionBytes: 30, toolBytes: 40 },
  next: { bytes: observed.nextBytes, calls: 1, primaryBytes: observed.nextBytes, inputBytes: 20, instructionBytes: 30, toolBytes: 40 },
  ceilings: { firstBytes: 300, firstCalls: 1, firstToolBytes: 40, nextBytes: 310, nextCalls: 1, nextToolBytes: 40 },
  fullSchemasAdvertised: [false, false],
});
const toolUseRow = ({ provider }) => ({
  provider,
  observed: { bytes: 529, primaryBytes: 200, toolBytes: 40, continuationBytes: 325, calls: 3, roundTripCalls: 2 },
  ceilings: { bytes: 600, primaryBytes: 250, toolBytes: 45, continuationBytes: 400, calls: 3, roundTripCalls: 2 },
});
export const legacyMcpResult = (codex, claude, antigravity) => ({
  version: 1, results: result(codex, claude, antigravity).results.map(catalogRow),
});
export const mcpResult = (codex, claude, antigravity) => {
  const { results } = legacyMcpResult(codex, claude, antigravity);
  const thirdParty = { ...catalogRow(result(120, 200).results[0]), provider: "codex:kimi-k3" };
  return { version: 2, results, thirdParty, toolUse: [...results, thirdParty].map(toolUseRow) };
};

const noTitle = { bytes: 0, calls: 0 };
export const splitResult = (...sizes) => {
  const legacy = result(...sizes);
  return { ...legacy, version: 3, results: legacy.results.map((row) => ({
    ...row, title: { first: { ...noTitle }, next: { ...noTitle } },
  })) };
};

export const splitMcpResult = (...sizes) => {
  const legacy = mcpResult(...sizes);
  const catalog = (row) => ({
    ...row, first: { ...row.first, title: { ...noTitle } }, next: { ...row.next, title: { ...noTitle } },
  });
  return {
    ...legacy, version: 5, baseSha: null, antigravityNative: false,
    results: legacy.results.map(catalog), thirdParty: catalog(legacy.thirdParty),
    toolUse: [...legacy.toolUse, toolUseRow({ provider: "codex:custom-default" })]
      .map((row) => ({ ...row, title: { ...noTitle } })),
  };
};

export const hydrationResult = ({
  baseSha = null,
  acpDecoded = 42_000,
  acpGzip = 12_400,
  acpActivity = 0,
  codexDecoded = 28_000,
  codexGzip = 8_200,
  revisitDecoded = 420,
  revisitGzip = 260,
  revisitEntries = 0,
} = {}) => ({
  version: 1,
  baseSha,
  fixture: {
    turns: 5,
    entries: 110,
    rawDecodedBytes: 1_277_695,
    rawGzipBytes: 392_997,
  },
  scenarios: [
    {
      id: "acp-initial",
      label: "ACP initial",
      backends: ["acp:antigravity"],
      observed: {
        decodedBytes: acpDecoded, gzipBytes: acpGzip, entriesSent: 110,
        activityDetailsBytes: acpActivity, reasoningBodyBytes: 0,
      },
      ceilings: {
        decodedBytes: 60_000, gzipBytes: 16_000, entriesSent: 110,
        activityDetailsBytes: 0, reasoningBodyBytes: 0,
      },
      deferrals: { activities: 18, reasonings: 6 },
    },
    {
      id: "codex-initial",
      label: "Codex initial",
      backends: ["codex"],
      observed: {
        decodedBytes: codexDecoded, gzipBytes: codexGzip, entriesSent: 110,
        activityDetailsBytes: 0, reasoningBodyBytes: 0,
      },
      ceilings: {
        decodedBytes: 40_000, gzipBytes: 12_000, entriesSent: 110,
        activityDetailsBytes: 0, reasoningBodyBytes: 0,
      },
      deferrals: { activities: 0, reasonings: 0 },
    },
    {
      id: "revisit-stable",
      label: "Revisit stable",
      backends: ["acp:antigravity", "codex"],
      observed: {
        decodedBytes: revisitDecoded, gzipBytes: revisitGzip, entriesSent: revisitEntries,
        activityDetailsBytes: 0, reasoningBodyBytes: 0,
      },
      ceilings: {
        decodedBytes: 1_024, gzipBytes: 512, entriesSent: 0,
        activityDetailsBytes: 0, reasoningBodyBytes: 0,
      },
      deferrals: { activities: 0, reasonings: 0 },
    },
    {
      id: "revisit-plus-one",
      label: "Revisit +1 turn",
      backends: ["acp:antigravity"],
      observed: {
        decodedBytes: 5_100, gzipBytes: 1_800, entriesSent: 12,
        activityDetailsBytes: 0, reasoningBodyBytes: 0,
      },
      ceilings: {
        decodedBytes: 8_192, gzipBytes: 3_072, entriesSent: 20,
        activityDetailsBytes: 0, reasoningBodyBytes: 0,
      },
      deferrals: { activities: 2, reasonings: 1 },
    },
    {
      id: "revisit-metadata-only",
      label: "Revisit metadata-only",
      backends: ["acp:antigravity"],
      observed: {
        decodedBytes: 610, gzipBytes: 310, entriesSent: 0,
        activityDetailsBytes: 0, reasoningBodyBytes: 0,
      },
      ceilings: {
        decodedBytes: 1_024, gzipBytes: 512, entriesSent: 0,
        activityDetailsBytes: 0, reasoningBodyBytes: 0,
      },
      deferrals: { activities: 0, reasonings: 0 },
    },
    {
      id: "revisit-active-turn-settle",
      label: "Revisit active-turn settle",
      backends: ["acp:antigravity"],
      observed: {
        decodedBytes: 6_200, gzipBytes: 2_100, entriesSent: 14,
        activityDetailsBytes: 0, reasoningBodyBytes: 0,
      },
      ceilings: {
        decodedBytes: 10_240, gzipBytes: 4_096, entriesSent: 25,
        activityDetailsBytes: 0, reasoningBodyBytes: 0,
      },
      deferrals: { activities: 3, reasonings: 1 },
    },
  ],
});

export const openCodeRoutes = ["acp:opencode:kimi-k3", "acp:opencode:deepseek-v4.1-flash-fast"];
export const openCodeMcpResult = (...sizes) => {
  const { results, toolUse, thirdParty, ...metadata } = splitMcpResult(...sizes);
  return {
    ...metadata, version: 6,
    results: [...results, ...openCodeRoutes.map((provider) => ({ ...structuredClone(thirdParty), provider }))],
    toolUse: [...toolUse.slice(0, 3), ...openCodeRoutes.map((provider) => ({ ...toolUseRow({ provider }), title: { ...noTitle } }))],
  };
};
