import {
  createFactoryGlobMatcher,
  FACTORY_MANDATORY_ALWAYS_HUMAN_PATHS,
  type FactoryApprovalRecord,
  type FactoryAutopilotMode,
  type FactoryPolicy,
  type FactoryLocalProjectPolicy,
  type FactoryPolicySource,
  type FactoryRiskBand,
  type FactorySeatCount,
  type FactorySeatEvaluation,
} from "@pwragent/shared/factory-autopilot";
import { isFactoryReviewCoverageMode } from "@pwragent/shared/factory-review-coverage";
import {
  FACTORY_WORKFLOW_GATES,
  FACTORY_WORKFLOW_STEP_KINDS,
  MAX_FACTORY_PROMPT_TEXT_LENGTH,
  MAX_FACTORY_WORKFLOW_BADGE_LENGTH,
  MAX_FACTORY_WORKFLOW_NAME_LENGTH,
  MAX_FACTORY_WORKFLOW_STEP_LABEL_LENGTH,
  normalizeWorkflowSteps,
  type FactoryWorkflowGate,
  type FactoryWorkflowStep,
  type FactoryWorkflowStepKind,
} from "@pwragent/shared/factory-workflow";
import {
  FACTORY_REVIEW_DEFAULT_CONCERN_THRESHOLD,
  FACTORY_REVIEW_DEFAULT_DRIFT_THRESHOLD,
  FACTORY_REVIEW_DEFAULT_MAX_AGENT_BATCHES,
  FACTORY_REVIEW_DEFAULT_THRESHOLD,
  FACTORY_REVIEW_MAX_AGENT_BATCHES_LIMIT,
} from "@pwragent/shared/factory-review-triage";

type TomlTable = { [key: string]: TomlValue };
type TomlValue = string | number | boolean | TomlValue[] | TomlTable;

const DEFAULT_DAILY_SPEND_USD = 60;
const DEFAULT_MAX_CONCURRENT_RUNS = 3;
const DEFAULT_SPEC_NEEDED_THRESHOLD = 0.6;
const DEFAULT_REVIEW_MAX_ROUNDS = 3;
const MAX_POLICY_TOML_BYTES = 128 * 1024;

export interface ParsedFactoryPolicy {
  policy: FactoryPolicy;
  warnings: string[];
}

export function defaultFactoryPolicy(source: Omit<FactoryPolicySource, "path">): FactoryPolicy {
  return {
    policySource: source.found ? "repo" : "default",
    riskRouting: { allowGithubApprovedReady: true, allowLowRiskFastPath: true, lowRiskMaxLines: 80, lowRiskMaxFiles: 5 },
    source: { ...source, path: ".pwragent/factory.toml" },
    autopilot: {
      mode: source.found ? "observe" : "off",
      dailySpendUsd: DEFAULT_DAILY_SPEND_USD,
      maxConcurrentRuns: DEFAULT_MAX_CONCURRENT_RUNS,
    },
    intake: {
      label: "factory",
      redMain: false,
    },
    triage: {
      specNeededThreshold: DEFAULT_SPEC_NEEDED_THRESHOLD,
      sensitiveForcesHuman: true,
    },
    verify: {
      commands: [],
      uiPaths: [],
    },
    review: {
      maxRounds: DEFAULT_REVIEW_MAX_ROUNDS,
      laterRounds: "new_diff",
      twoTierEnabled: true,
      maxAgentBatches: FACTORY_REVIEW_DEFAULT_MAX_AGENT_BATCHES,
      threshold: FACTORY_REVIEW_DEFAULT_THRESHOLD,
      concernThreshold: FACTORY_REVIEW_DEFAULT_CONCERN_THRESHOLD,
      driftThreshold: FACTORY_REVIEW_DEFAULT_DRIFT_THRESHOLD,
      tier1Provider: "auto",
    },
    seats: {
      byBand: { low: 0, medium: 1, high: 2 },
      alwaysHuman: [...FACTORY_MANDATORY_ALWAYS_HUMAN_PATHS],
      agentApprovalCounts: false,
    },
  };
}

/**
 * Parses `.pwragent/factory.toml` read from the repository's default branch.
 * Never reads from a PR branch or working tree. Mandatory human-seat paths and
 * `agent_approval_counts = false` are always enforced regardless of TOML input.
 */
