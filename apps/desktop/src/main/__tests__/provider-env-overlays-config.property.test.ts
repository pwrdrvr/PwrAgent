import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { DesktopSettingsConfigPatch } from "@pwragent/shared/contracts/settings";
import type { ProviderEnvOverlay, ProviderEnvOverlays } from "@pwragent/shared/provider-env-overlays";
import { desktopSettingsPatchToEdits, parseDesktopSettingsToml } from "../settings/desktop-config";
import { applyTomlEdits, parseTomlTables } from "../settings/toml-editor";

/**
 * Model: the overlays the operator last saved for each agent. Promise: after
 * any sequence of saves through the real config writer, the file reads back
 * exactly that map, and keys the operator wrote by hand survive.
 */
const PATH = "/tmp/pwragent-model/config.toml";
const BACKENDS = ["claude", "acp:gemini", "acp:qwen", "acp:opencode"] as const;

type Command =
  | { kind: "save"; backend: (typeof BACKENDS)[number]; overlay: ProviderEnvOverlay }
  | { kind: "saveOther"; contextWindow: "1m" | "standard" };

const overlayArb: fc.Arbitrary<ProviderEnvOverlay> = fc.record({
  env: fc.uniqueArray(
    fc.record({
      name: fc.constantFrom("AWS_REGION", "HTTPS_PROXY", "NO_PROXY", "OPENAI_MODEL", "ANTHROPIC_AUTH_TOKEN", "GOOGLE_CLOUD_PROJECT"),
      value: fc.oneof(
        fc.constantFrom("", "us-east-1", "a value with spaces", "quote \" and \\ backslash", "#not-a-comment")
          .map((value) => ({ kind: "literal" as const, value })),
        fc.constantFrom("ak_0123456789", "ak_abcdefghij").map((apiKeyId) => ({ kind: "secretRef" as const, apiKeyId })),
      ),
    // A credential name holds only a vault key or nothing; a vault key needs a
    // credential name, since Claude Code passes any other name to its tools.
    }).filter((entry) => entry.name === "ANTHROPIC_AUTH_TOKEN"
      ? entry.value.kind === "secretRef" || entry.value.value === ""
      : entry.value.kind === "literal"),
    { maxLength: 4, selector: (entry) => entry.name },
  ),
  customModels: fc.uniqueArray(
    fc.record({
      id: fc.constantFrom("us.anthropic.claude-opus-4-1-20250805-v1:0", "claude-sonnet-4-5@20250929", "openrouter/x"),
      label: fc.option(fc.constantFrom("Opus 4.1 · Bedrock", "Sonnet"), { nil: undefined }),
      contextWindow: fc.option(fc.constantFrom(200_000, 1_000_000), { nil: undefined }),
    }).map(({ id, label, contextWindow }) => ({
      id, ...(label ? { label } : {}), ...(contextWindow ? { contextWindow } : {}),
    })),
    { maxLength: 3, selector: (model) => model.id },
  ),
});

const commandArb: fc.Arbitrary<Command> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("save" as const), backend: fc.constantFrom(...BACKENDS), overlay: overlayArb }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("saveOther" as const), contextWindow: fc.constantFrom("1m" as const, "standard" as const) }) },
);

/** A config the operator wrote by hand, with comments and the agents' other keys. */
const STARTING_FILES = [
  "",
  "# my settings\n[models.claude]\n# keep this\ncontext_window = \"1m\"\n\n[acp_agents.gemini]\ncli_path = \"/opt/gemini\"\n",
  "[acp_agents.qwen]\nenabled = true\n\n[[acp_agents.qwen.env]]\nname = \"OPENAI_BASE_URL\"\nvalue = \"https://llm.corp.example/v1\"\n",
] as const;

function write(source: string, patch: DesktopSettingsConfigPatch): string {
  return applyTomlEdits(source, desktopSettingsPatchToEdits(patch, parseTomlTables(source, PATH)));
}

function expectedOverlays(model: Map<string, ProviderEnvOverlay>): ProviderEnvOverlays | undefined {
  const entries = [...model].filter(([, overlay]) => overlay.env.length || overlay.customModels.length);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

function replay(start: number, commands: readonly Command[]): void {
  let text: string = STARTING_FILES[start];
  const model = new Map<string, ProviderEnvOverlay>();
  const initial = parseDesktopSettingsToml(text, PATH).models?.providerEnvOverlays ?? {};
  for (const [backend, overlay] of Object.entries(initial)) model.set(backend, overlay);
  let contextWindow = parseDesktopSettingsToml(text, PATH).models?.claude?.contextWindow;
  for (const [step, command] of commands.entries()) {
    if (command.kind === "save") {
      text = write(text, { models: { providerEnvOverlays: { [command.backend]: command.overlay } } });
      model.set(command.backend, command.overlay);
    } else {
      text = write(text, { models: { claudeContextWindow: command.contextWindow } });
      contextWindow = command.contextWindow;
    }
    const read = parseDesktopSettingsToml(text, PATH);
    expect({ step, overlays: read.models?.providerEnvOverlays, contextWindow: read.models?.claude?.contextWindow })
      .toEqual({ step, overlays: expectedOverlays(model), contextWindow });
    if (start === 1) {
      expect(text).toContain("# my settings");
      expect(text).toContain("# keep this");
      expect(read.acpAgents?.gemini?.cliPath).toBe("/opt/gemini");
    }
    if (start === 2) expect(read.acpAgents?.qwen?.enabled).toBe(true);
  }
}

describe("provider environment config model", () => {
  it("reads back the last saved overlay for every agent after any sequence of saves", () => {
    fc.assert(fc.property(
      fc.nat({ max: STARTING_FILES.length - 1 }),
      fc.array(commandArb, { minLength: 1, maxLength: 12, size: "max" }),
      (start, commands) => replay(start, commands),
    ), { numRuns: Number(process.env.MBT_RUNS ?? 25) });
  });
});
