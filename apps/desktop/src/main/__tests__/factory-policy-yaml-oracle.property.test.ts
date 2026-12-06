import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parse as parseYamlOracle } from "yaml";
import { parseFactoryPolicy } from "@pwragent/owner-core/factory-policy";

type OracleDoc = {
  autopilot?: {
    mode?: string;
    daily_spend_usd?: number;
    max_concurrent_runs?: number;
    preferred_backend?: string | null;
  };
  intake?: {
    linear_team?: string | null;
    label?: string;
    red_main?: boolean;
  };
  triage?: {
    spec_needed_threshold?: number;
    sensitive_forces_human?: boolean;
  };
  verify?: {
    commands?: string[];
  };
  review?: {
    max_rounds?: number;
    threshold?: number;
    two_tier_enabled?: boolean;
  };
  seats?: {
    low?: number;
  };
  workflow?: {
    name?: string;
    steps?: Array<{
      id?: string;
      kind?: string;
      label?: string;
      gate?: string;
      text?: string;
      auto_commit_idle_min?: number;
      draft?: boolean;
    }>;
  };
};

function yamlBool(value: boolean, style: "lower" | "title" | "upper"): string {
  if (style === "title") return value ? "True" : "False";
  if (style === "upper") return value ? "TRUE" : "FALSE";
  return value ? "true" : "false";
}

function yamlQuote(value: string, style: "double" | "single"): string {
  if (style === "single") return `'${value.replaceAll("'", "''")}'`;
  return JSON.stringify(value);
}

