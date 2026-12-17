import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DesktopApi } from "../../../lib/desktop-api";
import { FEDERATED_THREAD_SEARCH_DEBOUNCE_MS } from "../../../lib/useFederatedThreadSearch";
import { navigationQueryFixture } from "../../../test/navigation-query-fixture";
import { useComposerMentionSources } from "../useComposerMentionSources";
import { useComposerMentions } from "../useComposerMentions";
import { useComposerThreadSearch } from "../useComposerThreadSearch";

const target = { scope: "remote", instanceId: "mini" } as const;

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(window, { __pwragentFederationTarget: target });
});

afterEach(() => {
  Reflect.deleteProperty(window, "__pwragentFederationTarget");
  vi.useRealTimers();
});

async function tick() {
  await act(async () => { await vi.advanceTimersByTimeAsync(FEDERATED_THREAD_SEARCH_DEBOUNCE_MS); });
}

function fixture() {
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  const readFederationHealth = vi.fn(async () => {
    await pending;
    return { health: {
      enabled: true, role: "gateway" as const, status: "connected" as const,
      instanceId: "studio", localLabel: "Studio", peers: [],
    } };
  });
  const queries: string[] = [];
  const desktopApi: DesktopApi = {
    readFederationHealth,
    getNavigationQueryPage: async (request) => {
      const threads = [];
      if (request.federationTarget?.scope === "local" && request.query.kind === "search") {
        const title = request.query.text;
        queries.push(title);
        threads.push({ id: title, source: "codex" as const, title, titleSource: "explicit" as const,
          linkedDirectories: [], inbox: { inInbox: false } });
      }
      return navigationQueryFixture(request, { threads });
    },
  };
  return { desktopApi, finish, queries, readFederationHealth };
}

function renderCompactViewer(desktopApi: DesktopApi) {
  return renderHook(() => {
    const navigation = useComposerMentionSources({ desktopApi, federationTarget: target });
    return useComposerMentions({ sources: {
      viewerSearch: navigation.viewerSearch,
      ensureNavigationLoaded: navigation.ensureLoaded,
      releaseNavigationLoaded: navigation.release,
      navigationLoading: navigation.loading,
      navigationSettledQuery: navigation.settledQuery,
    } });
  });
}

it("keeps a long query alive when the viewer page beats an identity retry", async () => {
  const { desktopApi, finish, queries, readFederationHealth } = fixture();
  readFederationHealth.mockRejectedValueOnce(new Error("Temporarily unavailable"));
  const { result, unmount } = renderCompactViewer(desktopApi);
  await act(async () => { result.current.handleChange("#first"); });
  await tick();
  await act(async () => { result.current.handleChange(""); });
  await act(async () => { result.current.handleChange("#transfer"); });
  await tick();
  expect(readFederationHealth).toHaveBeenCalledTimes(2);
  expect(queries).toEqual(["first", "transfer"]);
  expect(result.current.popover).toBeNull();
  await act(async () => { finish(); });
  expect(result.current.popover).toBeTruthy();
  expect(queries).toEqual(["first", "transfer"]);
  unmount();
});

it("keeps a compact viewer query alive without a fleet search callback", async () => {
  const { desktopApi, finish } = fixture();
  finish();
  const { result, unmount } = renderCompactViewer(desktopApi);
  await act(async () => { result.current.handleChange("#transfer"); });
  await tick();
  expect(result.current.popover).toBeTruthy();
  unmount();
});

async function replay(inputs: string[]) {
  const { desktopApi, finish, queries, readFederationHealth } = fixture();
  const { result, rerender, unmount } = renderHook(({ query }) => {
    const navigation = useComposerMentionSources({ desktopApi, federationTarget: target });
    const search = useComposerThreadSearch({ query, viewerSearch: navigation.viewerSearch });
    return { search, ensure: navigation.ensureLoaded };
  }, { initialProps: { query: "" } });
  for (const query of inputs) {
    rerender({ query });
    act(() => result.current.ensure(query));
    await tick();
  }
  await act(async () => { finish(); });
  await tick();
  const ids = result.current.search.results.map((thread) => thread.id);
  unmount();
  return { ids, pages: queries.length, health: readFederationHealth.mock.calls.length };
}

it("shares one slow identity read across edits and never repeats a page on identity arrival", async () => {
  expect(await replay(["file", "files"])).toEqual({ ids: ["files"], pages: 2, health: 1 });
});
