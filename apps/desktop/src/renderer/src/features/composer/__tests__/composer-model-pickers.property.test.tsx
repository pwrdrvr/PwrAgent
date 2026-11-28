import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import fc from "fast-check";
import { useMemo, type ComponentProps } from "react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { BackendModelOption, BackendSummary } from "@pwragent/shared/contracts/backend";
import type { DesktopApi } from "../../../lib/desktop-api";
import { navigationQueryFixture } from "../../../test/navigation-query-fixture";
import {
  codexCatalogWithChoiceArbitrary,
  expectModelSettingsToList,
  expectedModelDropdown,
} from "../../../test/model-catalog";
import { modelSettingsPill, openModelSettings } from "../../../test/model-settings";
import { Composer as ProductionComposer } from "../Composer";

/**
 * The rule the review card broke: every model picker lists a catalog the
 * way the composer's model chip does (`buildModelMenu`). These generate
 * catalogs instead of naming one, so a superseded model, a provider's model
 * or an order nobody wrote down cannot slip past.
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
      startReview: true,
      reviewRunner: true,
      reviewRunMode: true,
      reviewCodexSubAgent: true,
    },
    executionModes: [{ mode: "default", label: "Default Access", available: true, isDefault: true }],
    launchpadOptions: { models },
  } as BackendSummary;
}

async function renderThreadComposer(models: BackendModelOption[], threadModel: string) {
  render(
    <Composer
      backends={[codexBackend(models)]}
      desktopApi={{
        onAgentEvent: () => () => undefined,
        listModelSettingsRecents: async () => ({ recents: [] }),
        recordModelSettingsRecent: vi.fn(async () => undefined),
        startReview: vi.fn(),
      }}
      disabled={false}
      skills={[]}
      thread={{
        id: "codex-thread",
        title: "Codex thread",
        titleSource: "explicit",
        source: "codex",
        model: threadModel,
        executionMode: "default",
        linkedDirectories: [],
        inbox: { inInbox: false },
      }}
    />,
  );
  await act(async () => {
    await Promise.resolve();
  });
}

describe("composer model picker properties", () => {
  it("lists any catalog on the review card by the shared model menu rule", async () => {
    await fc.assert(fc.asyncProperty(codexCatalogWithChoiceArbitrary, async ([models, threadModel]) => {
      try {
        await renderThreadComposer(models, threadModel.id);
        fireEvent.change(screen.getByLabelText("Reply"), { target: { value: "/review" } });
        fireEvent.keyDown(screen.getByLabelText("Reply"), { key: "Enter" });
        const reviewCard = screen.getByRole("group", { name: "Review target" });
        // The rail picks the Codex model provider, so the list offers that
        // provider's models, as the composer's pill does.
        expectModelSettingsToList(
          openModelSettings("Reviewer model", within(reviewCard)),
          expectedModelDropdown({
            kind: "codex",
            models,
            thread: { model: threadModel.id },
            otherInline: true,
          }),
        );
      } finally {
        cleanup();
      }
    }), { numRuns: 10 });
  });

  it("checks the rail entry for the provider the reviewer pill names, for any catalog", async () => {
    await fc.assert(fc.asyncProperty(codexCatalogWithChoiceArbitrary, async ([models, threadModel]) => {
      try {
        await renderThreadComposer(models, threadModel.id);
        fireEvent.change(screen.getByLabelText("Reply"), { target: { value: "/review" } });
        fireEvent.keyDown(screen.getByLabelText("Reply"), { key: "Enter" });
        const reviewCard = within(screen.getByRole("group", { name: "Review target" }));
        const pillProvider = modelSettingsPill("Reviewer model", reviewCard)
          .querySelector(".model-settings__pill-provider")?.textContent;
        const panel = openModelSettings("Reviewer model", reviewCard);
        // The rail and its Unavailable list: every listbox named Provider.
        const checked = within(panel).getAllByRole("listbox")
          .filter((list) => (list.getAttribute("aria-label") ?? "").startsWith("Provider"))
          .flatMap((list) => within(list).getAllByRole("option"))
          .filter((option) => option.getAttribute("aria-selected") === "true")
          .map((option) => option.querySelector(".model-settings__option-label")?.textContent);
        expect(checked).toEqual([pillProvider]);
      } finally {
        cleanup();
      }
    }), { numRuns: 10 });
  });

  it("lists an existing thread's own provider in the model pill by the same rule", async () => {
    await fc.assert(fc.asyncProperty(codexCatalogWithChoiceArbitrary, async ([models, threadModel]) => {
      try {
        await renderThreadComposer(models, threadModel.id);
        expectModelSettingsToList(openModelSettings(), expectedModelDropdown({
          kind: "codex",
          models,
          thread: { model: threadModel.id },
          otherInline: true,
        }));
      } finally {
        cleanup();
      }
    }), { numRuns: 10 });
  });
});