export function parseFactoryPolicy(
  rawToml: string | undefined,
  source: { ref: string; commitOid: string; found: boolean },
  local?: FactoryLocalProjectPolicy,
): ParsedFactoryPolicy {
  const warnings: string[] = [];
  const base = defaultFactoryPolicy({
    ...source,
    rawToml: rawToml !== undefined && rawToml.length <= MAX_POLICY_TOML_BYTES ? rawToml : undefined,
  });
  base.policySource = source.found ? "repo" : local ? "local" : "default";
  base.riskRouting = { ...base.riskRouting, ...local?.riskRouting };
  base.preferredBackend = local?.preferredBackend;
  if (local?.autopilotMode) base.autopilot.mode = local.autopilotMode;
  if (local?.linearTeam) base.intake.linearTeam = local.linearTeam;
  if (local?.reviewPolicy) {
    const { requiredReviewers, ...review } = local.reviewPolicy;
    Object.assign(base.review, review);
    for (const band of ["low", "medium", "high"] as const) {
      const required = typeof requiredReviewers === "number" ? requiredReviewers : requiredReviewers?.[band];
      if (required !== undefined) base.seats.byBand[band] = required;
    }
  }
  if (!source.found || rawToml === undefined) {
    return { policy: base, warnings };
  }
  if (rawToml.length > MAX_POLICY_TOML_BYTES) {
    base.autopilot.mode = "observe";
    warnings.push(".pwragent/factory.toml exceeds 128 KiB; falling back to observe defaults.");
    return { policy: base, warnings };
  }

  let root: TomlTable;
  try {
    root = parseToml(rawToml);
  } catch (error) {
    base.autopilot.mode = "observe";
    const detail = error instanceof Error ? error.message : "malformed TOML";
    warnings.push(`Could not parse .pwragent/factory.toml (${detail}); falling back to observe defaults.`);
    return { policy: base, warnings };
  }

  const autopilot = asTable(root.autopilot);
  if (typeof autopilot?.preferred_backend === "string") base.preferredBackend = autopilot.preferred_backend;
  const routing = asTable(root.risk_routing);
  if (routing) {
    if (typeof routing.allow_github_approved_ready === "boolean") base.riskRouting.allowGithubApprovedReady = routing.allow_github_approved_ready;
    if (typeof routing.allow_low_risk_fast_path === "boolean") base.riskRouting.allowLowRiskFastPath = routing.allow_low_risk_fast_path;
    for (const [key, field] of [["low_risk_max_lines", "lowRiskMaxLines"], ["low_risk_max_files", "lowRiskMaxFiles"]] as const) {
      const value = routing[key];
      if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) base.riskRouting[field] = value;
    }
  }
  if (autopilot) {
    const mode = parseMode(autopilot.mode, warnings);
    if (autopilot.mode !== undefined) base.autopilot.mode = mode ?? "observe";
    if (typeof autopilot.daily_spend_usd === "number" && Number.isFinite(autopilot.daily_spend_usd) && autopilot.daily_spend_usd >= 0) {
      base.autopilot.dailySpendUsd = Math.round(autopilot.daily_spend_usd * 100) / 100;
    } else if (autopilot.daily_spend_usd !== undefined) {
      warnings.push("autopilot.daily_spend_usd must be a non-negative number; using default.");
    }
    if (typeof autopilot.max_concurrent_runs === "number" && Number.isInteger(autopilot.max_concurrent_runs)
      && autopilot.max_concurrent_runs >= 1 && autopilot.max_concurrent_runs <= 20) {
      base.autopilot.maxConcurrentRuns = autopilot.max_concurrent_runs;
    } else if (autopilot.max_concurrent_runs !== undefined) {
      warnings.push("autopilot.max_concurrent_runs must be an integer between 1 and 20; using default.");
    }
  }

  const intake = asTable(root.intake);
  if (intake) {
    if (typeof intake.linear_team === "string" && intake.linear_team.trim()) {
      base.intake.linearTeam = intake.linear_team.trim();
    }
    if (typeof intake.label === "string" && intake.label.trim()) {
      base.intake.label = intake.label.trim();
    }
    if (typeof intake.red_main === "boolean") {
      base.intake.redMain = intake.red_main;
    }
  }

  const triage = asTable(root.triage);
  if (triage) {
    if (typeof triage.spec_needed_threshold === "number" && Number.isFinite(triage.spec_needed_threshold)
      && triage.spec_needed_threshold >= 0 && triage.spec_needed_threshold <= 1) {
      base.triage.specNeededThreshold = triage.spec_needed_threshold;
    } else if (triage.spec_needed_threshold !== undefined) {
      warnings.push("triage.spec_needed_threshold must be between 0 and 1; using default 0.60.");
    }
    if (typeof triage.sensitive_forces_human === "boolean") {
      base.triage.sensitiveForcesHuman = triage.sensitive_forces_human;
    }
  }

  const verify = asTable(root.verify);
  if (verify) {
    const commands = asStringArray(verify.commands);
    if (commands) base.verify.commands = commands;
    const uiPaths = asStringArray(verify.ui_paths);
    if (uiPaths) base.verify.uiPaths = uiPaths;
  }

  const review = asTable(root.review);
  if (review) {
    if (typeof review.max_rounds === "number" && Number.isInteger(review.max_rounds) && review.max_rounds >= 0) {
      if (review.max_rounds > DEFAULT_REVIEW_MAX_ROUNDS) {
        warnings.push(`review.max_rounds is capped at ${DEFAULT_REVIEW_MAX_ROUNDS}.`);
      }
      base.review.maxRounds = Math.min(DEFAULT_REVIEW_MAX_ROUNDS, review.max_rounds);
    } else if (review.max_rounds !== undefined) {
      warnings.push("review.max_rounds must be a non-negative integer; using default 3.");
    }
    if (review.later_rounds === "new_diff" || review.later_rounds === "full_diff") {
      base.review.laterRounds = review.later_rounds;
    } else if (review.later_rounds !== undefined) {
      warnings.push('review.later_rounds must be "new_diff" or "full_diff"; using "new_diff".');
    }
    if (isFactoryReviewCoverageMode(review.coverage)) {
      base.review.coverage = review.coverage;
    } else if (review.coverage !== undefined) {
      warnings.push('review.coverage must be "substantial" or "exact_head"; using "substantial".');
    }
    if (typeof review.two_tier_enabled === "boolean") {
      base.review.twoTierEnabled = review.two_tier_enabled;
    } else if (review.two_tier_enabled !== undefined) {
      warnings.push("review.two_tier_enabled must be a boolean; using default true.");
    }
    if (
      typeof review.max_agent_batches === "number"
      && Number.isInteger(review.max_agent_batches)
      && review.max_agent_batches >= 1
    ) {
      if (review.max_agent_batches > FACTORY_REVIEW_MAX_AGENT_BATCHES_LIMIT) {
        warnings.push(`review.max_agent_batches is capped at ${FACTORY_REVIEW_MAX_AGENT_BATCHES_LIMIT}.`);
      }
      base.review.maxAgentBatches = Math.min(FACTORY_REVIEW_MAX_AGENT_BATCHES_LIMIT, review.max_agent_batches);
    } else if (review.max_agent_batches !== undefined) {
      warnings.push(`review.max_agent_batches must be a positive integer; using default ${FACTORY_REVIEW_DEFAULT_MAX_AGENT_BATCHES}.`);
    }
    if (
      typeof review.threshold === "number"
      && Number.isFinite(review.threshold)
      && review.threshold >= 0
      && review.threshold <= 1
    ) {
      base.review.threshold = Math.round(review.threshold * 100) / 100;
    } else if (review.threshold !== undefined) {
      warnings.push(`review.threshold must be between 0 and 1; using default ${FACTORY_REVIEW_DEFAULT_THRESHOLD.toFixed(2)}.`);
    }
    if (
      typeof review.concern_threshold === "number"
      && Number.isFinite(review.concern_threshold)
      && review.concern_threshold >= 0
      && review.concern_threshold <= 1
    ) {
      base.review.concernThreshold = Math.round(review.concern_threshold * 100) / 100;
    } else if (review.concern_threshold !== undefined) {
      warnings.push(`review.concern_threshold must be between 0 and 1; using default ${FACTORY_REVIEW_DEFAULT_CONCERN_THRESHOLD.toFixed(2)}.`);
    }
    if (
      typeof review.drift_threshold === "number"
      && Number.isFinite(review.drift_threshold)
      && review.drift_threshold >= 0
      && review.drift_threshold <= 1
    ) {
      base.review.driftThreshold = Math.round(review.drift_threshold * 100) / 100;
    } else if (review.drift_threshold !== undefined) {
      warnings.push(`review.drift_threshold must be between 0 and 1; using default ${FACTORY_REVIEW_DEFAULT_DRIFT_THRESHOLD.toFixed(2)}.`);
    }
    if (
      review.tier1_provider === "auto"
      || review.tier1_provider === "local_clef"
      || review.tier1_provider === "typesafe_jev"
      || review.tier1_provider === "openai_decisions"
    ) {
      base.review.tier1Provider = review.tier1_provider;
    } else if (review.tier1_provider !== undefined) {
      warnings.push('review.tier1_provider must be "auto", "local_clef", "typesafe_jev", or "openai_decisions"; using "auto".');
    }
  }

  const seats = asTable(root.seats);
  if (seats) {
    const byBand = asTable(seats.by_band) ?? seats;
    for (const band of ["low", "medium", "high"] as const) {
      const value = byBand[band];
      if (value === 0 || value === 1 || value === 2) {
        base.seats.byBand[band] = value;
      } else if (value !== undefined) {
        warnings.push(`seats.${band} must be 0, 1, or 2; using default.`);
      }
    }
    const extraAlwaysHuman = asStringArray(seats.always_human);
    if (extraAlwaysHuman) {
      const merged = new Set<string>(FACTORY_MANDATORY_ALWAYS_HUMAN_PATHS);
      for (const pattern of extraAlwaysHuman) merged.add(pattern);
      base.seats.alwaysHuman = [...merged];
    }
    if (seats.agent_approval_counts === true) {
      warnings.push("seats.agent_approval_counts is fixed to false and cannot be enabled.");
    }
  }

  const workflow = asTable(root.workflow);
  if (workflow) {
    const rawSteps = Array.isArray(workflow.steps) ? workflow.steps : [];
    const parsedSteps: FactoryWorkflowStep[] = [];
    for (const entry of rawSteps) {
      const table = asTable(entry);
      if (!table) continue;
      const id = typeof table.id === "string" && table.id.trim() ? table.id.trim().slice(0, 128) : undefined;
      const kind = typeof table.kind === "string"
        && (FACTORY_WORKFLOW_STEP_KINDS as readonly string[]).includes(table.kind)
        ? table.kind as FactoryWorkflowStepKind
        : undefined;
      if (!id || !kind) continue;
      const label = typeof table.label === "string" && table.label.trim()
        ? table.label.trim().slice(0, MAX_FACTORY_WORKFLOW_STEP_LABEL_LENGTH)
        : kind;
      const badge = typeof table.badge === "string" && table.badge.trim()
        ? table.badge.trim().slice(0, MAX_FACTORY_WORKFLOW_BADGE_LENGTH)
        : undefined;
      const rawGate = typeof table.gate === "string"
        && (FACTORY_WORKFLOW_GATES as readonly string[]).includes(table.gate)
        ? table.gate as FactoryWorkflowGate
        : undefined;
      parsedSteps.push({
        id,
        kind,
        label,
        ...(badge ? { badge } : {}),
        gate: kind === "open_pr" ? (rawGate === "auto" ? "auto" : "ask") : (rawGate === "pause" ? "pause" : "auto"),
        enabled: typeof table.enabled === "boolean" ? table.enabled : true,
        ...(table.when === "logic" || table.when === "always" ? { when: table.when } : {}),
        ...(typeof table.text === "string" ? { text: table.text.slice(0, MAX_FACTORY_PROMPT_TEXT_LENGTH) } : {}),
        ...(typeof table.auto_commit_idle_min === "number" && Number.isSafeInteger(table.auto_commit_idle_min)
          && table.auto_commit_idle_min >= 5 && table.auto_commit_idle_min <= 60
          ? { autoCommitIdleMin: table.auto_commit_idle_min } : {}),
        ...(typeof table.resolve_findings === "boolean" ? { resolveFindings: table.resolve_findings } : {}),
        ...(typeof table.fix_rounds === "number" && Number.isSafeInteger(table.fix_rounds)
          && table.fix_rounds >= 1 && table.fix_rounds <= 3
          ? { fixRounds: table.fix_rounds } : {}),
        ...(typeof table.draft === "boolean" ? { draft: table.draft } : {}),
      });
    }
    if (parsedSteps.length > 0) {
      base.workflow = {
        ...(typeof workflow.name === "string" && workflow.name.trim()
          ? { name: workflow.name.trim().slice(0, MAX_FACTORY_WORKFLOW_NAME_LENGTH) }
          : {}),
        steps: normalizeWorkflowSteps(parsedSteps),
      };
    }
  }

  return { policy: base, warnings };
}

