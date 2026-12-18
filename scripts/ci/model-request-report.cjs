const { execFileSync, spawnSync } = require("node:child_process");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const ARTIFACT = "model-request-results";
const RESULT = "model-request-result.json";
const MCP_ARTIFACT = "model-request-mcp-results";
const MCP_RESULT = "model-request-mcp-result.json";
const WIRE_ARTIFACT = "model-request-five-turn-results";
const WIRE_RESULT = "model-request-five-turn.jsonl";
const HYDRATION_ARTIFACT = "federation-hydration-results";
const HYDRATION_RESULT = "federation-hydration-result.json";
const MARKER = "<!-- pwragent-model-request -->";
const MAX_ARTIFACT_BYTES = 16 * 1024;
const DEFAULT_TITLE_SPLIT_VERSION = 3;
const MCP_TITLE_SPLIT_VERSION = 5;
const GIT_SHA = /^[a-f0-9]{40}$/;
const ANTIGRAVITY = "acp:antigravity";
const PROVIDERS = { codex: "Codex", claude: "Claude", [ANTIGRAVITY]: "Antigravity" };
const SUMMARY_METRICS = {
  firstBytes: "First turn total body bytes",
  firstCalls: "First turn model calls",
  nextBytes: "Follow-up total body bytes",
  nextCalls: "Follow-up model calls",
};
const CONVERSATION_SUMMARY_METRICS = {
  firstBytes: "First turn conversation bytes",
  firstCalls: "First turn conversation calls",
  nextBytes: "Follow-up conversation bytes",
  nextCalls: "Follow-up conversation calls",
};
const TURN_TOTAL_KEYS = Object.keys(SUMMARY_METRICS);
const DETAIL_METRICS = {
  firstPrimaryBytes: "First turn primary body",
  firstInputBytes: "First turn input and history",
  firstInstructionBytes: "First turn instructions",
  firstToolBytes: "First turn tool definitions",
  nextPrimaryBytes: "Follow-up primary body",
  nextInputBytes: "Follow-up input and history",
  nextInstructionBytes: "Follow-up instructions",
  nextToolBytes: "Follow-up tool definitions",
};
const METRICS = { ...SUMMARY_METRICS, ...DETAIL_METRICS };
const METRIC_KEYS = Object.keys(METRICS);
const LARGE_METRICS = {
  firstBytes: SUMMARY_METRICS.firstBytes,
  firstToolBytes: DETAIL_METRICS.firstToolBytes,
  firstCalls: SUMMARY_METRICS.firstCalls,
  nextBytes: SUMMARY_METRICS.nextBytes,
  nextToolBytes: DETAIL_METRICS.nextToolBytes,
  nextCalls: SUMMARY_METRICS.nextCalls,
};
const TURN_KEYS = ["bytes", "calls", "primaryBytes", "inputBytes", "instructionBytes", "toolBytes"];
const TOOL_USE_METRICS = {
  bytes: "Total body bytes",
  primaryBytes: "Largest conversation request",
  toolBytes: "Peak tool definitions",
  continuationBytes: "Continuation body bytes",
  calls: "Total model calls",
  roundTripCalls: "Model calls after tool results",
};
const KIMI = "codex:kimi-k3";
const LEGACY_TOOL_PROVIDERS = { ...PROVIDERS, [KIMI]: "Codex · Kimi K3" };
// The last Codex matrix emitted the default custom provider in tool use
// and five-turn rows, but only Kimi had a thirdParty catalog slot.
const V5_TOOL_PROVIDERS = {
  ...LEGACY_TOOL_PROVIDERS,
  "codex:custom-default": "Codex · DeepSeek V4.1 Flash Fast",
};
const MCP_OPENCODE_VERSION = 6;
const TOOL_USE_PROVIDERS = {
  ...PROVIDERS,
  "acp:opencode:kimi-k3": "OpenCode · Kimi K3",
  "acp:opencode:deepseek-v4.1-flash-fast": "OpenCode · DeepSeek V4.1 Flash Fast",
};
const TOOL_LABELS = { ...V5_TOOL_PROVIDERS, ...TOOL_USE_PROVIDERS };
const WIRE_HARNESSES = {
  "acp:gemini": "Gemini CLI",
  "acp:kimi": "Kimi Code",
  "acp:opencode": "OpenCode",
  "acp:qwen": "Qwen Code",
  "acp:grok": "Grok Build",
};
const WIRE_PROVIDERS = { ...TOOL_USE_PROVIDERS, ...WIRE_HARNESSES };
const LEGACY_WIRE_PROVIDERS = { ...V5_TOOL_PROVIDERS, ...WIRE_HARNESSES };
const WIRE_REQUEST_KEYS = ["bytes", "requestCeiling", "nativeBytes", "pwragentBytes", "toolBytes", "toolCeiling"];
const HYDRATION_SCENARIOS = {
  "acp-initial": "ACP initial",
  "codex-initial": "Codex initial",
  "revisit-stable": "Revisit stable",
  "revisit-plus-one": "Revisit +1 turn",
  "revisit-metadata-only": "Revisit metadata-only",
  "revisit-active-turn-settle": "Revisit active-turn settle",
};
const HYDRATION_BACKENDS = {
  ...LEGACY_TOOL_PROVIDERS,
  ...WIRE_HARNESSES,
  acp: "ACP",
  "acp:claude": "Claude ACP",
  "acp:claude-code": "Claude Code ACP",
  "acp:codex-acp": "Codex ACP",
};
const HYDRATION_FIXTURE_KEYS = ["turns", "entries", "rawDecodedBytes", "rawGzipBytes"];
const HYDRATION_METRICS = {
  decodedBytes: "Decoded bytes",
  gzipBytes: "Gzip bytes",
  entriesSent: "Entries sent",
  activityDetailsBytes: "Activity details bytes",
  reasoningBodyBytes: "Reasoning body bytes",
};
const HYDRATION_METRIC_KEYS = Object.keys(HYDRATION_METRICS);
const HYDRATION_DEFERRAL_KEYS = ["activities", "reasonings"];
const MAX_HYDRATION_LABEL_LENGTH = 80;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function hasKeys(value, keys) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function validBaseSha(value) {
  return value === null || (typeof value === "string" && GIT_SHA.test(value));
}

function validMetrics(value, keys = METRIC_KEYS, min = 1) {
  return hasKeys(value, keys)
    && keys.every((key) => Number.isSafeInteger(value[key]) && value[key] >= min);
}

function validTitleTraffic(value) {
  return hasKeys(value, ["bytes", "calls"])
    && Number.isSafeInteger(value.bytes) && Number.isSafeInteger(value.calls) && value.calls >= 0
    && (value.calls === 0 ? value.bytes === 0 : value.bytes >= value.calls);
}

function validateResult(result) {
  if (!hasKeys(result, ["version", "baseSha", "results"]) || ![2, DEFAULT_TITLE_SPLIT_VERSION].includes(result.version)
    || !validBaseSha(result.baseSha)
    || !Array.isArray(result.results) || result.results.length !== Object.keys(PROVIDERS).length) {
    return undefined;
  }
  const split = result.version === DEFAULT_TITLE_SPLIT_VERSION;
  const rowKeys = ["provider", "observed", "ceilings", ...(split ? ["title"] : [])];
  const seen = new Set();
  for (const row of result.results) {
    if (!hasKeys(row, rowKeys) || typeof row.provider !== "string"
      || !Object.hasOwn(PROVIDERS, row.provider) || seen.has(row.provider) || !validMetrics(row.observed)
      || !validMetrics(row.ceilings)
      || (split && (!hasKeys(row.title, ["first", "next"]) || ![row.title.first, row.title.next].every(validTitleTraffic)))
      || row.observed.firstPrimaryBytes > row.observed.firstBytes
      || row.observed.nextPrimaryBytes > row.observed.nextBytes) {
      return undefined;
    }
    seen.add(row.provider);
  }
  return result;
}

