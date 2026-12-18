import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, "../../../../..");
const NORMALIZED_CONTRACTS_PATH = path.join(
  REPO_ROOT,
  "packages/shared/src/contracts/normalized-app-server.ts",
);
const ALLOWLIST_PATH = path.join(
  THIS_DIR,
  "fixtures/cross-provider-parity/contract-purity.allowlist.json",
);

const AUDITED_SHARED_TRANSCRIPT_TYPES = new Set([
  "AppServerThreadReplay",
  "AppServerThreadEntry",
  "AppServerThreadMessageEntry",
  "AppServerThreadActivityEntry",
  "AppServerThreadPlanEntry",
  "AppServerThreadReviewEntry",
  "AppServerThreadCommandDetail",
  "AppServerThreadTurnMetadata",
  "AppServerThreadMessagePart",
  "AppServerToolRequestUserInputQuestion",
]);

const PROVIDER_NAME_SEGMENTS = new Set([
  "codex",
  "claude",
  "acp",
  "grok",
  "antigravity",
  "kimi",
  "qwen",
  "gemini",
  "pi",
  "cursor",
]);

type ContractPurityAllowlist = {
  entries: Array<{ path: string; reason: string }>;
};

export function splitIdentifierSegments(key: string): string[] {
  return key
    .split(/(?=[A-Z])|[_\-.]/u)
    .map((segment) => segment.toLowerCase())
    .filter(Boolean);
}

function collectProviderLeakingPropertyPaths(
  sourceText: string,
  fileName: string,
  targetTypes: ReadonlySet<string>,
): string[] {
  const sourceFile = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true);
  const offenders: string[] = [];

  const visit = (node: ts.Node, prefix: string): void => {
    if (ts.isPropertySignature(node) && node.name) {
      const rawName = node.name.getText(sourceFile).replace(/^["']|["']$/g, "");
      const fullPath = `${prefix}.${rawName}`;
      if (splitIdentifierSegments(rawName).some((segment) => PROVIDER_NAME_SEGMENTS.has(segment))) {
        offenders.push(fullPath);
      }
      if (node.type) {
        visit(node.type, fullPath);
      }
      return;
    }
    ts.forEachChild(node, (child) => visit(child, prefix));
  };

  for (const statement of sourceFile.statements) {
    if (
      (ts.isTypeAliasDeclaration(statement) || ts.isInterfaceDeclaration(statement))
      && targetTypes.has(statement.name.text)
    ) {
      visit(statement, statement.name.text);
    }
  }

  return offenders.sort();
}

describe("shared normalized contract purity", () => {
  it("prevents provider-specific field leakage in shared transcript contracts", () => {
    const sourceText = readFileSync(NORMALIZED_CONTRACTS_PATH, "utf8");
    const allowlist = JSON.parse(
      readFileSync(ALLOWLIST_PATH, "utf8"),
    ) as ContractPurityAllowlist;

    const allowedPaths = new Set(allowlist.entries.map((entry) => entry.path));
    expect(allowedPaths.size, "duplicate entries in contract-purity allowlist").toBe(
      allowlist.entries.length,
    );

    const foundOffenders = collectProviderLeakingPropertyPaths(
      sourceText,
      NORMALIZED_CONTRACTS_PATH,
      AUDITED_SHARED_TRANSCRIPT_TYPES,
    );
    const unexpectedOffenders = foundOffenders.filter((offender) => !allowedPaths.has(offender));
    const staleAllowlistEntries = allowlist.entries
      .map((entry) => entry.path)
      .filter((entryPath) => !foundOffenders.includes(entryPath));

    expect(
      unexpectedOffenders,
      "Unexpected provider-specific fields leaked into shared normalized transcript contracts",
    ).toEqual([]);
    expect(
      staleAllowlistEntries,
      "Remove fixed paths from contract-purity.allowlist.json (shrink-only ratchet)",
    ).toEqual([]);
  });

  it("splits camelCase/snake_case/kebab-case without substring false positives", () => {
    expect(splitIdentifierSegments("capabilities")).toEqual(["capabilities"]);
    expect(splitIdentifierSegments("expiresAt")).toEqual(["expires", "at"]);
    expect(splitIdentifierSegments("acpToolCallId")).toEqual(["acp", "tool", "call", "id"]);
    expect(splitIdentifierSegments("codex_goal_id")).toEqual(["codex", "goal", "id"]);
    expect(splitIdentifierSegments("claude-permission-mode")).toEqual([
      "claude",
      "permission",
      "mode",
    ]);

    const syntheticLeak = `
      export type AppServerThreadReplay = {
        claudeSessionId?: string;
        expiresAt?: number;
        capabilities?: string[];
      };
    `;
    expect(
      collectProviderLeakingPropertyPaths(
        syntheticLeak,
        "synthetic.ts",
        new Set(["AppServerThreadReplay"]),
      ),
    ).toEqual(["AppServerThreadReplay.claudeSessionId"]);
  });
});
