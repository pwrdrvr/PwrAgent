import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type BackendSummary } from "@pwragent/shared/contracts/backend";
import { type NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { NavigationDirectoryView as NavigationDirectorySummary } from "../../../lib/navigation-loaded-rows";
import { FixtureSidebar as Sidebar } from "../../../test/navigation-presentation-fixture";

// The project machine menu ("New chat on") has three openers per project:
// the header's chevron, the project index's chevron, and (for a project set
// up only on a peer) a lone "+" in each that is the chevron. One menu is open
// at most. The rule this model holds the real Sidebar to:
//
// - An opener's click opens the menu for its project, shown expanded on that
//   opener only; the same opener's second click closes it.
// - Any other click (a "+", a project name, a machine, outside) closes it,
//   as does Escape or the last peer going away.

const backends = [
  {
    id: "codex",
    label: "Codex",
    kind: "codex",
    status: "ready",
    capabilities: { listThreads: true, readThread: true, startTurn: true, interruptTurn: true, steerTurn: true },
  } as unknown as BackendSummary,
];

const LOCAL = ["quill", "relay"] as const;
const REMOTE = "harbor";
const PROJECTS = [...LOCAL, REMOTE] as const;
type Project = (typeof PROJECTS)[number];
const PEER = { availability: "available" as const, instanceId: "studio", label: "Studio Mac" };

function thread(label: string): NavigationThreadSummary {
  return {
    id: `t-${label}`,
    title: `Thread in ${label}`,
    titleSource: "explicit",
    source: "codex",
    executionMode: "default",
    updatedAt: 1_700_000_000_000,
    inbox: { inInbox: true, reason: "new-thread" },
    linkedDirectories: [{ id: `dir-${label}`, label, path: `/fixture/${label}`, kind: "local" }],
  } as NavigationThreadSummary;
}

function directory(label: Project): NavigationDirectorySummary {
  return {
    key: `directory:/fixture/${label}`,
    kind: "directory",
    label,
    path: `/fixture/${label}`,
    threadKeys: [`codex:t-${label}`],
    ...(label === REMOTE ? { localAvailability: "unconfigured" } : {}),
  } as NavigationDirectorySummary;
}

type MenuCommand =
  | { kind: "railChevron" | "headerChevron"; project: Project }
  | { kind: "railPlus" | "headerPlus"; project: (typeof LOCAL)[number] }
  | { kind: "jump"; project: Project }
  | { kind: "pick" | "escape" | "outside" }
  | { kind: "peers"; connected: boolean };

type Open = { project: Project; opener: "rail" | "header" } | null;

const menuName = (project: string) => `Start a new thread in ${project} on another machine`;
const railMachines = (project: string) => `Pick a machine for a thread in ${project}`;

function replayMachineMenu(commands: readonly MenuCommand[]): void {
  const onCreateThreadOnFederationTarget = vi.fn(async () => undefined);
  const onOpenLaunchpad = vi.fn(async () => undefined);
  const threads = PROJECTS.map(thread);
  const element = (connected: boolean) => (
    <Sidebar
      backends={backends}
      browseMode="directories"
      directories={PROJECTS.map(directory)}
      inboxThreads={threads}
      loading={false}
      creatingThread={undefined}
      threads={threads}
      onBrowseModeChange={() => undefined}
      onCreateThread={async () => undefined}
      onOpenLaunchpad={onOpenLaunchpad}
      onSelectThread={() => undefined}
      projectIndexHidden={false}
      onProjectIndexHiddenChange={() => undefined}
      projectIndexWidth={null}
      onProjectIndexWidthChange={() => undefined}
      newThreadFederationTargets={connected ? [PEER] : []}
      onCreateThreadOnFederationTarget={onCreateThreadOnFederationTarget}
    />
  );
  let connected = true;
  let open = null as Open;
  const view = render(element(connected));
  const nav = () => screen.getByRole("navigation", { name: "Project index" });
  const button = (name: string, root: HTMLElement = document.body): HTMLElement | null =>
    [...root.querySelectorAll<HTMLElement>("button")].find((candidate) =>
      candidate.getAttribute("aria-label") === name) ?? null;
  const headerMachines = (project: string): HTMLElement | null => {
    const inNav = nav();
    return [...document.querySelectorAll<HTMLElement>("button")].find((candidate) =>
      candidate.getAttribute("aria-label") === menuName(project) && !inNav.contains(candidate)) ?? null;
  };
  const check = (label: string): void => {
    const menu = document.querySelector<HTMLElement>("[role='menu'].new-thread-menu__card");
    const expanded = (target: HTMLElement | null) => target?.getAttribute("aria-expanded") ?? "absent";
    const seen = {
      label,
      menu: menu?.getAttribute("aria-label") ?? null,
      openers: Object.fromEntries(PROJECTS.flatMap((project) => [
        [`rail:${project}`, expanded(button(railMachines(project), nav()))],
        [`header:${project}`, expanded(headerMachines(project))],
      ])),
    };
    const want = {
      label,
      menu: open ? menuName(open.project) : null,
      openers: Object.fromEntries(PROJECTS.flatMap((project) => [
        [`rail:${project}`, connected ? String(open?.project === project && open.opener === "rail") : "absent"],
        [`header:${project}`, connected ? String(open?.project === project && open.opener === "header") : "absent"],
      ])),
    };
    expect(seen).toEqual(want);
  };

  try {
    check("start");
    for (const [step, command] of commands.entries()) {
      const label = `${step}: ${JSON.stringify(command)}`;
      switch (command.kind) {
        case "railChevron":
        case "headerChevron": {
          if (!connected) continue;
          const opener = command.kind === "railChevron" ? "rail" : "header";
          const target = opener === "rail"
            ? button(railMachines(command.project), nav())
            : headerMachines(command.project);
          act(() => {
            fireEvent.click(target!);
          });
          open = open?.project === command.project && open.opener === opener
            ? null
            : { project: command.project, opener };
          break;
        }
        case "railPlus":
        case "headerPlus": {
          const target = command.kind === "railPlus"
            ? button(`Start a thread in ${command.project}`, nav())
            : button(`Open new thread launchpad for ${command.project}`);
          act(() => {
            fireEvent.click(target!);
          });
          open = null;
          break;
        }
        case "jump": {
          const target = [...nav().querySelectorAll<HTMLElement>(".project-index__item")]
            .find((item) => item.textContent?.startsWith(command.project));
          act(() => {
            fireEvent.click(target!);
          });
          open = null;
          break;
        }
        case "pick": {
          if (!open) continue;
          const item = document.querySelector<HTMLElement>("[role='menu'] [role='menuitem']");
          act(() => {
            fireEvent.click(item!);
          });
          const called = onCreateThreadOnFederationTarget.mock.calls.at(-1) as unknown[] | undefined;
          expect({ label, call: called?.slice(0, 1), project: (called?.[1] as { label?: string })?.label })
            .toEqual({ label, call: [PEER.instanceId], project: open.project });
          open = null;
          break;
        }
        case "escape": {
          act(() => {
            fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
          });
          open = null;
          break;
        }
        case "outside": {
          act(() => {
            fireEvent.click(document.body);
          });
          open = null;
          break;
        }
        case "peers": {
          connected = command.connected;
          view.rerender(element(connected));
          if (!connected) open = null;
          break;
        }
      }
      check(label);
    }
  } finally {
    cleanup();
  }
}

const project = fc.constantFrom<Project>(...PROJECTS);
const local = fc.constantFrom(...LOCAL);
const command: fc.Arbitrary<MenuCommand> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constantFrom("railChevron" as const, "headerChevron" as const), project }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constantFrom("railPlus" as const, "headerPlus" as const), project: local }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("jump" as const), project }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constantFrom("pick" as const, "escape" as const, "outside" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("peers" as const), connected: fc.boolean() }) },
);