function validRows(rows, providers, validate, complete = true) {
  return Array.isArray(rows) && (!complete || rows.length === Object.keys(providers).length)
    && rows.length <= Object.keys(providers).length
    && new Set(rows.map((row) => row?.provider)).size === rows.length
    && rows.every((row) => typeof row?.provider === "string" && Object.hasOwn(providers, row.provider) && validate(row));
}

function validCatalogRow(row, split) {
  const turnKeys = split ? [...TURN_KEYS, "title"] : TURN_KEYS;
  return hasKeys(row, ["provider", "first", "next", "ceilings", "fullSchemasAdvertised"])
    && typeof row.provider === "string"
    && [row.first, row.next].every((turn) => hasKeys(turn, turnKeys)
      && TURN_KEYS.every((key) => Number.isSafeInteger(turn[key]) && turn[key] > 0)
      && (!split || validTitleTraffic(turn.title))
      && turn.toolBytes <= turn.primaryBytes && turn.primaryBytes <= turn.bytes)
    && validMetrics(row.ceilings, Object.keys(LARGE_METRICS))
    && Array.isArray(row.fullSchemasAdvertised) && row.fullSchemasAdvertised.length === 2
    && row.fullSchemasAdvertised.every((value) => typeof value === "boolean");
}

function validToolUseRow(row, split) {
  const keys = Object.keys(TOOL_USE_METRICS);
  return hasKeys(row, ["provider", "observed", "ceilings", ...(split ? ["title"] : [])]) && typeof row.provider === "string"
    && validMetrics(row.observed, keys) && validMetrics(row.ceilings, keys)
    && (!split || validTitleTraffic(row.title))
    && row.observed.primaryBytes <= row.observed.bytes
    && row.observed.toolBytes <= row.observed.primaryBytes
    && row.observed.continuationBytes < row.observed.bytes
    && row.observed.roundTripCalls < row.observed.calls;
}

function mcpToolProviders(version) {
  if (version >= MCP_OPENCODE_VERSION) return TOOL_USE_PROVIDERS;
  return version === 5 ? V5_TOOL_PROVIDERS : LEGACY_TOOL_PROVIDERS;
}

function validateMcpResult(result) {
  const keys = ["version", "results"];
  switch (result?.version) {
    case 1:
      break;
    case MCP_OPENCODE_VERSION:
      if (!validBaseSha(result.baseSha) || typeof result.antigravityNative !== "boolean") return undefined;
      keys.push("baseSha", "antigravityNative", "toolUse");
      break;
    case MCP_TITLE_SPLIT_VERSION:
    case 4:
      if (!validBaseSha(result.baseSha)) return undefined;
      keys.push("baseSha");
      // Falls through to the route-tagged format.
    case 3:
      if (typeof result.antigravityNative !== "boolean") return undefined;
      keys.push("antigravityNative", "thirdParty", "toolUse");
      break;
    case 2:
      keys.push("thirdParty", "toolUse");
      break;
    default:
      return undefined;
  }
  const split = result.version >= MCP_TITLE_SPLIT_VERSION;
  const modern = result.version >= MCP_OPENCODE_VERSION;
  const catalogProviders = modern ? TOOL_USE_PROVIDERS : PROVIDERS;
  const toolProviders = mcpToolProviders(result.version);
  if (!hasKeys(result, keys)
    || !validRows(result.results, catalogProviders, (row) => validCatalogRow(row, split), result.version < 4)) return undefined;
  if (result.version === 1) return result;
  if (!modern && result.thirdParty !== null && (!validCatalogRow(result.thirdParty, split) || result.thirdParty.provider !== KIMI)) return undefined;
  if (!validRows(result.toolUse, toolProviders, (row) => validToolUseRow(row, split), false)) return undefined;
  if (result.version >= 4 && !result.results.length && !result.thirdParty && !result.toolUse.length) return undefined;
  return result;
}

function wireProviders(rows) {
  return rows[0].version === 1 ? LEGACY_WIRE_PROVIDERS : WIRE_PROVIDERS;
}

function validateWireResult(rows) {
  if (!Array.isArray(rows) || ![1, 2].includes(rows[0]?.version)) return undefined;
  const validRow = (row) => hasKeys(row, ["version", "provider", "requests", ...(row?.testedBase ? ["testedBase"] : [])])
    && row.version === rows[0].version
    && (!row.testedBase || (hasKeys(row.testedBase, ["sha", "ref"]) && typeof row.testedBase.sha === "string"
      && validBaseSha(row.testedBase.sha) && typeof row.testedBase.ref === "string" && Boolean(row.testedBase.ref)))
    && Array.isArray(row.requests) && row.requests.length === 10
    && row.requests.every((request) => hasKeys(request, WIRE_REQUEST_KEYS)
      && WIRE_REQUEST_KEYS.every((key) => Number.isSafeInteger(request[key])
        && request[key] >= (key === "nativeBytes" || key === "pwragentBytes" ? 0 : 1))
      && request.toolBytes <= request.bytes
      && request.toolCeiling === row.requests[0].toolCeiling);
  return validRows(rows, wireProviders(rows), validRow, false) ? rows : undefined;
}

function sanitizeHydrationLabel(_label, scenarioId) {
  // Never emit untrusted fork-PR artifact text into the privileged bot comment.
  return Object.hasOwn(HYDRATION_SCENARIOS, scenarioId) ? HYDRATION_SCENARIOS[scenarioId] : "Scenario";
}

function formatHydrationBackends(backends) {
  if (!Array.isArray(backends) || !backends.length) return "—";
  const labels = [];
  for (const backend of backends) {
    if (typeof backend === "string" && Object.hasOwn(HYDRATION_BACKENDS, backend)) {
      labels.push(HYDRATION_BACKENDS[backend]);
    }
  }
  return labels.length ? labels.join(", ") : "—";
}

function validateHydrationResult(result) {
  if (!hasKeys(result, ["version", "baseSha", "fixture", "scenarios"])
    || result.version !== 1
    || !validBaseSha(result.baseSha)
    || !validMetrics(result.fixture, HYDRATION_FIXTURE_KEYS, 1)
    || !Array.isArray(result.scenarios)
    || result.scenarios.length === 0
    || result.scenarios.length > Object.keys(HYDRATION_SCENARIOS).length) {
    return undefined;
  }
  const seen = new Set();
  for (const row of result.scenarios) {
    if (!hasKeys(row, ["id", "label", "backends", "observed", "ceilings", "deferrals"])
      || typeof row.id !== "string" || !Object.hasOwn(HYDRATION_SCENARIOS, row.id) || seen.has(row.id)
      || typeof row.label !== "string" || !row.label.trim()
      || row.label.length > MAX_HYDRATION_LABEL_LENGTH || CONTROL_CHARS.test(row.label)
      || !Array.isArray(row.backends) || row.backends.length === 0
      || row.backends.length > Object.keys(HYDRATION_BACKENDS).length
      || new Set(row.backends).size !== row.backends.length
      || !row.backends.every((backend) => typeof backend === "string" && Object.hasOwn(HYDRATION_BACKENDS, backend))
      || !validMetrics(row.observed, HYDRATION_METRIC_KEYS, 0)
      || !validMetrics(row.ceilings, HYDRATION_METRIC_KEYS, 0)
      || !validMetrics(row.deferrals, HYDRATION_DEFERRAL_KEYS, 0)
      || row.observed.activityDetailsBytes > row.observed.decodedBytes
      || row.observed.reasoningBodyBytes > row.observed.decodedBytes) {
      return undefined;
    }
    seen.add(row.id);
  }
  return result;
}