export function matchAlwaysHumanPaths(files: readonly string[], policy: FactoryPolicy): string[] {
  if (files.length === 0) return [];
  const matcher = createFactoryGlobMatcher([
    ...FACTORY_MANDATORY_ALWAYS_HUMAN_PATHS,
    ...policy.seats.alwaysHuman,
  ]);
  const matches: string[] = [];
  for (const file of files) {
    if (matcher(file)) {
      matches.push(file);
    }
  }
  return matches;
}

export interface EvaluateSeatsInput {
  policy: FactoryPolicy;
  commitOid: string;
  changedFiles: readonly string[];
  band?: FactoryRiskBand;
  score?: number;
  jevMissing?: boolean;
  sensitiveMatches?: ReadonlyArray<{ path: string; kind: string }>;
  approvals: readonly FactoryApprovalRecord[];
}

/**
 * Computes required human seats (0, 1, or 2) and whether the current commit's
 * approvals satisfy them.
 *
 * Non-negotiable invariants:
 * - An agent approval NEVER fills a seat.
 * - An approval covers ONLY one commit (`approval.commitOid === input.commitOid`).
 * - Always-human paths (AGENTS.md, CLAUDE.md, skills, workflows, factory.toml)
 *   ALWAYS require at least 1 human seat.
 * - Sensitive paths or high band ALWAYS require 2 human seats.
 * - A missing Jev answer uses the stricter seat count (at least high band / 2).
 */