describe("project machine menu openers", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Shrunk counterexample: the index's "+" stopped its click, so the window
  // listener that closes the machine menu never heard it, and the menu
  // stayed open over the launchpad the "+" had just opened.
  it("closes the machine menu when the index's + opens a launchpad", () => {
    replayMachineMenu([
      { kind: "railChevron", project: "quill" },
      { kind: "railPlus", project: "quill" },
      { kind: "railChevron", project: "quill" },
    ]);
  });

  it("toggles on its own opener and moves between openers", () => {
    replayMachineMenu([
      { kind: "headerChevron", project: "relay" },
      { kind: "railChevron", project: "relay" },
      { kind: "railChevron", project: "relay" },
      { kind: "railChevron", project: "harbor" },
      { kind: "headerChevron", project: "harbor" },
      { kind: "headerChevron", project: "harbor" },
    ]);
  });

  it("matches the one-menu model across header and index openers", () => {
    fc.assert(
      fc.property(fc.array(command, { minLength: 1, maxLength: 8, size: "max" }), (commands) => {
        replayMachineMenu(commands);
      }),
      { numRuns: 5 },
    );
  });
});

// The index's "+" and chevron are the header's: for every project the two
// offer the same controls, and the two "+" buttons make the same call.
describe("project index launch parity with the header", () => {
  it.each([true, false])("offers each project's header controls in the index (peers: %s)", (connected) => {
    const draft = (label: string) => ({
      directoryKey: `directory:/fixture/${label}`,
      directoryKind: "directory",
      directoryLabel: label,
      prompt: "half-written",
      backend: "codex",
    });
    const projects = [
      directory("quill"),
      { ...directory("relay"), launchpad: draft("relay") } as NavigationDirectorySummary,
      directory(REMOTE),
    ];
    const onOpenLaunchpad = vi.fn(async () => undefined);
    const threads = PROJECTS.map(thread);
    render(
      <Sidebar
        backends={backends}
        browseMode="directories"
        directories={projects}
        inboxThreads={threads}
        loading={false}
        creatingThread={undefined}
        threads={threads}
        onBrowseModeChange={() => undefined}
        onCreateThread={async () => undefined}
        onOpenLaunchpad={onOpenLaunchpad}
        onSelectThread={() => undefined}
        projectIndexHidden={false}
        onProjectIndexHiddenChange={() => undefined}
        projectIndexWidth={null}
        onProjectIndexWidthChange={() => undefined}
        newThreadFederationTargets={connected ? [PEER] : []}
        onCreateThreadOnFederationTarget={async () => undefined}
      />,
    );
    try {
      const nav = screen.getByRole("navigation", { name: "Project index" });
      const shape = (root: Element | null) => root
        ? [...root.querySelectorAll<HTMLElement>("button")].map((button) => [
          button.getAttribute("aria-haspopup") === "menu" ? "machines" : "launchpad",
          button.classList.contains("has-draft"),
        ])
        : [];
      for (const label of PROJECTS) {
        const header = [...document.querySelectorAll("section.directory-row")]
          .find((section) => section.getAttribute("data-directory-key") === `directory:/fixture/${label}`)!
          .querySelector(".directory-row__launchpad-cluster");
        const rail = [...nav.querySelectorAll("li")]
          .find((row) => row.querySelector(".project-index__label")?.textContent === label)!
          .querySelector(".project-index__launch");
        expect({ label, rail: shape(rail) }).toEqual({ label, rail: shape(header) });
      }
      for (const label of LOCAL) {
        act(() => {
          fireEvent.click(screen.getByRole("button", { name: `Open new thread launchpad for ${label}` }));
        });
        act(() => {
          fireEvent.click(screen.getByRole("button", { name: `Start a thread in ${label}` }));
        });
      }
      const calls = onOpenLaunchpad.mock.calls as unknown as [{ key: string }, unknown][];
      expect(calls.map(([dir, backend]) => [dir.key, backend])).toEqual(LOCAL.flatMap((label) => {
        const call = [`directory:/fixture/${label}`, label === "relay" ? "codex" : undefined];
        return [call, call];
      }));
    } finally {
      cleanup();
    }
  });
});