describe("parseFactoryPolicy YAML frontmatter differential oracle", () => {
  it("agrees with npm yaml.parse across block/flow collections, block scalars, quotes, comments, YAML 1.2 literals, and workflow steps", () => {
    const modeArb = fc.constantFrom("off", "observe", "semi_auto", "enforce");
    const boolStyleArb = fc.constantFrom<"lower" | "title" | "upper">("lower", "title", "upper");
    const nullLiteralArb = fc.constantFrom("null", "Null", "NULL", "~");
    const quoteStyleArb = fc.constantFrom<"double" | "single">("double", "single");
    const blockScalarStyleArb = fc.constantFrom("|", "|-", ">", ">-");
    const cmdArb = fc.stringMatching(/^[a-z0-9 _./:-]{1,28}$/).filter((s) => s.trim().length > 0);
    const labelArb = fc.stringMatching(/^[A-Za-z0-9 _.'-]{1,24}$/).filter((s) => s.trim().length > 0);
    const promptLineArb = fc.stringMatching(/^[A-Za-z0-9._'()-][A-Za-z0-9 _.,'()-]{0,29}$/);
    const bodyArb = fc.stringMatching(/^[A-Za-z0-9 #*._\-\n]{0,80}$/);

    fc.assert(
      fc.property(
        fc.record({
          mode: modeArb,
          spend: fc.integer({ min: 0, max: 500 }),
          concurrent: fc.integer({ min: 1, max: 20 }),
          autopilotStyle: fc.constantFrom("block", "inline_flow", "indented_flow"),
          commandsStyle: fc.constantFrom("block", "inline_flow", "indented_flow", "multiline_flow"),
          stepsStyle: fc.constantFrom("block", "flow_items", "block_scalar_prompt"),
          boolStyle: boolStyleArb,
          nullLiteral: nullLiteralArb,
          quoteStyle: quoteStyleArb,
          blockScalarStyle: blockScalarStyleArb,
          redMain: fc.boolean(),
          sensitiveForcesHuman: fc.boolean(),
          twoTierEnabled: fc.boolean(),
          draftPr: fc.boolean(),
          specThresholdPct: fc.integer({ min: 0, max: 100 }),
          reviewThresholdPct: fc.integer({ min: 0, max: 100 }),
          maxRounds: fc.integer({ min: 0, max: 3 }),
          lowSeats: fc.constantFrom<0 | 1 | 2>(0, 1, 2),
          commands: fc.array(cmdArb, { maxLength: 3 }),
          workflowName: labelArb,
          promptLines: fc.array(promptLineArb, { minLength: 1, maxLength: 3 }),
          includeTabInBlockScalar: fc.boolean(),
          includeMoreIndentedFolded: fc.boolean(),
          body: bodyArb,
        }),
        (c) => {
          const specThreshold = (c.specThresholdPct / 100).toFixed(2);
          const reviewThreshold = (c.reviewThresholdPct / 100).toFixed(2);
          const sections: string[] = [];

          if (c.autopilotStyle === "block") {
            sections.push(
              "autopilot: # core loop settings",
              `  mode: ${c.mode} # active mode`,
              `  daily_spend_usd: ${c.spend}`,
              `  max_concurrent_runs: ${c.concurrent}`,
              `  preferred_backend: ${c.nullLiteral}`,
            );
          } else if (c.autopilotStyle === "inline_flow") {
            sections.push(
              `autopilot: { mode: ${c.mode}, daily_spend_usd: ${c.spend}, max_concurrent_runs: ${c.concurrent}, preferred_backend: ${c.nullLiteral} } # flow`,
            );
          } else {
            sections.push(
              "autopilot:",
              `  { mode: ${c.mode}, daily_spend_usd: ${c.spend}, max_concurrent_runs: ${c.concurrent}, preferred_backend: ${c.nullLiteral} }`,
            );
          }

          sections.push(
            "intake:",
            `  linear_team: ${c.nullLiteral}`,
            `  red_main: ${yamlBool(c.redMain, c.boolStyle)}`,
            "triage:",
            `  spec_needed_threshold: ${specThreshold}`,
            `  sensitive_forces_human: ${yamlBool(c.sensitiveForcesHuman, c.boolStyle)}`,
          );

          const quotedCmds = c.commands.map((cmd) => yamlQuote(cmd, c.quoteStyle));
          if (c.commandsStyle === "block") {
            sections.push(
              "verify:",
              c.commands.length > 0
                ? ["  commands:", ...quotedCmds.map((cmd) => `    - ${cmd}`)].join("\n")
                : "  commands: []",
            );
          } else if (c.commandsStyle === "inline_flow") {
            sections.push("verify:", `  commands: [${quotedCmds.join(", ")}]`);
          } else if (c.commandsStyle === "multiline_flow") {
            sections.push(
              "verify:",
              c.commands.length > 0
                ? ["  commands: [", ...quotedCmds.map((cmd, idx) => `    ${cmd}, # cmd ${idx}`), "  ]"].join("\n")
                : "  commands: [\n  ]",
            );
          } else {
            sections.push("verify:", "  commands:", `    [${quotedCmds.join(", ")}]`);
          }

          sections.push(
            "review:",
            `  max_rounds: ${c.maxRounds}`,
            `  threshold: ${reviewThreshold}`,
            `  two_tier_enabled: ${yamlBool(c.twoTierEnabled, c.boolStyle)}`,
            "seats:",
            `  low: ${c.lowSeats}`,
            "workflow:",
            `  name: ${yamlQuote(c.workflowName, c.quoteStyle)}`,
            "  steps:",
          );

          if (c.stepsStyle === "flow_items") {
            sections.push(
              `    - { id: commit, kind: commit, label: ${yamlQuote("Commit", c.quoteStyle)}, gate: auto, auto_commit_idle_min: 15 }`,
              `    - { id: open_pr, kind: open_pr, label: ${yamlQuote("Open PR", c.quoteStyle)}, gate: ask, draft: ${yamlBool(c.draftPr, c.boolStyle)} }`,
            );
          } else if (c.stepsStyle === "block_scalar_prompt") {
            const scalarStyle = c.includeTabInBlockScalar ? "|" : c.blockScalarStyle;
            const scalarLines = c.promptLines.map((line, idx) => {
              if (c.includeTabInBlockScalar && idx === 1) return `        \t${line}`;
              if (c.includeMoreIndentedFolded && idx === 1) return `          ${line}`;
              return `        ${line}`;
            });
            sections.push(
              "    - id: commit",
              "      kind: commit",
              `      label: ${yamlQuote("Commit", c.quoteStyle)}`,
              "      gate: auto",
              "    - id: audit",
              "      kind: prompt",
              `      label: ${yamlQuote("Audit", c.quoteStyle)}`,
              "      gate: pause",
              `      text: ${scalarStyle}`,
              ...scalarLines,
              "    - id: open_pr",
              "      kind: open_pr",
              `      label: ${yamlQuote("Open PR", c.quoteStyle)}`,
              "      gate: ask",
              `      draft: ${yamlBool(c.draftPr, c.boolStyle)}`,
            );
          } else {
            sections.push(
              "    - id: commit",
              "      kind: commit",
              `      label: ${yamlQuote("Commit", c.quoteStyle)}`,
              "      gate: auto",
              "      auto_commit_idle_min: 15",
              "    - id: open_pr",
              "      kind: open_pr",
              `      label: ${yamlQuote("Open PR", c.quoteStyle)}`,
              "      gate: ask",
              `      draft: ${yamlBool(c.draftPr, c.boolStyle)}`,
            );
          }

          const frontmatter = sections.join("\n");
          const markdown = `---\n${frontmatter}\n---\n\n${c.body}`;
          const oracle = parseYamlOracle(frontmatter) as OracleDoc;
          const { policy, warnings } = parseFactoryPolicy(markdown, {
            ref: "refs/remotes/origin/main",
            commitOid: "a".repeat(40),
            found: true,
          });

          expect(warnings).toEqual([]);
          expect(policy.autopilot.mode).toBe(oracle.autopilot?.mode);
          expect(policy.autopilot.dailySpendUsd).toBe(oracle.autopilot?.daily_spend_usd);
          expect(policy.autopilot.maxConcurrentRuns).toBe(oracle.autopilot?.max_concurrent_runs);
          expect(policy.preferredBackend).toBeUndefined();
          expect(policy.intake.linearTeam).toBeUndefined();
          expect(policy.intake.redMain).toBe(oracle.intake?.red_main);
          expect(policy.triage.specNeededThreshold).toBe(oracle.triage?.spec_needed_threshold);
          expect(policy.triage.sensitiveForcesHuman).toBe(oracle.triage?.sensitive_forces_human);
          expect(policy.verify.commands).toEqual((oracle.verify?.commands ?? []).map((cmd) => cmd.trim()));
          expect(policy.review.maxRounds).toBe(oracle.review?.max_rounds);
          expect(policy.review.threshold).toBe(oracle.review?.threshold);
          expect(policy.review.twoTierEnabled).toBe(oracle.review?.two_tier_enabled);
          expect(policy.seats.byBand.low).toBe(oracle.seats?.low);
          expect(policy.workflow?.name).toBe(oracle.workflow?.name?.trim());
          expect(policy.workflow?.steps.map((s) => s.id)).toEqual(oracle.workflow?.steps?.map((s) => s.id));
          if (c.stepsStyle === "block_scalar_prompt") {
            expect(policy.workflow?.steps.find((s) => s.id === "audit")?.text)
              .toBe(oracle.workflow?.steps?.find((s) => s.id === "audit")?.text);
          }
          expect(policy.instructionsMarkdown).toBe(c.body.trim() || undefined);
        },
      ),
      { numRuns: 60 },
    );
  });
});
