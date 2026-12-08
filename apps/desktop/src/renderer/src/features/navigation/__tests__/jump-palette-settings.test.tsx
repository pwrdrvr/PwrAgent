import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useCallback, useMemo, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildFederatedThreadRef } from "@pwragent/shared/contracts/federation";
import type { NavigationQueryPage, NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { McpConnectionStatus } from "@pwragent/shared/contracts/mcp-connections";
import { SidebarSearchPopup } from "../SidebarSearchPopup";
import { JUMP_MAX_SETTINGS_RESULTS, type JumpPaletteSettingsSource } from "../useJumpPaletteSettings";
import { SettingsScreen } from "../../settings/SettingsScreen";
import { useSettingsRouteRequests } from "../../settings/useSettingsRouteRequests";
import type { DesktopSettingsState } from "../../settings/useDesktopSettings";
import { createSettingsSnapshot } from "../../../test/settings-snapshot";

const emptyPage: NavigationQueryPage = {
  protocol: 2, queryKey: "search", generation: "generation", ownerEpoch: "owner",
  countsRevision: "counts", counts: { total: 0, active: 0, unread: 0, review: 0 },
  coverage: { state: "complete" }, entries: [], complete: true,
};
const listMcpConnections = vi.fn(async (): Promise<{ connections: McpConnectionStatus[] }> => ({ connections: [] }));
const desktopApi = {
  platform: "darwin",
  getNavigationQueryPage: vi.fn(async () => emptyPage),
  releaseNavigationQuery: vi.fn(async () => undefined),
  jumpSearchRemoteThreads: vi.fn(async () => ({ results: [] as NavigationThreadSummary[] })),
  listAcpAgents: vi.fn(async () => ({ entries: [] })),
  listMcpConnections,
};
vi.mock("../../../lib/desktop-api", () => ({ getDesktopApi: () => desktopApi }));

const QUIT = "Confirm quit when threads or terminals are active";
const LINEAR_PASTE = "Attach images in text pasted from Linear";

function thread(id: string, title: string, updatedAt: number): NavigationThreadSummary {
  return {
    id, title, updatedAt, titleSource: "explicit", source: "codex",
    inbox: { inInbox: true }, linkedDirectories: [],
  } as NavigationThreadSummary;
}

function peerThread(id: string, title: string): NavigationThreadSummary {
  return {
    ...thread(id, title, 1_000),
    federation: {
      ref: buildFederatedThreadRef({ backend: "codex", instanceId: "peer-laptop", threadId: id }),
      instanceLabel: "Laptop",
      peerStatus: "connected",
      capabilities: [],
    },
  } as NavigationThreadSummary;
}

function settingsState(): DesktopSettingsState {
  const snapshot = createSettingsSnapshot();
  return {
    clearSecret: vi.fn(async () => true),
    composerImplementation: snapshot.experimental.chatReplyComposer.value,
    loading: false,
    refresh: vi.fn(async () => undefined),
    replaceSecret: vi.fn(async () => true),
    saving: false,
    snapshot,
    writeConfig: vi.fn(async () => true),
    writeConfigWithSnapshot: vi.fn(async () => snapshot),
  };
}

/** The palette and Settings, wired the way App wires them. */
function PaletteOverSettings(props: {
  threads: NavigationThreadSummary[];
  settings: DesktopSettingsState;
  onJumpToThread?: (thread: NavigationThreadSummary) => void;
  onJumpToRemoteThread?: (thread: NavigationThreadSummary) => void;
  onSearchAllThreads?: (query: string) => void;
  paletteClosed?: boolean;
}) {
  const [paletteOpen, setPaletteOpen] = useState(!props.paletteClosed);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const route = useSettingsRouteRequests(useCallback(() => setSettingsOpen(true), []));
  const source = useMemo((): JumpPaletteSettingsSource => ({
    snapshot: props.settings.snapshot,
    onOpen: route.openSettingsTarget,
    onSearch: route.openSettingsSearch,
  }), [props.settings.snapshot, route.openSettingsSearch, route.openSettingsTarget]);
  return (
    <>
      <button type="button" onClick={() => route.openSettingsSection("about")}>Open About</button>
      <button type="button" onClick={() => setPaletteOpen(true)}>Open palette</button>
      {paletteOpen ? (
        <SidebarSearchPopup
          threads={props.threads}
          settings={source}
          onJumpToThread={props.onJumpToThread ?? (() => undefined)}
          onJumpToRemoteThread={props.onJumpToRemoteThread}
          onSearchAllThreads={props.onSearchAllThreads}
          onClose={() => setPaletteOpen(false)}
        />
      ) : null}
      {settingsOpen ? (
        <SettingsScreen
          initialSection={route.initialSection}
          initialSubsection={route.initialSubsection}
          openRequest={route.openRequest}
          settings={props.settings}
          onClose={() => setSettingsOpen(false)}
        />
      ) : null}
    </>
  );
}

function paletteField(): HTMLElement {
  return screen.getByRole("combobox", { name: "Jump to thread" });
}

function rowTitles(): string[] {
  const grid = screen.queryByRole("grid");
  return grid
    ? within(grid).getAllByRole("row").map((row) => row.querySelector(".jump-palette__row-title")?.textContent ?? "")
    : [];
}

function activeRow(): HTMLElement {
  const cell = document.getElementById(paletteField().getAttribute("aria-activedescendant")!)!;
  return cell.closest<HTMLElement>('[role="row"]')!;
}

/** Arrow down until the active row is the one titled `title`. */
function arrowTo(title: string): void {
  for (let step = 0; step < 20; step += 1) {
    if (activeRow().querySelector(".jump-palette__row-title")?.textContent === title) return;
    fireEvent.keyDown(paletteField(), { key: "ArrowDown" });
  }
  throw new Error(`No palette row titled ${title}`);
}

async function type(query: string): Promise<void> {
  fireEvent.change(paletteField(), { target: { value: query } });
  // The owner search's debounce, then the corpus chunk.
  await waitFor(() => expect(screen.queryByText("Searching threads…")).not.toBeInTheDocument());
}

beforeEach(() => {
  listMcpConnections.mockClear();
  desktopApi.jumpSearchRemoteThreads.mockResolvedValue({ results: [] });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the jump palette's Settings results", () => {
  it("lists matching settings after the threads and opens the chosen one revealed", async () => {
    const jumped = vi.fn();
    render(
      <PaletteOverSettings
        threads={[thread("t1", "Confirm quit dialog copy", 2_000)]}
        settings={settingsState()}
        onJumpToThread={jumped}
      />,
    );
    await type("confirm quit");
    await screen.findByText(QUIT);

    // The thread still leads and is the row Enter opens; Settings follow
    // under their own divider.
    const titles = rowTitles();
    expect(titles[0]).toBe("Confirm quit dialog copy");
    expect(titles).toContain(QUIT);
    expect(activeRow()).toHaveTextContent("Confirm quit dialog copy");
    expect(screen.getByRole("grid")).toHaveAccessibleName("Threads and settings");
    const divider = screen.getByText("Settings", { selector: ".jump-palette__section-divider" });
    expect(divider).toHaveAttribute("aria-hidden", "true");

    // Its row says where it lives, as a description of its title cell.
    arrowTo(QUIT);
    const title = document.getElementById(paletteField().getAttribute("aria-activedescendant")!)!;
    expect(title).toHaveAttribute("role", "gridcell");
    expect(title).toHaveAccessibleDescription("General Quit confirmation Settings");

    fireEvent.keyDown(paletteField(), { key: "Enter" });
    expect(jumped).not.toHaveBeenCalled();
    expect(screen.queryByRole("combobox", { name: "Jump to thread" })).not.toBeInTheDocument();
    const control = await screen.findByRole("switch", { name: QUIT });
    await waitFor(() => expect(control).toHaveFocus());
    expect(control.closest(".settings-field")).toHaveAttribute("data-search-revealed");
  });

  it("routes Settings already open on another page to the chosen setting", async () => {
    render(<PaletteOverSettings threads={[]} settings={settingsState()} paletteClosed />);
    fireEvent.click(screen.getByRole("button", { name: "Open About" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "About" })).toHaveAttribute("aria-current", "page"));
    fireEvent.click(screen.getByRole("button", { name: "Open palette" }));

    await type("confirm quit");
    await screen.findByText(QUIT);
    arrowTo(QUIT);
    fireEvent.keyDown(paletteField(), { key: "Enter" });

    const control = await screen.findByRole("switch", { name: QUIT });
    await waitFor(() => expect(control).toHaveFocus());
  });

  it("caps the group and opens every match in Settings search", async () => {
    render(<PaletteOverSettings threads={[]} settings={settingsState()} />);
    await type("codex");
    const all = await screen.findByText(/^Show all \d+ Settings matches$/);
    const settingRows = screen.getAllByRole("row").filter((row) => row.textContent?.endsWith("Settings"));
    expect(settingRows).toHaveLength(JUMP_MAX_SETTINGS_RESULTS);
    // The way into Settings search is not counted as a result.
    expect(screen.getByText(`${JUMP_MAX_SETTINGS_RESULTS} results`)).toBeInTheDocument();

    arrowTo(all.textContent!);
    fireEvent.keyDown(paletteField(), { key: "Enter" });
    const search = await screen.findByRole("combobox", { name: "Search settings" });
    expect(search).toHaveValue("codex");
    await waitFor(() => expect(search).toHaveFocus());
    expect(screen.getByRole("listbox", { name: "Settings search results" })).toBeInTheDocument();
  });

  it("says what a setting waits on, as Settings search does", async () => {
    render(<PaletteOverSettings threads={[]} settings={settingsState()} />);
    await type("pasted from linear");
    const row = (await screen.findByText(LINEAR_PASTE)).closest<HTMLElement>('[role="row"]')!;
    await waitFor(() => expect(row).toHaveTextContent("Connect Linear first"));
    expect(listMcpConnections).toHaveBeenCalledOnce();
  });

  it("lists no settings for an empty query or one narrowed to a project", async () => {
    render(
      <PaletteOverSettings
        threads={[thread("t1", "Theme work", 2_000)]}
        settings={settingsState()}
      />,
    );
    await act(async () => {});
    const settingRows = () => screen.queryAllByRole("row").filter((row) => row.textContent?.endsWith("Settings"));
    expect(settingRows()).toEqual([]);
    await type("theme");
    await waitFor(() => expect(settingRows().length).toBeGreaterThan(0));
    await type("@pwragent theme");
    expect(settingRows()).toEqual([]);
    expect(screen.queryByText(/^Show all/)).not.toBeInTheDocument();
  });

  it("leaves a match found only in a description to the search of message content", async () => {
    const searchAll = vi.fn();
    render(<PaletteOverSettings threads={[]} settings={settingsState()} onSearchAllThreads={searchAll} />);
    // The corpus is loaded: a query that names a setting lists it.
    await type("confirm quit");
    await screen.findByText(QUIT);

    // "countdown" is only in that setting's description. Settings search finds
    // it; the palette lists nothing, and ↵ searches message content as before.
    await type("countdown");
    // Settings search does find it, so the palette does not say no setting does.
    expect(await screen.findByText("No threads match")).toBeInTheDocument();
    expect(screen.queryByRole("grid")).not.toBeInTheDocument();
    fireEvent.keyDown(paletteField(), { key: "Enter" });
    expect(searchAll).toHaveBeenCalledWith("countdown");
  });

  it("keeps a peer's thread ahead of the Settings it shares a query with", async () => {
    const peer = peerThread("p1", "Quit flow on the laptop");
    desktopApi.jumpSearchRemoteThreads.mockResolvedValue({ results: [peer] });
    const jumpedRemote = vi.fn();
    render(<PaletteOverSettings threads={[]} settings={settingsState()} onJumpToRemoteThread={jumpedRemote} />);
    await type("quit");
    await screen.findByText("Quit flow on the laptop");
    await screen.findByText(QUIT);

    const titles = rowTitles();
    expect(titles[0]).toBe("Quit flow on the laptop");
    expect(titles.indexOf(QUIT)).toBeGreaterThan(0);
    // Each group sits under its own divider, in row order.
    const dividers = [...document.querySelectorAll(".jump-palette__section-divider")];
    expect(dividers.map((node) => node.textContent)).toEqual(["Other instances", "Settings"]);
    const peerRow = screen.getByText("Quit flow on the laptop").closest('[role="row"]')!;
    const settingRow = screen.getByText(QUIT).closest('[role="row"]')!;
    const follows = (earlier: Node, later: Node) =>
      Boolean(earlier.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(follows(dividers[0]!, peerRow) && follows(peerRow, dividers[1]!) && follows(dividers[1]!, settingRow)).toBe(true);

    fireEvent.keyDown(paletteField(), { key: "Enter" });
    expect(jumpedRemote).toHaveBeenCalledWith(peer);
  });
});