export function evaluateSeats(input: EvaluateSeatsInput): FactorySeatEvaluation {
  const alwaysHumanMatches = matchAlwaysHumanPaths(input.changedFiles, input.policy);
  const sensitiveMatches = [...(input.sensitiveMatches ?? [])];
  const reasons: string[] = [];

  let required: number;
  if (input.jevMissing || input.band === undefined) {
    const strictSeats = Math.max(input.policy.seats.byBand.high, 1);
    required = strictSeats;
    reasons.push(
      input.jevMissing
        ? `Assessment missing; applying stricter ${strictSeats}-person policy.`
        : `Landing risk band not yet assessed; applying stricter ${strictSeats}-person policy.`,
    );
  } else {
    required = input.policy.seats.byBand[input.band];
    reasons.push(`Landing risk band is ${input.band} (${required} ${required === 1 ? "person" : "people"}).`);
  }

  if (sensitiveMatches.length > 0 && required < 2) {
    required = 2;
  }
  if (sensitiveMatches.length > 0) {
    reasons.push(`Touches sensitive path ${sensitiveMatches[0]!.path} (${sensitiveMatches[0]!.kind}).`);
  }

  if (alwaysHumanMatches.length > 0 && required < 1) {
    required = 1;
  }
  if (alwaysHumanMatches.length > 0) {
    reasons.push(`Touches always-human path ${alwaysHumanMatches[0]!}.`);
  }

  const requiredSeats = Math.min(2, Math.max(0, required)) as FactorySeatCount;

  // Deduplicate human approvals for this exact commit only. Agent approvals never count.
  const countedHumans = new Set<string>();
  const currentHeadApprovals: FactoryApprovalRecord[] = [];
  for (const approval of input.approvals) {
    if (approval.commitOid !== input.commitOid) continue;
    currentHeadApprovals.push(approval);
    if (approval.actorKind === "human") {
      const normalized = approval.actor.trim().toLowerCase();
      if (normalized) countedHumans.add(normalized);
    }
  }

  const filledSeats = countedHumans.size;
  return {
    commitOid: input.commitOid,
    requiredSeats,
    band: input.band,
    score: input.score,
    jevMissing: input.jevMissing,
    alwaysHumanMatches,
    sensitiveMatches,
    approvals: currentHeadApprovals,
    filledSeats,
    satisfied: filledSeats >= requiredSeats,
    reasons,
  };
}