function artifactName(kind) {
  if (kind === "wire") return WIRE_ARTIFACT;
  if (kind === "mcp") return MCP_ARTIFACT;
  if (kind === "hydration") return HYDRATION_ARTIFACT;
  return ARTIFACT;
}

function testedMergeBase(cwd = process.cwd()) {
  // Read the commit object directly so both parents are visible in a shallow
  // checkout of GitHub's synthetic merge.
  const commit = execFileSync("git", ["cat-file", "commit", "HEAD"], { cwd, encoding: "utf8" });
  const headers = commit.split("\n\n", 1)[0];
  const parents = [...headers.matchAll(/^parent ([a-f0-9]{40})$/gm)];
  if (parents.length !== 2) throw new Error("Expected CI to test a two-parent PR merge.");
  return parents[0][1];
}

function readArtifact(data, kind = "default") {
  const member = kind === "wire" ? WIRE_RESULT
    : kind === "mcp" ? MCP_RESULT
    : kind === "hydration" ? HYDRATION_RESULT
    : RESULT;
  const bytes = data instanceof ArrayBuffer ? Buffer.from(data) : data;
  if (!Buffer.isBuffer(bytes) || bytes.length > MAX_ARTIFACT_BYTES) return undefined;
  const directory = mkdtempSync(join(tmpdir(), "model-request-report-"));
  try {
    const archive = join(directory, "measurement.zip");
    writeFileSync(archive, bytes);
    // Stream only the known file. No archive entry can write to the workspace.
    const result = spawnSync("/usr/bin/unzip", ["-p", archive, member], {
      encoding: "utf8", maxBuffer: MAX_ARTIFACT_BYTES, timeout: 5_000,
    });
    if (result.status !== 0 || result.error) return undefined;
    if (kind === "wire") return validateWireResult(result.stdout.trim().split("\n").map((line) => JSON.parse(line)));
    if (kind === "hydration") return validateHydrationResult(JSON.parse(result.stdout));
    return (kind === "mcp" ? validateMcpResult : validateResult)(JSON.parse(result.stdout));
  } catch {
    return undefined;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function isCountMetric(metric) {
  return metric === "calls" || metric.endsWith("Calls") || metric === "entriesSent" || metric === "entries";
}

function format(value, metric) {
  if (isCountMetric(metric)) return String(value);
  if (value < 1024) return `${value} B`;
  if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(2)} MiB`;
  return `${(value / 1024).toFixed(1)} KiB`;
}

function formatMetricValue(amount, key, exactBytes = false) {
  return exactBytes && key.toLowerCase().endsWith("bytes")
    ? `${amount.toLocaleString("en-US")} B` : format(amount, key);
}

function impact(current, baseline, metric) {
  if (baseline === undefined) return "—";
  const change = current - baseline;
  if (change === 0) return "0";
  const sign = change > 0 ? "+" : "−";
  const magnitude = `${sign}${format(Math.abs(change), metric)}`;
  return baseline === 0
    ? magnitude
    : `${magnitude} (${sign}${(Math.abs(change) / baseline * 100).toFixed(1)}%)`;
}

function formatValuePair(first, second, key, exactBytes = false) {
  const formattedFirst = formatMetricValue(first, key, exactBytes);
  const formattedSecond = formatMetricValue(second, key, exactBytes);
  if (!exactBytes && first !== second && formattedFirst === formattedSecond && key.toLowerCase().endsWith("bytes")) {
    return [`${first.toLocaleString("en-US")} B`, `${second.toLocaleString("en-US")} B`];
  }
  return [formattedFirst, formattedSecond];
}

function formatBreachPair(value, limit, key, exactBytes = false) {
  const [formattedValue, formattedLimit] = formatValuePair(value, limit, key, exactBytes);
  return `${formattedValue} > ${formattedLimit}`;
}

function renderTable(rows, baselineRows, metrics, {
  exactBytes = false, flagIncreases = false, incomparable = [], subjectColumn = "Provider", rowKey = "provider",
} = {}) {
  const historical = new Map(baselineRows.map((row) => [row[rowKey], row.observed]));
  return [
    `| ${subjectColumn} | Metric | Main baseline | This PR | Impact | PR ceiling | Status |`,
    "| --- | --- | ---: | ---: | ---: | ---: | :---: |",
    ...rows.flatMap((row) => Object.entries(metrics).map(([key, label]) => {
      const value = row.observed[key];
      const base = incomparable.includes(key) ? undefined : historical.get(row[rowKey])?.[key];
      const limit = row.ceilings[key];
      const display = (amount) => formatMetricValue(amount, key, exactBytes);
      const delta = impact(value, base, key);
      return `| ${row.name} | ${label} | ${base === undefined ? "—" : display(base)} | ${display(value)} | ${flagIncreases && value > base ? `**${delta}**` : delta} | ${display(limit)} | ${value <= limit ? "✅" : "❌"} |`;
    })),
  ];
}

function collectRowAlerts(suite, rows, baselineRows, metrics, {
  exactBytes = false, incomparable = [], rowKey = "provider",
} = {}) {
  const historical = new Map(baselineRows.map((row) => [row[rowKey], row.observed]));
  const breaches = [];
  const increases = [];
  for (const row of rows) {
    const rowIncreases = [];
    for (const [key, label] of Object.entries(metrics)) {
      const value = row.observed[key];
      const base = incomparable.includes(key) ? undefined : historical.get(row[rowKey])?.[key];
      const limit = row.ceilings[key];
      if (value > limit) {
        const delta = impact(value, base, key);
        const deltaNote = base === undefined ? "" : ` · Δ ${delta}`;
        breaches.push(`- ❌ **${suite}** · ${row.name} · ${label}: ${formatBreachPair(value, limit, key, exactBytes)}${deltaNote}`);
      } else if (base !== undefined && value > base) {
        rowIncreases.push(`${label} ${impact(value, base, key)}`);
      }
    }
    if (rowIncreases.length) {
      increases.push(`- **${suite}** · ${row.name}: ${rowIncreases.join(", ")}`);
    }
  }
  return { breaches, increases };
}

function catalogTableRow(row) {
  const observed = Object.fromEntries(["first", "next"].flatMap((turn) =>
    ["Bytes", "Calls", "ToolBytes"].map((key) => [turn + key, row[turn][key[0].toLowerCase() + key.slice(1)]])));
  return { ...row, observed, name: TOOL_LABELS[row.provider] };
}

function differentTitleAccounting(current, baseline, version) {
  return baseline && (current.version >= version) !== (baseline.version >= version);
}

function buildDefaultSection(current, baseline, exactBase, runUrl, source) {
  if (!current) {
    return {
      summaryRow: "| Default requests | ⚠️ | No usable measurement |",
      breaches: [],
      increases: [],
      ceilingChanges: [],
      warnings: [`⚠️ [CI](${runUrl(source.id)}) did not produce a usable default model request measurement.`],
      details: [],
    };
  }
  const measurements = new Map(current.results.map((row) => [row.provider, row]));
  const baselineMeasurements = new Map(baseline?.results.map((row) => [row.provider, row]));
  const providers = Object.entries(PROVIDERS);
  const summary = current.version >= DEFAULT_TITLE_SPLIT_VERSION ? CONVERSATION_SUMMARY_METRICS : SUMMARY_METRICS;
  const incomparable = differentTitleAccounting(current, baseline, DEFAULT_TITLE_SPLIT_VERSION) ? TURN_TOTAL_KEYS : [];
  const rows = providers.map(([provider, name]) => ({ ...measurements.get(provider), name }));
  const historical = baseline?.results ?? [];
  const allMetrics = { ...summary, ...DETAIL_METRICS };
  const { breaches, increases } = collectRowAlerts("Default", rows, historical, allMetrics, { incomparable });
  const warnings = [];
  if (!baseline) {
    warnings.push("> A successful, usable default `main` baseline is unavailable. CI still checks the PR ceilings.");
  } else if (!exactBase) {
    warnings.push("> Deltas use the latest available successful `main` measurement. The exact base has no usable measurement.");
  }
  const ceilingChanges = [];
  if (baseline) {
    for (const [provider, name] of providers) {
      const previous = baselineMeasurements.get(provider).ceilings;
      const next = measurements.get(provider).ceilings;
      for (const key of METRIC_KEYS) {
        if (!incomparable.includes(key) && previous[key] !== next[key]) {
          const [fromValue, toValue] = formatValuePair(previous[key], next[key], key);
          ceilingChanges.push(`- ${name} · ${summary[key] ?? DETAIL_METRICS[key]} from ${fromValue} to ${toValue}`);
        }
      }
    }
  }
  const status = breaches.length ? "❌" : "✅";
  const summaryText = breaches.length
    ? `${rows.length} routes · exceeded one or more ceilings (${breaches.length})`
    : `${rows.length} routes stayed within their ceilings`;
  const details = [
    "<details>",
    `<summary>Default outbound model requests (${rows.length} routes · ${breaches.length ? `❌ ${breaches.length} ${breaches.length === 1 ? "breach" : "breaches"}` : "✅ within ceilings"})</summary>`,
    "",
    ...renderTable(rows, historical, summary, { incomparable }),
    "",
    "#### Primary request, input and history, instructions, and tools",
    "",
    ...renderTable(rows, historical, DETAIL_METRICS),
    "",
    "</details>",
  ];
  return {
    summaryRow: `| Default requests | ${status} | ${summaryText} |`,
    breaches,
    increases,
    ceilingChanges,
    warnings,
    details,
  };
}

function buildMcpSection(current, baseline, { exactMcpBase, baselineRun, baselineMcpRun, exactBase } = {}) {
  const warnings = [];
  if (baselineMcpRun && !exactMcpBase && (!baselineRun || baselineRun.id !== baselineMcpRun.id || exactBase)) {
    warnings.push("> MCP deltas use a recent successful `main` measurement. The tested base has no usable MCP measurement or is unavailable.");
  }
  if (!current) {
    warnings.push("> This CI attempt has no usable 240-tool measurement.");
    return {
      summaryRow: "| MCP (240 tools and tool use) | ⚠️ | No usable 240-tool measurement |",
      breaches: [],
      increases: [],
      warnings,
      details: [],
    };
  }
  const options = { exactBytes: true, flagIncreases: true };
  if (!baseline) warnings.push("> The selected main run has no usable 240-tool measurement. Deltas are unavailable.");
  const split = current.version >= MCP_TITLE_SPLIT_VERSION;
  const accountingChanged = differentTitleAccounting(current, baseline, MCP_TITLE_SPLIT_VERSION);
  const catalogMetrics = split ? { ...LARGE_METRICS, ...CONVERSATION_SUMMARY_METRICS } : LARGE_METRICS;
  const catalogOptions = { ...options, incomparable: accountingChanged ? TURN_TOTAL_KEYS : [] };
  const modern = current.version >= MCP_OPENCODE_VERSION;
  const catalogProviders = modern ? TOOL_USE_PROVIDERS : PROVIDERS;
  const toolProviders = mcpToolProviders(current.version);
  const catalogByProvider = new Map(current.results.map((row) => [row.provider, row]));
  const results = Object.keys(catalogProviders).flatMap((provider) =>
    catalogByProvider.has(provider) ? [catalogTableRow(catalogByProvider.get(provider))] : []);
  const availableCatalogs = new Set(results.map(({ provider }) => provider));
  const historicalCatalogs = new Set(baseline?.results.map(({ provider }) => provider));
  const missingCatalogs = Object.entries(catalogProviders).filter(([provider]) => !availableCatalogs.has(provider));
  if (missingCatalogs.length) {
    warnings.push(`> This CI attempt has no 240-tool measurement for ${missingCatalogs.map(([, name]) => name).join(", ")}.`);
  }
  const missingCatalogBaselines = results.filter(({ provider }) => !historicalCatalogs.has(provider));
  if (baseline && missingCatalogBaselines.length) {
    warnings.push(`> The selected main run has no 240-tool measurement for ${missingCatalogBaselines.map(({ name }) => name).join(", ")}.`);
  }

  const catalogs = [...results, ...(current.thirdParty ? [catalogTableRow(current.thirdParty)] : [])];
  const historicalCatalogRows = [
    ...(baseline?.results.map(catalogTableRow) ?? []),
    ...(baseline?.thirdParty ? [catalogTableRow(baseline.thirdParty)] : []),
  ];
  const catalogAlerts = collectRowAlerts("240 MCP tools", catalogs, historicalCatalogRows, catalogMetrics, catalogOptions);
  const breaches = [...catalogAlerts.breaches];
  const increases = [...catalogAlerts.increases];

  for (const { provider, name, fullSchemasAdvertised } of catalogs) {
    const native = provider === ANTIGRAVITY && current.antigravityNative;
    if (provider === ANTIGRAVITY && current.version === 1 && fullSchemasAdvertised.some(Boolean)) {
      warnings.push("> The historical Antigravity artifact recorded eager schemas with an unknown expected route.");
      continue;
    }
    for (const [index, advertised] of fullSchemasAdvertised.entries()) {
      if (advertised && !native) {
        breaches.push(`- ❌ ${name} advertised full fixture schemas on the ${index ? "follow-up" : "first turn"}.`);
      }
      if (!advertised && native) {
        breaches.push(`- ❌ ${name} native stdio exposed no fixture schemas on the ${index ? "follow-up" : "first turn"}.`);
      }
    }
  }

  const details = ["### 240 configured MCP tools", ""];
  if (results.length) {
    details.push(...renderTable(results, baseline?.results.map(catalogTableRow) ?? [], catalogMetrics, catalogOptions), "");
  }
  if (current.antigravityNative) {
    details.push("> Antigravity uses native stdio and is expected to advertise a subset of fixture schemas up front.", "");
  }
  if (!modern) {
    details.push("#### Codex with Kimi K3", "");
    if (current.thirdParty) {
      if (!baseline?.thirdParty) warnings.push("> The selected main run has no Kimi K3 measurement. Deltas are unavailable.");
      details.push(...renderTable([catalogTableRow(current.thirdParty)],
        baseline?.thirdParty ? [catalogTableRow(baseline.thirdParty)] : [], catalogMetrics, catalogOptions), "");
    } else {
      warnings.push("> This CI attempt has no Kimi K3 measurement.");
      details.push("> This CI attempt has no Kimi K3 measurement.", "");
    }
  }

  details.push("### Scripted MCP tool use", "");
  let toolUseCount = 0;
  let hasMissingCases = missingCatalogs.length > 0 || (!modern && !current.thirdParty);
  if (current.toolUse?.length) {
    const available = new Map(current.toolUse.map((row) => [row.provider, row]));
    const historical = new Map(baseline?.toolUse?.map((row) => [row.provider, row]));
    const routeChanged = available.has(ANTIGRAVITY) && historical.has(ANTIGRAVITY)
      && Boolean(current.antigravityNative) !== Boolean(baseline?.antigravityNative);
    const missing = Object.entries(toolProviders).filter(([provider]) => !available.has(provider));
    const missingBaseline = Object.entries(toolProviders).filter(([provider]) => available.has(provider) && !historical.has(provider));
    if (missing.length) {
      hasMissingCases = true;
      warnings.push(`> This CI attempt has no tool-use measurement for ${missing.map(([, name]) => name).join(", ")}.`);
    }
    if (routeChanged) {
      historical.delete(ANTIGRAVITY);
      warnings.push("> Antigravity used a different MCP route from the selected main run. Scripted tool-use deltas are unavailable for that case.");
    }
    if (missingBaseline.length) {
      warnings.push(`> The selected main run has no tool-use measurement for ${missingBaseline.map(([, name]) => name).join(", ")}. Deltas are unavailable for those cases.`);
    }
    if ((current.version >= 4) !== (baseline?.version >= 4)) {
      const affected = [KIMI, ...(!current.antigravityNative ? [ANTIGRAVITY] : [])]
        .filter((provider) => available.has(provider) && historical.has(provider));
      for (const provider of affected) {
        const row = historical.get(provider);
        historical.set(provider, { ...row, observed: { ...row.observed, toolBytes: undefined } });
      }
      if (affected.length) {
        warnings.push(`> Peak tool definition deltas for ${affected.map((provider) => toolProviders[provider]).join(", ")} require matching discovery accounting.`);
      }
    }
    const toolUseMetrics = split ? { ...TOOL_USE_METRICS, bytes: "Total conversation bytes", calls: "Total conversation calls" }
      : TOOL_USE_METRICS;
    const toolUseRows = Object.entries(toolProviders).flatMap(([provider, name]) =>
      available.has(provider) ? [{ ...available.get(provider), name }] : []);
    toolUseCount = toolUseRows.length;
    const toolUseOptions = { ...options, incomparable: accountingChanged ? ["bytes", "calls"] : [] };
    const toolUseAlerts = collectRowAlerts("Scripted MCP tool use", toolUseRows, [...historical.values()], toolUseMetrics, toolUseOptions);
    breaches.push(...toolUseAlerts.breaches);
    increases.push(...toolUseAlerts.increases);
    details.push(
      ...renderTable(toolUseRows, [...historical.values()], toolUseMetrics, toolUseOptions),
      "",
      "Continuations count requests carrying tool results. Peak tool definition bytes include schema-bearing discovery results in the conversation requests.",
    );
  } else {
    hasMissingCases = true;
    warnings.push("> This CI attempt has no scripted tool-use measurements.");
    details.push("> This CI attempt has no scripted tool-use measurements.");
  }

  const status = breaches.length ? "❌" : hasMissingCases ? "⚠️" : "✅";
  const coverage = `${catalogs.length} ${catalogs.length === 1 ? "catalog" : "catalogs"}, ${toolUseCount} tool-use`;
  const statusDetail = breaches.length
    ? `${breaches.length} ${breaches.length === 1 ? "breach" : "breaches"}`
    : hasMissingCases ? "within ceilings (partial coverage)" : "within ceilings";
  const disclosure = [
    "<details>",
    `<summary>240 configured MCP tools and scripted tool use (${coverage} · ${status} ${statusDetail})</summary>`,
    "",
    ...details,
    "",
    "</details>",
  ];
  return {
    summaryRow: `| MCP (240 tools and tool use) | ${status} | ${coverage} · ${statusDetail} |`,
    breaches,
    increases,
    warnings,
    details: disclosure,
  };
}

function buildWireSection(rows) {
  const formatBytes = (value) => value.toLocaleString("en-US");
  const byProvider = new Map(rows.map((row) => [row.provider, row.requests]));
  const table = [
    "### Five-turn model requests",
    "",
    "| Route | First request | First native tools | First PwrAgent tools | A search result | Follow-up | B search result | Reuse result | Peak tool bytes | Tool ceiling | Budgets |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: |",
  ];
  const missing = [];
  const breaches = [];
  let presentCount = 0;
  const providers = wireProviders(rows);
  for (const [provider, label] of Object.entries(providers)) {
    const requests = byProvider.get(provider);
    if (!requests) {
      missing.push(label);
      continue;
    }
    presentCount += 1;
    const first = requests[0];
    const peakTools = Math.max(...requests.map(({ toolBytes }) => toolBytes));
    const cells = [first.bytes, first.nativeBytes, first.pwragentBytes, requests[2].bytes, requests[4].bytes,
      requests[6].bytes, requests[9].bytes, peakTools, first.toolCeiling];
    const requestBreaches = requests.filter((row) => row.bytes > row.requestCeiling);
    const toolBreach = peakTools > first.toolCeiling;
    const withinBudget = requestBreaches.length === 0 && !toolBreach;
    table.push(`| ${label} | ${cells.map(formatBytes).join(" | ")} | ${withinBudget ? "✅" : "❌"} |`);
    if (!withinBudget) {
      const reasons = [];
      if (requestBreaches.length) {
        const worst = requestBreaches.reduce((best, row) => (row.bytes - row.requestCeiling > best.bytes - best.requestCeiling ? row : best));
        reasons.push(`request body ${formatBytes(worst.bytes)} B > ${formatBytes(worst.requestCeiling)} B`);
      }
      if (toolBreach) {
        reasons.push(`peak tools ${formatBytes(peakTools)} B > ${formatBytes(first.toolCeiling)} B`);
      }
      breaches.push(`- ❌ **Five-turn wire** · ${label}: ${reasons.join(", ")}`);
    }
  }
  table.push("", "Sizes are serialized bytes. Search and reuse columns show the model request after the tool result. Peak tool bytes include schema-bearing discovery results. Each request has its own body ceiling in the CI benchmark summary.");
  const warnings = missing.length
    ? [`> No five-turn measurement for ${missing.join(", ")} in this attempt.`]
    : [];
  const totalRoutes = Object.keys(providers).length;
  const status = breaches.length ? "❌" : missing.length ? "⚠️" : "✅";
  const statusDetail = breaches.length
    ? `${breaches.length} ${breaches.length === 1 ? "route" : "routes"} exceeded ceiling`
    : missing.length ? "within ceilings (partial coverage)" : "within ceilings";
  const details = [
    "<details>",
    `<summary>Five-turn model requests (${presentCount}/${totalRoutes} routes · ${status} ${statusDetail})</summary>`,
    "",
    ...table,
    "",
    "</details>",
  ];
  return {
    summaryRow: `| Five-turn wire | ${status} | ${presentCount}/${totalRoutes} routes · ${statusDetail} |`,
    breaches,
    warnings,
    details,
  };
}

function buildHydrationSection(current, baseline, {
  exactHydrationBase, baselineRun, baselineHydrationRun, exactBase,
} = {}) {
  const byId = new Map(current.scenarios.map((row) => [row.id, row]));
  const baselineById = new Map(baseline?.scenarios.map((row) => [row.id, row]));
  const orderedRows = [];
  const missingScenarios = [];
  for (const [id, fallbackLabel] of Object.entries(HYDRATION_SCENARIOS)) {
    const row = byId.get(id);
    if (!row) {
      missingScenarios.push(fallbackLabel);
      continue;
    }
    orderedRows.push({
      ...row,
      name: sanitizeHydrationLabel(row.label, id),
      backendDisplay: formatHydrationBackends(row.backends),
    });
  }
  const historicalRows = baseline ? baseline.scenarios.map((row) => ({
    ...row,
    name: sanitizeHydrationLabel(row.label, row.id),
  })) : [];

  const { breaches, increases } = collectRowAlerts("Federation hydration", orderedRows, historicalRows, HYDRATION_METRICS, {
    exactBytes: false, rowKey: "id",
  });
  const ceilingChanges = [];
  if (baseline) {
    for (const row of orderedRows) {
      const baseRow = baselineById.get(row.id);
      if (!baseRow) continue;
      for (const key of HYDRATION_METRIC_KEYS) {
        if (baseRow.ceilings[key] !== row.ceilings[key]) {
          const [fromValue, toValue] = formatValuePair(baseRow.ceilings[key], row.ceilings[key], key);
          ceilingChanges.push(`- Federation hydration · ${row.name} · ${HYDRATION_METRICS[key]} from ${fromValue} to ${toValue}`);
        }
      }
    }
  }

  const warnings = [];
  if (!baseline) {
    warnings.push("> No `main` Federation hydration baseline is available yet. Deltas will appear once `main` uploads one.");
  } else if (exactHydrationBase === false && (!baselineRun || !baselineHydrationRun || baselineRun.id !== baselineHydrationRun.id || exactBase)) {
    warnings.push("> Federation hydration deltas use a recent successful `main` measurement. The exact base has no usable hydration measurement.");
  }
  if (missingScenarios.length) {
    warnings.push(`> This CI attempt has no Federation hydration measurement for ${missingScenarios.join(", ")}.`);
  }
  if (baseline) {
    const missingBaselines = orderedRows.filter(({ id }) => !baselineById.has(id)).map(({ name }) => name);
    if (missingBaselines.length) {
      warnings.push(`> The selected main run has no Federation hydration measurement for ${missingBaselines.join(", ")}.`);
    }
  }

  const overviewRows = orderedRows.map((row) => {
    const base = baselineById.get(row.id)?.observed;
    const within = HYDRATION_METRIC_KEYS.every((key) => row.observed[key] <= row.ceilings[key]);
    const cell = (key) => {
      const delta = base ? impact(row.observed[key], base[key], key) : "—";
      const val = format(row.observed[key], key);
      const cap = format(row.ceilings[key], key);
      return `${val} / ${cap}${base ? ` · ${delta}` : ""}`;
    };
    const deferrals = `${row.deferrals.activities} act, ${row.deferrals.reasonings} rsn`;
    return `| ${row.name} | ${row.backendDisplay} | ${cell("decodedBytes")} | ${cell("gzipBytes")} | ${cell("entriesSent")} | ${deferrals} | ${within ? "✅" : "❌"} |`;
  });

  const maxDecoded = orderedRows.length ? Math.max(...orderedRows.map(({ observed }) => observed.decodedBytes)) : 0;
  const maxGzip = orderedRows.length ? Math.max(...orderedRows.map(({ observed }) => observed.gzipBytes)) : 0;
  const status = breaches.length ? "❌" : missingScenarios.length ? "⚠️" : "✅";
  const fixtureLabel = `raw ${format(current.fixture.rawDecodedBytes, "bytes")} (${format(current.fixture.rawGzipBytes, "bytes")} gz)`;
  const statusDetail = breaches.length
    ? `${breaches.length} ${breaches.length === 1 ? "breach" : "breaches"}`
    : missingScenarios.length ? "within ceilings (partial coverage)" : "within ceilings";
  const summaryText = `${orderedRows.length} ${orderedRows.length === 1 ? "scenario" : "scenarios"} · ${fixtureLabel} → peak ${format(maxDecoded, "bytes")} (${format(maxGzip, "bytes")} gz) · ${statusDetail}`;

  const details = [
    "<details>",
    `<summary>Federation transcript hydration (${orderedRows.length} ${orderedRows.length === 1 ? "scenario" : "scenarios"} · ${status} ${statusDetail})</summary>`,
    "",
    "### Federation transcript hydration",
    "",
    `Fixture: ${current.fixture.turns} turns, ${current.fixture.entries} entries · raw ${format(current.fixture.rawDecodedBytes, "bytes")} decoded (${format(current.fixture.rawGzipBytes, "bytes")} gzip)`,
    "",
    "| Scenario | Backends | Decoded / ceiling | Gzip / ceiling | Entries / ceiling | Deferrals | Status |",
    "| --- | --- | ---: | ---: | ---: | ---: | :---: |",
    ...overviewRows,
    "",
    "#### Detailed hydration metrics vs main",
    "",
    ...renderTable(orderedRows, historicalRows, HYDRATION_METRICS, {
      exactBytes: true, flagIncreases: true, subjectColumn: "Scenario", rowKey: "id",
    }),
    "",
    "</details>",
  ];

  return {
    summaryRow: `| Federation hydration | ${status} | ${summaryText} |`,
    breaches,
    increases,
    ceilingChanges,
    warnings,
    details,
  };
}

function orderByProviders(rows, providers) {
  const byProvider = new Map(rows.map((row) => [row.provider, row]));
  return Object.keys(providers).flatMap((provider) => byProvider.has(provider) ? [byProvider.get(provider)] : []);
}

function titleTrafficRows(defaultResult, mcpResult) {
  const turns = (scenario, provider, first, next) => [
    { scenario: `${scenario} first turn`, provider, traffic: first },
    { scenario: `${scenario} follow-up`, provider, traffic: next },
  ];
  const defaults = defaultResult?.version >= DEFAULT_TITLE_SPLIT_VERSION
    ? orderByProviders(defaultResult.results, PROVIDERS) : [];
  const catalogs = mcpResult?.version >= MCP_TITLE_SPLIT_VERSION
    ? [...orderByProviders(mcpResult.results, TOOL_LABELS), ...(mcpResult.thirdParty ? [mcpResult.thirdParty] : [])] : [];
  const toolUse = mcpResult?.version >= MCP_TITLE_SPLIT_VERSION
    ? orderByProviders(mcpResult.toolUse, TOOL_LABELS) : [];
  return [
    ...defaults.flatMap(({ provider, title }) => turns("Default", provider, title.first, title.next)),
    ...catalogs.flatMap(({ provider, first, next }) => turns("240 tools", provider, first.title, next.title)),
    ...toolUse.map(({ provider, title }) => ({ scenario: "Scripted MCP tool use", provider, traffic: title })),
  ];
}

function addTitleReport(lines, current, currentMcp, baseline, baselineMcp) {
  const rows = titleTrafficRows(current, currentMcp);
  if (!rows.length) return;
  const key = ({ scenario, provider }) => `${scenario} / ${provider}`;
  const historical = new Map(titleTrafficRows(baseline, baselineMcp).map((row) => [key(row), row.traffic]));
  if (currentMcp?.antigravityNative !== baselineMcp?.antigravityNative) {
    historical.delete(key({ scenario: "Scripted MCP tool use", provider: ANTIGRAVITY }));
  }
  lines.push("<details>", "<summary>Thread title requests</summary>", "",
    "Title requests include PwrAgent helpers and native harness title generation.", "",
    "| Scenario | Provider | Main bytes | PR bytes | Main calls | PR calls |",
    "| --- | --- | ---: | ---: | ---: | ---: |",
    ...rows.map((row) => {
      const previous = historical.get(key(row));
      return `| ${row.scenario} | ${TOOL_LABELS[row.provider]} | ${previous ? format(previous.bytes, "bytes") : "—"} | ${format(row.traffic.bytes, "bytes")} | ${previous?.calls ?? "—"} | ${row.traffic.calls} |`;
    }), "", "</details>", "");
}

function formatBaselines({ baselineRun, baselineMcpRun, baselineHydrationRun }, runUrl) {
  const baselineLink = ({ id, sha }) => `[\`${sha.slice(0, 7)}\`](${runUrl(id)})`;
  const runs = [
    ["Default", baselineRun],
    ["MCP", baselineMcpRun],
    ["Hydration", baselineHydrationRun],
  ].filter(([, run]) => Boolean(run));
  if (!runs.length) return "Baseline unavailable";
  const uniqueIds = new Set(runs.map(([, run]) => run.id));
  if (uniqueIds.size === 1) return `Baseline ${baselineLink(runs[0][1])}`;
  return runs.map(([label, run]) => `${label} baseline ${baselineLink(run)}`).join(" · ");
}

function renderComment({
  current, currentMcp, currentWire, currentHydration,
  baseline, baselineMcp, baselineHydration,
  source, baselineRun, baselineMcpRun, baselineHydrationRun,
  exactBase, exactMcpBase, exactHydrationBase, runUrl,
}) {
  const hasMeasurement = Boolean(current || currentMcp || currentWire || currentHydration);
  const stamp = `<!-- model-request-run ${source.sha} ${source.number} ${source.attempt} ${hasMeasurement ? "result" : "missing"} -->`;
  const lines = [MARKER, stamp, "## Model request impact", ""];
  const sourceLink = `[\`${source.sha.slice(0, 7)}\`](${runUrl(source.id)})`;
  if (!hasMeasurement) {
    lines.push(`⚠️ [CI](${runUrl(source.id)}) did not produce a usable model request measurement for \`${source.sha.slice(0, 7)}\`.`);
    return lines.join("\n");
  }

  const defaultSection = buildDefaultSection(current, baseline, exactBase, runUrl, source);
  const mcpSection = buildMcpSection(currentMcp, baselineMcp, { exactMcpBase, baselineRun, baselineMcpRun, exactBase });
  const wireSection = currentWire ? buildWireSection(currentWire) : null;
  const hydrationSection = currentHydration
    ? buildHydrationSection(currentHydration, baselineHydration, { exactHydrationBase, baselineRun, baselineHydrationRun, exactBase })
    : null;

  const sections = [defaultSection, mcpSection, wireSection, hydrationSection].filter(Boolean);

  lines.push("| Suite | Status | Summary |", "| --- | :---: | --- |");
  for (const section of sections) {
    lines.push(section.summaryRow);
  }
  lines.push("");

  const breaches = sections.flatMap((section) => section.breaches);
  if (breaches.length) {
    lines.push("**Budget breaches**", "", ...breaches, "");
  }

  const increases = sections.flatMap((section) => section.increases ?? []);
  if (increases.length) {
    lines.push("**Increases vs main**", "", ...increases, "");
  }

  const ceilingChanges = sections.flatMap((section) => section.ceilingChanges ?? []);
  if (ceilingChanges.length) {
    lines.push("**Ceiling changes**", "", ...ceilingChanges, "");
  }

  const missingSplitComparisons = [
    ["default", current, baseline, DEFAULT_TITLE_SPLIT_VERSION],
    ["MCP", currentMcp, baselineMcp, MCP_TITLE_SPLIT_VERSION],
  ].filter(([, artifact, base, version]) => artifact && differentTitleAccounting(artifact, base, version))
    .map(([name]) => name);
  const warnings = [
    ...(missingSplitComparisons.length
      ? [`> Total-byte, call, and title comparisons are unavailable for ${missingSplitComparisons.join(" and ")} measurements. Historical totals combine both.`]
      : []),
    ...sections.flatMap((section) => section.warnings),
  ];
  if (warnings.length) {
    lines.push(...warnings, "");
  }

  for (const section of sections) {
    if (section.details.length) lines.push(...section.details, "");
  }
  addTitleReport(lines, current, currentMcp, baseline, baselineMcp);

  const legacy = (current && current.version < DEFAULT_TITLE_SPLIT_VERSION) || (currentMcp && currentMcp.version < MCP_TITLE_SPLIT_VERSION);
  const artifactNotes = [
    ...(currentMcp ? [`\`${MCP_ARTIFACT}-attempt-${source.attempt}\``] : []),
    ...(currentHydration ? [`\`${HYDRATION_ARTIFACT}-attempt-${source.attempt}\``] : []),
  ];
  lines.push(
    "<details>",
    "<summary>Methodology</summary>",
    "",
    "Real agent processes sent these HTTP request bodies to local fake model endpoints. "
      + (legacy ? "Legacy totals include PwrAgent and native title generation. " : "")
      + "Conversation totals include continuations. First turn and follow-up breakdowns measure JSON fields in the primary conversation request. Bold deltas mark increases in the MCP and hydration tables.",
    ...(artifactNotes.length ? ["", `Artifacts in the [CI run](${runUrl(source.id)}): ${artifactNotes.join(", ")}.`] : []),
    "",
    "</details>",
    "",
  );

  const baselines = formatBaselines({ baselineRun, baselineMcpRun, baselineHydrationRun }, runUrl);
  lines.push(`${baselines} · PR ${sourceLink} · CI attempt ${source.attempt} · ${source.conclusion}`);
  return lines.join("\n");
}

function matchesPull(pull, source, repositoryId) {
  return pull.state === "open" && pull.base.repo?.id === repositoryId
    && pull.head.repo?.id === source.head_repository?.id
    && pull.head.ref === source.head_branch && pull.head.sha === source.head_sha;
}

async function findPull(github, context, source) {
  const repositoryId = context.payload.repository.id;
  if (!source.head_repository?.id || !source.head_branch || !GIT_SHA.test(source.head_sha)) return undefined;
  const associated = source.pull_requests ?? [];
  if (associated.length === 1) {
    const [association] = associated;
    const { data: pull } = await github.rest.pulls.get({ ...context.repo, pull_number: association.number });
    return matchesPull(pull, source, repositoryId) && (!association.base?.ref || pull.base.ref === association.base.ref)
      ? pull : undefined;
  }
  // workflow_run commonly omits the association for fork branches.
  const pulls = await github.paginate(github.rest.pulls.list, {
    ...context.repo, state: "open", head: `${source.head_repository.owner.login}:${source.head_branch}`,
    per_page: 100,
  });
  const matching = pulls.filter((pull) => matchesPull(pull, source, repositoryId));
  return matching.length === 1 ? matching[0] : undefined;
}

function findAttemptArtifact(artifacts, attempt, kind = "default") {
  const name = `${artifactName(kind)}-attempt-${attempt}`;
  return artifacts.find((artifact) => artifact.name === name && !artifact.expired
    && artifact.size_in_bytes > 0 && artifact.size_in_bytes <= MAX_ARTIFACT_BYTES);
}

const ARTIFACT_LIST_PAGE_SIZE = 100;

async function listRunArtifacts(github, repo, run, core) {
  if (!Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1) return { artifacts: null, truncated: false, failed: false };
  try {
    const { data } = await github.rest.actions.listWorkflowRunArtifacts({
      ...repo, run_id: run.id, per_page: ARTIFACT_LIST_PAGE_SIZE,
    });
    const artifacts = data.artifacts ?? [];
    const truncated = artifacts.length >= ARTIFACT_LIST_PAGE_SIZE
      || (Number.isSafeInteger(data.total_count) && data.total_count > artifacts.length);
    return { artifacts, truncated, failed: false };
  } catch {
    core.info(`Could not read model request artifact for run ${run.id} attempt ${run.run_attempt}.`);
    return { artifacts: null, truncated: false, failed: true };
  }
}

async function downloadMeasurement(github, repo, run, core, kind = "default", runListing = null) {
  if (!Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1) return undefined;
  if (runListing?.failed) return undefined;
  try {
    let artifact = runListing?.artifacts ? findAttemptArtifact(runListing.artifacts, run.run_attempt, kind) : undefined;
    if (!artifact && (!runListing || runListing.truncated)) {
      const { data } = await github.rest.actions.listWorkflowRunArtifacts({
        ...repo, run_id: run.id, name: `${artifactName(kind)}-attempt-${run.run_attempt}`, per_page: ARTIFACT_LIST_PAGE_SIZE,
      });
      artifact = findAttemptArtifact(data.artifacts, run.run_attempt, kind);
    }
    if (!artifact) return undefined;
    const archive = await github.rest.actions.downloadArtifact({
      ...repo, artifact_id: artifact.id, archive_format: "zip",
      request: { signal: AbortSignal.timeout(5_000) },
    });
    return readArtifact(archive.data, kind);
  } catch {
    core.info(`Could not read model request artifact for run ${run.id} attempt ${run.run_attempt}.`);
    return undefined;
  }
}

async function findBaseline(github, repo, source, current, currentMcp, currentHydration, core) {
  const baseSha = current?.baseSha ?? currentMcp?.baseSha ?? currentHydration?.baseSha;
  const runs = async (filters) => {
    const { data } = await github.rest.actions.listWorkflowRuns({
      ...repo, workflow_id: source.workflow_id, branch: "main", event: "push",
      status: "success", per_page: 8, ...filters,
    });
    return data.workflow_runs;
  };
  const [exactRuns, recentRuns] = await Promise.all([
    baseSha ? runs({ head_sha: baseSha }) : [],
    runs({}),
  ]);
  const candidates = new Map([...exactRuns, ...recentRuns].map((run) => [run.id, run]));
  const comparison = {};
  for (const run of candidates.values()) {
    const runListing = await listRunArtifacts(github, repo, run, core);
    const [baseline, baselineMcp, baselineHydration] = await Promise.all([
      current && !comparison.baseline ? downloadMeasurement(github, repo, run, core, "default", runListing) : undefined,
      currentMcp && !comparison.baselineMcp ? downloadMeasurement(github, repo, run, core, "mcp", runListing) : undefined,
      currentHydration && !comparison.baselineHydration ? downloadMeasurement(github, repo, run, core, "hydration", runListing) : undefined,
    ]);
    const selected = { id: run.id, sha: run.head_sha };
    const exact = run.head_sha === baseSha;
    if (baseline?.baseSha === null) {
      Object.assign(comparison, { baseline, baselineRun: selected, exactBase: exact });
    }
    if (baselineMcp && baselineMcp.baseSha == null) {
      Object.assign(comparison, { baselineMcp, baselineMcpRun: selected, exactMcpBase: exact });
    }
    if (baselineHydration?.baseSha === null) {
      Object.assign(comparison, { baselineHydration, baselineHydrationRun: selected, exactHydrationBase: exact });
    }
    if ((!current || comparison.baseline)
      && (!currentMcp || comparison.baselineMcp)
      && (!currentHydration || comparison.baselineHydration)) {
      break;
    }
  }
  return comparison;
}

async function publish({ github, context, core }) {
  const run = context.payload.workflow_run;
  const matchedPull = await findPull(github, context, run);
  if (!matchedPull) return core.info("No unique current pull request matches this CI run.");
  const pullNumber = matchedPull.number;
  const runListing = await listRunArtifacts(github, context.repo, run, core);
  const [measurement, mcpMeasurement, currentWire, hydrationMeasurement] = await Promise.all([
    downloadMeasurement(github, context.repo, run, core, "default", runListing),
    downloadMeasurement(github, context.repo, run, core, "mcp", runListing),
    downloadMeasurement(github, context.repo, run, core, "wire", runListing),
    downloadMeasurement(github, context.repo, run, core, "hydration", runListing),
  ]);
  const current = measurement?.baseSha ? measurement : undefined;
  const currentMcp = mcpMeasurement?.baseSha === null ? undefined : mcpMeasurement;
  const currentHydration = hydrationMeasurement?.baseSha ? hydrationMeasurement : undefined;
  const testedBases = (currentWire ?? []).flatMap(({ testedBase }) => testedBase ? [testedBase] : []);
  const testedShas = [
    current?.baseSha,
    currentMcp?.baseSha,
    currentHydration?.baseSha,
    ...testedBases.map(({ sha }) => sha),
  ].filter(Boolean);
  const matchesTestedBase = (pull) => run.pull_requests?.length === 1 || (
    testedShas.length > 0 && new Set(testedShas).size === 1
    && (testedBases.length > 0 ? testedBases.every(({ ref }) => ref === pull.base.ref) : testedShas[0] === pull.base.sha)
  );
  if (!matchesTestedBase(matchedPull)) return core.info("An unassociated run must identify the base tested for this pull request.");
  const hasMeasurement = Boolean(current || currentMcp || currentWire || currentHydration);
  if (!hasMeasurement && run.conclusion === "success") {
    return core.info("This successful CI attempt has no usable model request measurement.");
  }
  const source = { sha: run.head_sha, id: run.id, number: run.run_number, attempt: run.run_attempt, conclusion: run.conclusion };
  const runUrl = (id) => `https://github.com/${context.repo.owner}/${context.repo.repo}/actions/runs/${id}`;
  const params = { ...context.repo, issue_number: pullNumber };
  const comments = await github.paginate(github.rest.issues.listComments, { ...params, per_page: 100 });
  const existing = comments.find((comment) => comment.user?.login === "github-actions[bot]" && comment.body?.startsWith(MARKER));
  const previous = existing?.body.match(/<!-- model-request-run ([a-f0-9]{40}) (\d+) (\d+) (result|missing) -->/);
  if (previous && previous[1] === source.sha
    && ((!hasMeasurement && previous[4] === "result") || Number(previous[2]) > source.number
      || (Number(previous[2]) === source.number && Number(previous[3]) > source.attempt))) {
    return core.info("The comment already has a newer or more complete measurement for this head.");
  }

  const comparison = current || currentMcp || currentHydration
    ? await findBaseline(github, context.repo, run, current, currentMcp, currentHydration, core)
    : {};
  const body = renderComment({ current, currentMcp, currentWire, currentHydration, source, runUrl, ...comparison });
  const { data: pull } = await github.rest.pulls.get({ ...context.repo, pull_number: pullNumber });
  if (!matchesPull(pull, run, context.payload.repository.id) || pull.base.ref !== matchedPull.base.ref || !matchesTestedBase(pull)) {
    return core.info("The pull request no longer matches this CI run.");
  }
  if (existing) {
    await github.rest.issues.updateComment({ ...context.repo, comment_id: existing.id, body });
  } else {
    await github.rest.issues.createComment({ ...params, body });
  }
}

module.exports = {
  findAttemptArtifact,
  publish,
  readArtifact,
  renderComment,
  sanitizeHydrationLabel,
  testedMergeBase,
  validateHydrationResult,
  validateMcpResult,
  validateResult,
  validateWireResult,
};
