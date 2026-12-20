import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import fc from "fast-check";
import { useMemo, useState, type ComponentProps } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ModelSettingsRecent } from "@pwragent/shared/contracts/agent";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import {
  applyNavigationLaunchpadProviderSettingsPatch,
  type NavigationLaunchpadDraft,
} from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../../../lib/desktop-api";
import { navigationQueryFixture } from "../../../test/navigation-query-fixture";
import { openModelSettings } from "../../../test/model-settings";
import { Composer as ProductionComposer } from "../Composer";

/**
 * The promise: in the new-thread model panel, a Recent row and the Current
 * block are dimmed exactly when the provider they name cannot run, with that
 * provider's rail tooltip as the reason, whatever was picked before and
 * however the providers' state changed while the panel was open.
 *
 * Replays picks of Recent rows and providers going offline or coming back
 * through the real Composer. The oracle is the generated provider state, not
 * the code under test: a Codex model provider cannot run when its catalog
 * read failed.
 */

function Composer(props: ComponentProps<typeof ProductionComposer>) {
  const desktopApi = useMemo<DesktopApi>(() => ({
    ...props.desktopApi,
    getNavigationQueryPage: props.desktopApi?.getNavigationQueryPage
      ?? (async (request) => navigationQueryFixture(request, props)),
  }), [props]);
  return <ProductionComposer {...props} desktopApi={desktopApi} />;
}

beforeAll(() => {
  const emptyRect = { bottom: 0, height: 0, left: 0, right: 0, toJSON: () => ({}), top: 0, width: 0, x: 0, y: 0 } as DOMRect;
  const textPrototype = Text.prototype as Text & {
    getClientRects?: () => DOMRect[];
    getBoundingClientRect?: () => DOMRect;
  };
  textPrototype.getClientRects ??= () => [];
  textPrototype.getBoundingClientRect ??= () => emptyRect;
  Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect ??= () => emptyRect;
});

afterEach(() => {
  cleanup();
});

const capabilities = {
  listThreads: true, createThread: true, resumeThread: true, renameThread: false, readThread: true,
  startTurn: true, interruptTurn: true, steerTurn: false, transcriptPagination: true, toolUse: false,
  approvalRequests: true, multiDirectoryThreads: true,
};

// Made-up Codex model providers, each with one model listed in Settings, so
// a Recent setting on either still resolves while its provider is down.
const PROVIDERS = [
  { id: "flint", name: "Flint", model: "@flint/qwen3-coder", label: "qwen3-coder" },
  { id: "mathos", name: "MathOS", model: "@mathos/gpt-oss-120b", label: "gpt-oss-120b" },
] as const;
type ProviderId = (typeof PROVIDERS)[number]["id"];
type Down = Record<ProviderId, boolean>;

function codexBackend(down: Down): BackendSummary {
  return {
    kind: "codex",
    label: "OpenAI",
    available: true,
    methods: ["thread/start", "turn/start"],
    capabilities,
    executionModes: [{ mode: "default", label: "Default Access", available: true, isDefault: true }],
    launchpadOptions: {
      models: [
        { id: "gpt-6-sol", label: "GPT-6-Sol", supportsReasoning: true, reasoningEfforts: ["low", "medium", "high"] },
        ...PROVIDERS.map((provider) => ({
          id: provider.model, label: provider.label, providerId: provider.id, providerLabel: provider.name,
        })),
      ],
    },
    codexModelProviders: PROVIDERS.map((provider) => down[provider.id]
      ? { id: provider.id, name: provider.name, status: "unavailable", listedCount: 1, error: "fetch failed" }
      : { id: provider.id, name: provider.name, status: "ready", listedCount: 1 }),
  } as BackendSummary;
}

const claude = {
  kind: "claude",
  label: "Claude",
  available: true,
  methods: ["thread/start", "turn/start"],
  capabilities,
  executionModes: [{ mode: "default", label: "Default Access", available: true, isDefault: true }],
  launchpadOptions: {
    models: [{ id: "opus", label: "Opus 5.5", supportsReasoning: true, reasoningEfforts: ["low", "high"] }],
  },
} as BackendSummary;

const launchpad = {
  backend: "codex",
  directoryKey: "directory:/repo",
  directoryKind: "directory",
  directoryLabel: "Repo",
  directoryPath: "/repo",
  executionMode: "default",
  model: "gpt-6-sol",
  reasoningEffort: "medium",
  prompt: "",
  workMode: "local",
  createdAt: 1,
  updatedAt: 1,
} as NavigationLaunchpadDraft;

const RECENTS: readonly ModelSettingsRecent[] = [
  { backend: "codex", model: "@flint/qwen3-coder" },
  { backend: "codex", model: "@mathos/gpt-oss-120b" },
  { backend: "claude", model: "opus", reasoningEffort: "high" },
  { backend: "codex", model: "gpt-6-sol", reasoningEffort: "low" },
];

/** The provider a model id runs on, when it is a Codex model provider's. */
function providerOf(model: string | undefined): ProviderId | undefined {
  return PROVIDERS.find((provider) => provider.model === model)?.id;
}

type Command =
  | { kind: "pick"; row: number }
  | { kind: "status"; provider: ProviderId; down: boolean };

type Scenario = { down: Down; recents: number[]; commands: Command[] };