function parseMode(value: TomlValue | undefined, warnings: string[]): FactoryAutopilotMode | undefined {
  if (value === undefined) return undefined;
  if (value === "off" || value === "observe" || value === "semi_auto" || value === "enforce") return value;
  warnings.push('autopilot.mode must be "off", "observe", "semi_auto", or "enforce"; using default.');
  return undefined;
}

function asTable(value: TomlValue | undefined): TomlTable | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}

function asStringArray(value: TomlValue | undefined): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim());
}

// --- Minimal, null-prototype read-only TOML parser for .pwragent/factory.toml ---

const BARE_KEY = /[A-Za-z0-9_-]/;
const NUMBER_RE = /^[+-]?(?:0|[1-9](?:_?\d)*)(?:\.\d(?:_?\d)*)?$/;

function newTable(): TomlTable {
  return Object.create(null) as TomlTable;
}

function parseToml(source: string): TomlTable {
  return new FactoryTomlParser(source.replace(/^\uFEFF/, "")).parseDocument();
}

class FactoryTomlParser {
  private index = 0;
  private line = 1;

  constructor(private readonly text: string) {}

  parseDocument(): TomlTable {
    const root = newTable();
    let current = root;
    for (;;) {
      this.skipSpaceAndComments(true);
      if (this.index >= this.text.length) return root;
      if (this.peek() === "[") {
        this.index += 1;
        const isArrayTable = this.peek() === "[";
        if (isArrayTable) this.index += 1;
        this.skipSpaces();
        const path = this.parseKeyPath();
        this.skipSpaces();
        if (this.peek() !== "]") this.fail("Expected ]");
        this.index += 1;
        if (isArrayTable) {
          if (this.peek() !== "]") this.fail("Expected ]]");
          this.index += 1;
          current = this.openTableArray(root, path);
        } else {
          current = this.openTable(root, path);
        }
      } else {
        const path = this.parseKeyPath();
        this.skipSpaces();
        if (this.peek() !== "=") this.fail("Expected =");
        this.index += 1;
        this.skipSpaces();
        const value = this.parseValue();
        this.assign(current, path, value);
      }
      this.endLine();
    }
  }

