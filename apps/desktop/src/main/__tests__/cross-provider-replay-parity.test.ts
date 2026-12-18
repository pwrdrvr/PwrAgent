import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  canonicalizeReplayForParity,
  checkThreadReplayGrammar,
  loadRecordedParityFixture,
  replayRecordedParityProvider,
  type CanonicalParityProjection,
  type ParityProviderKind,
} from "./parity/cross-provider-replay-harness";

const FIXTURES_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures/cross-provider-parity",
);

const PROVIDERS: readonly ParityProviderKind[] = ["codex", "claude", "acp-v1", "acp-v2"];

const SCENARIOS = [
  "turn-tools",
  "plan-and-stream",
  "compaction-and-resume",
  "interrupted-turn",
] as const;

type KnownDifference = {
  scenario: string;
  provider: ParityProviderKind;
  field: keyof CanonicalParityProjection;
  reason: string;
};

type KnownDifferencesFile = {
  entries: KnownDifference[];
};

const COMPARED_FIELDS: readonly (keyof CanonicalParityProjection)[] = [
  "threadStatus",
  "turnStatuses",
  "messages",
  "lastUserMessage",
  "lastAssistantMessage",
  "entryTypes",
  "activityStatuses",
  "planSteps",
];

describe("cross-provider recorded NDJSON replay parity harness", () => {
  it("replays the recorded scenario matrix across Codex, Claude, ACP v1, and ACP v2 with shrink-only difference ratchet", () => {
    const knownDifferences = JSON.parse(
      readFileSync(path.join(FIXTURES_DIR, "known-differences.json"), "utf8"),
    ) as KnownDifferencesFile;
    const knownKey = (scenario: string, provider: string, field: string): string =>
      `${scenario}:${provider}:${field}`;
    const knownSet = new Set(
      knownDifferences.entries.map((entry) =>
        knownKey(entry.scenario, entry.provider, entry.field),
      ),
    );
    expect(knownSet.size, "duplicate entries in known-differences.json").toBe(
      knownDifferences.entries.length,
    );

    const matchedKnown = new Set<string>();

    for (const scenario of SCENARIOS) {
      const fixturePath = path.join(FIXTURES_DIR, `${scenario}.ndjson`);
      const lines = loadRecordedParityFixture(fixturePath);
      const projections = new Map<ParityProviderKind, CanonicalParityProjection>();

      for (const provider of PROVIDERS) {
        const replay = replayRecordedParityProvider(lines, provider);
        const violations = checkThreadReplayGrammar(replay);
        expect(violations, `${scenario} (${provider}) grammar violations`).toEqual([]);
        projections.set(provider, canonicalizeReplayForParity(replay));
      }

      // Use Claude as the reference baseline for fields where Codex has a documented gap,
      // and check every provider against it so Codex/Claude/ACP v1/ACP v2 stay locked in sync.
      const baseline = projections.get("claude")!;
      if (scenario === "interrupted-turn") {
        expect(baseline.turnStatuses, "interrupted-turn baseline turnStatuses").toEqual([
          "interrupted",
        ]);
      } else {
        expect(baseline.turnStatuses, `${scenario} baseline turnStatuses`).toEqual(["completed"]);
      }
      for (const provider of PROVIDERS) {
        const current = projections.get(provider)!;
        for (const field of COMPARED_FIELDS) {
          const key = knownKey(scenario, provider, field);
          const equal = JSON.stringify(current[field]) === JSON.stringify(baseline[field]);
          if (knownSet.has(key)) {
            if (!equal) {
              matchedKnown.add(key);
            }
            continue;
          }
          expect(current[field], `${scenario} (${provider}) ${field}`).toEqual(baseline[field]);
        }
      }
    }

    const staleKnownDifferences = [...knownSet].filter((key) => !matchedKnown.has(key));
    expect(
      staleKnownDifferences,
      "Remove resolved entries from known-differences.json (shrink-only ratchet)",
    ).toEqual([]);
  });

  it("flags grammar violations on malformed replays", () => {
    const violations = checkThreadReplayGrammar({
      entries: [
        {
          type: "message",
          id: "dup-1",
          role: "user",
          text: "hello",
        },
        {
          type: "activity",
          id: "dup-1",
          summary: "   ",
          status: "completed",
          details: [{ id: "", kind: "command", label: "", status: "completed" }],
        },
      ],
      messages: [
        { id: "missing-msg", role: "assistant", text: "ghost" },
      ],
      lastUserMessage: "wrong",
      lastAssistantMessage: undefined,
      pagination: { supportsPagination: false, hasPreviousPage: false },
      threadStatus: "idle",
    });

    const rules = violations.map((violation) => violation.rule);
    expect(rules).toContain("entry-ids-unique");
    expect(rules).toContain("activity-details-well-formed");
    expect(rules).toContain("messages-backed-by-entries");
    expect(rules).toContain("last-user-message-consistent");
    expect(rules).toContain("last-assistant-message-consistent");
  });
});