const scenarioArbitrary: fc.Arbitrary<Scenario> = fc.record({
  down: fc.record({ flint: fc.boolean(), mathos: fc.boolean() }),
  // Which Recent settings the store holds, in its order.
  recents: fc.shuffledSubarray([0, 1, 2, 3], { minLength: 1 }),
  commands: fc.array(fc.oneof(
    fc.record({ kind: fc.constant("pick" as const), row: fc.nat({ max: 3 }) }),
    fc.record({
      kind: fc.constant("status" as const),
      provider: fc.constantFrom<ProviderId>("flint", "mathos"),
      down: fc.boolean(),
    }),
  ), { minLength: 1, maxLength: 8, size: "max" }),
});

async function replay(scenario: Scenario) {
  const down: Down = { ...scenario.down };
  const recents = scenario.recents.map((index) => RECENTS[index]!);
  let latest = launchpad;
  let setDownState: (next: Down) => void = () => {};
  function Harness() {
    const [current, setCurrent] = useState(latest);
    const [providersDown, setProvidersDown] = useState(down);
    setDownState = setProvidersDown;
    const backends = useMemo(() => [codexBackend(providersDown), claude], [providersDown]);
    return (
      <Composer
        backends={backends}
        desktopApi={{
          listBackends: vi.fn(async () => ({ fetchedAt: 1, backends })),
          listModelSettingsRecents: (async ({ scope }: { scope: string }) => ({
            recents: scope === "composer" ? recents : [],
          })) as unknown as DesktopApi["listModelSettingsRecents"],
        }}
        directory={{ key: "directory:/repo", kind: "directory", label: "Repo", path: "/repo" }}
        launchpad={current}
        onUpdateLaunchpad={async (_key, patch) => {
          latest = applyNavigationLaunchpadProviderSettingsPatch<NavigationLaunchpadDraft>(latest, patch);
          setCurrent(latest);
        }}
        skills={[]}
      />
    );
  }

  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

  function check(label: string) {
    const panel = openModelSettings();
    const rail = within(panel).getByRole("listbox", { name: "Provider" });
    const railRow = (name: string) => within(rail).getByRole("option", { name: new RegExp(name) });
    const reasons = Object.fromEntries(PROVIDERS.map((provider) => [
      provider.id, railRow(provider.name).getAttribute("data-tooltip"),
    ])) as Record<ProviderId, string | null>;
    const dimmedReason = (provider: ProviderId | undefined) => provider && down[provider]
      ? { dimmed: true, reason: reasons[provider] }
      : { dimmed: false, reason: null };

    const recentList = within(panel).queryByRole("listbox", { name: "Recent settings" });
    const rows = recentList ? within(recentList).getAllByRole("option") : [];
    const currentRegion = within(panel).queryByRole("region", { name: "Current" });
    const currentRow = currentRegion?.querySelector(".model-settings__current-row");
    const observed = {
      label,
      rail: Object.fromEntries(PROVIDERS.map((provider) => [
        provider.id, railRow(provider.name).classList.contains("is-unavailable"),
      ])),
      recents: rows.map((row) => ({
        name: row.getAttribute("aria-label"),
        dimmed: row.classList.contains("is-unavailable"),
        reason: row.getAttribute("data-tooltip"),
      })),
      current: currentRow ? {
        dimmed: currentRow.classList.contains("is-unavailable"),
        reason: currentRow.getAttribute("data-tooltip"),
        description: currentRegion!.getAttribute("aria-description"),
      } : undefined,
    };
    const currentState = dimmedReason(providerOf(latest.model));
    expect(observed).toEqual({
      label,
      rail: { ...down },
      recents: rows.map((row) => {
        const name = row.getAttribute("aria-label");
        const provider = PROVIDERS.find((candidate) => name?.startsWith(`${candidate.name},`))?.id;
        return { name, ...dimmedReason(provider) };
      }),
      current: currentRow ? {
        ...currentState,
        description: currentState.dimmed ? currentState.reason : null,
      } : undefined,
    });
    // A dimmed row always says why: the reason is the rail's, never blank.
    for (const provider of PROVIDERS) {
      if (down[provider.id]) expect(reasons[provider.id]).toMatch(/did not answer/);
    }
    return { panel, rows };
  }

  render(<Harness />);
  await settle();
  check("open");
  for (const [step, command] of scenario.commands.entries()) {
    if (command.kind === "pick") {
      const { rows } = check(`${step}: before pick`);
      const row = rows[command.row % Math.max(rows.length, 1)];
      if (!row) continue;
      fireEvent.click(row);
    } else {
      down[command.provider] = command.down;
      act(() => { setDownState({ ...down }); });
    }
    await settle();
    check(`${step}: ${command.kind}`);
  }
  cleanup();
}

describe("Recent rows and Current follow their provider's rail row", () => {
  it("dims a picked offline setting as Current, and undims it when its provider comes back", () => replay({
    down: { flint: true, mathos: false },
    recents: [0, 1],
    commands: [
      { kind: "pick", row: 0 },
      { kind: "status", provider: "flint", down: false },
      { kind: "status", provider: "flint", down: true },
    ],
  }));

  it("holds for generated picks and provider outages", async () => {
    await fc.assert(fc.asyncProperty(scenarioArbitrary, replay), { numRuns: 5 });
  });
});