  private openTable(root: TomlTable, path: string[]): TomlTable {
    let table = root;
    for (const key of path) {
      const existing = table[key];
      if (existing === undefined) {
        const next = newTable();
        table[key] = next;
        table = next;
      } else if (asTable(existing)) {
        table = existing as TomlTable;
      } else {
        this.fail(`"${path.join(".")}" is already a value`);
      }
    }
    return table;
  }

  private openTableArray(root: TomlTable, path: string[]): TomlTable {
    const parent = this.openTable(root, path.slice(0, -1));
    const key = path[path.length - 1]!;
    const existing = parent[key];
    const next = newTable();
    if (existing === undefined) {
      parent[key] = [next];
      return next;
    }
    if (Array.isArray(existing)) {
      existing.push(next);
      return next;
    }
    this.fail(`"${path.join(".")}" is already a value`);
  }

  private assign(table: TomlTable, path: string[], value: TomlValue): void {
    const parent = this.openTable(table, path.slice(0, -1));
    const key = path[path.length - 1]!;
    parent[key] = value;
  }

  private parseKeyPath(): string[] {
    const parts: string[] = [];
    for (;;) {
      parts.push(this.parseKeySegment());
      this.skipSpaces();
      if (this.peek() !== ".") return parts;
      this.index += 1;
      this.skipSpaces();
    }
  }

  private parseKeySegment(): string {
    const ch = this.peek();
    if (ch === '"') return this.parseBasicString();
    if (ch === "'") return this.parseLiteralString();
    const start = this.index;
    while (this.index < this.text.length && BARE_KEY.test(this.text[this.index]!)) this.index += 1;
    if (this.index === start) this.fail("Expected key");
    return this.text.slice(start, this.index);
  }

