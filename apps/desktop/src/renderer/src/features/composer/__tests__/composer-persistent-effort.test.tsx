import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import fc from "fast-check";
import { useMemo, type ComponentProps } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { BackendModelOption, BackendSummary } from "@pwragent/shared/contracts/backend";
import type { DesktopApi } from "../../../lib/desktop-api";
import { navigationQueryFixture } from "../../../test/navigation-query-fixture";
import { modelSettingsPill, openModelSettings } from "../../../test/model-settings";
import { Composer as ProductionComposer } from "../Composer";

afterEach(cleanup);

/**
 * Persistent reaches a thread only while the selected model's catalog lists
 * it. Choosing it changes the effort and nothing else, so the thread keeps
 * its Speed; a catalog refresh or model switch that drops it shows a level
 * the model does list instead of a stale Persistent.
 */
function Composer(props: ComponentProps<typeof ProductionComposer>) {
  const desktopApi = useMemo<DesktopApi>(() => ({
    ...props.desktopApi,
    getNavigationQueryPage: props.desktopApi?.getNavigationQueryPage
      ?? (async (request) => navigationQueryFixture(request, props)),
  }), [props.desktopApi, props.directories, props.threads]);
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

const LEVELS = ["minimal", "low", "medium", "high", "xhigh"];
const PERSISTENT = "persistent";

function astra(efforts: string[]): BackendModelOption {
  return {
    id: "gpt-6.3-astra",
    label: "Astra",
    current: true,
    supportsReasoning: true,
    reasoningEfforts: efforts,
    supportsFast: true,
    serviceTiers: ["priority"],
  };
}

function codexBackend(models: BackendModelOption[]): BackendSummary {
  return {
    kind: "codex",
    label: "codex",
    available: true,
    methods: ["thread/start", "turn/start"],
    capabilities: {
      listThreads: true,
      createThread: true,
      resumeThread: true,
      renameThread: false,
      readThread: true,
      startTurn: true,
      interruptTurn: true,
      steerTurn: false,
      transcriptPagination: true,
      toolUse: false,
      approvalRequests: true,
      multiDirectoryThreads: true,
    },
    executionModes: [{ mode: "default", label: "Default Access", available: true, isDefault: true }],
    launchpadOptions: { models },
  } as BackendSummary;
}

const desktopApi: Partial<DesktopApi> = {
  onAgentEvent: () => () => undefined,
  listModelSettingsRecents: async () => ({ recents: [] }),
  recordModelSettingsRecent: vi.fn(async () => undefined),
};

function threadComposer(
  models: BackendModelOption[],
  thread: { model: string; reasoningEffort?: string },
  onSetThreadModelSettings = vi.fn(async () => undefined),
) {
  return (
    <Composer
      backends={[codexBackend(models)]}
      codexFastAllowed
      desktopApi={desktopApi as DesktopApi}
      disabled={false}
      onSetThreadModelSettings={onSetThreadModelSettings}
      skills={[]}
      thread={{
        id: "astra-thread",
        title: "Astra thread",
        titleSource: "explicit",
        source: "codex",
        ...thread,
        serviceTier: "priority",
        fastMode: true,
        executionMode: "default",
        linkedDirectories: [],
        inbox: { inInbox: false },
      }}
    />
  );
}

async function settle() {
  await act(async () => {
    await Promise.resolve();
  });
}

function persistentToggle(): HTMLElement | null {
  return within(openModelSettings()).queryByRole("button", { name: /^Persistent/ });
}

describe("composer Persistent effort", () => {
  it("sets only the effort when Persistent is chosen, so the thread keeps its Speed", async () => {
    const onSetThreadModelSettings = vi.fn(async () => undefined);
    const { rerender } = render(threadComposer(
      [astra([...LEVELS, PERSISTENT])],
      { model: "gpt-6.3-astra", reasoningEffort: "high" },
      onSetThreadModelSettings,
    ));
    await settle();

    fireEvent.click(persistentToggle()!);
    expect(onSetThreadModelSettings).toHaveBeenCalledExactlyOnceWith({ reasoningEffort: PERSISTENT });

    rerender(threadComposer(
      [astra([...LEVELS, PERSISTENT])],
      { model: "gpt-6.3-astra", reasoningEffort: PERSISTENT },
      onSetThreadModelSettings,
    ));
    await settle();
    expect(modelSettingsPill()).toHaveAttribute("data-effort", PERSISTENT);
    expect(within(openModelSettings()).getByRole("button", { name: "Fast" })).toHaveAttribute("aria-pressed", "true");
  });

  it("shows a listed level, never a stale Persistent, once the catalog drops it", async () => {
    await fc.assert(fc.asyncProperty(
      fc.shuffledSubarray(LEVELS, { minLength: 1 }),
      fc.boolean(),
      async (levels, switchModel) => {
        try {
          const { rerender } = render(threadComposer(
            [astra([...levels, PERSISTENT]), { ...astra(levels), id: "gpt-6.2-terra", label: "Terra", current: false }],
            { model: "gpt-6.3-astra", reasoningEffort: PERSISTENT },
          ));
          await settle();
          expect(modelSettingsPill()).toHaveAttribute("data-effort", PERSISTENT);

          // A refresh drops Persistent from Astra, or the thread moves to a
          // model that never listed it; the saved value stays "persistent".
          rerender(switchModel
            ? threadComposer(
              [astra([...levels, PERSISTENT]), { ...astra(levels), id: "gpt-6.2-terra", label: "Terra", current: false }],
              { model: "gpt-6.2-terra", reasoningEffort: PERSISTENT },
            )
            : threadComposer([astra(levels)], { model: "gpt-6.3-astra", reasoningEffort: PERSISTENT }));
          await settle();
          const shown = modelSettingsPill().getAttribute("data-effort");
          expect(shown).not.toBe(PERSISTENT);
          expect(shown === null || levels.includes(shown)).toBe(true);
          expect(persistentToggle()).toBeNull();
        } finally {
          cleanup();
        }
      },
    ), { numRuns: 5, examples: [[["low"], false], [["high", "minimal"], true]] });
  });
});