  private parseValue(): TomlValue {
    const ch = this.peek();
    if (ch === '"') return this.parseBasicString();
    if (ch === "'") return this.parseLiteralString();
    if (ch === "[") return this.parseArray();
    if (ch === "{") return this.parseInlineTable();
    const start = this.index;
    while (this.index < this.text.length && !/[\s,#\]}\r\n]/.test(this.text[this.index]!)) {
      this.index += 1;
    }
    const token = this.text.slice(start, this.index);
    if (token === "true") return true;
    if (token === "false") return false;
    if (NUMBER_RE.test(token)) {
      const parsed = Number(token.replaceAll("_", ""));
      if (Number.isFinite(parsed)) return parsed;
    }
    this.fail(`Unexpected token "${token}"`);
  }

  private parseBasicString(): string {
    this.index += 1;
    let out = "";
    while (this.index < this.text.length) {
      const ch = this.text[this.index]!;
      this.index += 1;
      if (ch === '"') return out;
      if (ch === "\n" || ch === "\r") this.fail("Unterminated string");
      if (ch === "\\") {
        const esc = this.text[this.index];
        this.index += 1;
        if (esc === '"') out += '"';
        else if (esc === "\\") out += "\\";
        else if (esc === "n") out += "\n";
        else if (esc === "t") out += "\t";
        else if (esc === "r") out += "\r";
        else this.fail(`Unsupported escape \\${esc ?? ""}`);
      } else {
        out += ch;
      }
    }
    this.fail("Unterminated string");
  }

  private parseLiteralString(): string {
    this.index += 1;
    const start = this.index;
    while (this.index < this.text.length) {
      const ch = this.text[this.index]!;
      if (ch === "'") {
        const value = this.text.slice(start, this.index);
        this.index += 1;
        return value;
      }
      if (ch === "\n" || ch === "\r") this.fail("Unterminated literal string");
      this.index += 1;
    }
    this.fail("Unterminated literal string");
  }

  private parseArray(): TomlValue[] {
    this.index += 1;
    const items: TomlValue[] = [];
    for (;;) {
      this.skipSpaceAndComments(true);
      if (this.peek() === "]") {
        this.index += 1;
        return items;
      }
      items.push(this.parseValue());
      this.skipSpaceAndComments(true);
      if (this.peek() === ",") {
        this.index += 1;
      } else if (this.peek() !== "]") {
        this.fail("Expected , or ] in array");
      }
    }
  }

  private parseInlineTable(): TomlTable {
    this.index += 1;
    const table = newTable();
    for (;;) {
      this.skipSpaces();
      if (this.peek() === "}") {
        this.index += 1;
        return table;
      }
      const path = this.parseKeyPath();
      this.skipSpaces();
      if (this.peek() !== "=") this.fail("Expected = in inline table");
      this.index += 1;
      this.skipSpaces();
      this.assign(table, path, this.parseValue());
      this.skipSpaces();
      if (this.peek() === ",") {
        this.index += 1;
      } else if (this.peek() !== "}") {
        this.fail("Expected , or } in inline table");
      }
    }
  }

  private skipSpaces(): void {
    while (this.index < this.text.length && (this.text[this.index] === " " || this.text[this.index] === "\t")) {
      this.index += 1;
    }
  }

  private skipSpaceAndComments(allowNewlines: boolean): void {
    while (this.index < this.text.length) {
      const ch = this.text[this.index]!;
      if (ch === " " || ch === "\t") {
        this.index += 1;
      } else if (allowNewlines && (ch === "\n" || ch === "\r")) {
        if (ch === "\n") this.line += 1;
        this.index += 1;
      } else if (ch === "#") {
        while (this.index < this.text.length && this.text[this.index] !== "\n") this.index += 1;
      } else {
        break;
      }
    }
  }

  private endLine(): void {
    this.skipSpaceAndComments(false);
    if (this.index >= this.text.length) return;
    const ch = this.text[this.index]!;
    if (ch === "\r") {
      this.index += 1;
      if (this.text[this.index] === "\n") this.index += 1;
      this.line += 1;
    } else if (ch === "\n") {
      this.index += 1;
      this.line += 1;
    } else {
      this.fail(`Unexpected character "${ch}"`);
    }
  }

  private peek(): string | undefined {
    return this.text[this.index];
  }

  private fail(reason: string): never {
    throw new Error(`${reason} on line ${this.line}`);
  }
}
