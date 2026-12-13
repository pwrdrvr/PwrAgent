import { useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import type { ProjectForgeLink } from "@pwragent/shared/contracts/project-forge-links";
import "../src/renderer/src/styles/fonts.css";
import "../src/renderer/src/styles/app.css";
import {
  ProjectHeaderCard,
  type ProjectHeaderCardOptions,
} from "../src/renderer/src/features/navigation/ProjectHeaderCard";
import type { NavigationDirectoryView } from "../src/renderer/src/lib/navigation-loaded-rows";

const params = new URLSearchParams(location.search);
document.documentElement.dataset.theme = params.get("theme") ?? "dark";

/** One card: everything it prints that a user or a machine can make long. */
export type ProjectCardCase = {
  id: string;
  branch: string;
  ahead?: number;
  path?: string;
  /** The window's peer, for a remote window's card. */
  remote?: string;
  title?: string;
  localDetail?: string;
  peers?: string[];
  forge?: Array<Pick<ProjectForgeLink, "host" | "nameWithOwner" | "role">>;
};

/** Checkout branches and labels the project card has to fit, short to pathological. */
const defaultCases: ProjectCardCase[] = [
  { id: "short", branch: "main" },
  { id: "prefixed", branch: "harold/pwr-684-linux-clipboard-parity" },
  { id: "prefixed-ahead", branch: "harold/pwr-684-linux-clipboard-parity", ahead: 12 },
  { id: "unbroken", branch: "feature-branch-with-a-very-long-name-and-no-separators-anywhere-at-all" },
  { id: "long-path", branch: "claude/fix-the-thing-that-broke-the-other-thing", ahead: 3,
    path: "/Users/fixture-user/some/deeply/nested/workspace/folder/with-a-long-project-folder-name" },
  { id: "remote", branch: "agent/remote-machine-checkout-on-a-long-branch-name", ahead: 1,
    remote: "Build box / studio" },
  // A machine label with no break opportunity still has to wrap in the eyebrow.
  { id: "remote-unbroken", branch: "main", remote: "BUILDBOXRUNNER0042.CORP.EXAMPLE.INTERNAL" },
  // Pinned from the generated search (see the PR). A long machine name on the
  // local row hid "This Mac" and ran up to 477px past the card.
  { id: "long-machine-name", branch: "main",
    localDetail: "Harold's MacBook Pro (M5 Max, 128 GB, Studio Display)" },
  // A short forge state stays whole beside a repository name that ellipsizes.
  { id: "forge-fork", branch: "main",
    forge: [{ host: "github.com", nameWithOwner: "fixture-org/a-repository-name-long-enough-to-ellipsize",
      role: "fork" }] },
  // "On <host>": a self-hosted forge whose host has no break opportunity.
  { id: "forge-unbroken-host", branch: "main",
    forge: [{ host: "scm0042.engineering.corp.example.internal", nameWithOwner: "team/app", role: "repository" }] },
  // Twelve wide glyphs of tail plus a seven-digit ahead count left no head.
  { id: "wide-tail-ahead", branch: "fix/修复剪贴板同步问题修复剪贴板同步问题修复剪贴板", ahead: 1_234_567 },
];

// Forge links come from main through the preload; the fixture answers for it.
let forgeByKey = new Map<string, ProjectCardCase["forge"]>();
Object.assign(window, {
  pwragent: {
    readProjectForgeLinks: async ({ directoryKey }: { directoryKey: string }) => ({
      status: "ready",
      links: (forgeByKey.get(directoryKey) ?? []).map((link) => ({
        ...link,
        provider: "github",
        url: `https://${link.host}/${link.nameWithOwner}`,
      })),
    }),
  },
});

let renderCount = 0;
const keyFor = (entry: ProjectCardCase): string => `directory:${renderCount}:${entry.id}`;
forgeByKey = new Map(defaultCases.map((entry) => [keyFor(entry), entry.forge]));

const options = (entry: ProjectCardCase): ProjectHeaderCardOptions => ({
  localLabel: "This Mac",
  localDetail: entry.localDetail ?? "M5 Max",
  remoteMachineLabel: entry.remote,
  revealLabel: "Show in Finder",
  onReveal: () => {},
  onStartLocal: () => {},
  peers: (entry.peers ?? []).map((label, index) => ({
    instanceId: `peer-${index}`,
    label,
    availability: "available" as const,
  })),
  threads: [],
  onStartOnPeer: entry.peers ? () => {} : undefined,
  onOpenForgeLink: () => {},
});

const directory = (entry: ProjectCardCase): NavigationDirectoryView => ({
  key: keyFor(entry),
  kind: "directory",
  label: entry.title ?? "dormer",
  path: entry.path ?? "/Users/fixture-user/pwrdrvr/dormer",
  gitStatus: { currentBranch: entry.branch, ahead: entry.ahead ?? 0 },
});

let setCases: (cases: ProjectCardCase[]) => void = () => {};

function Fixture() {
  const [cases, set] = useState(defaultCases);
  setCases = set;
  return <main style={{ background: "var(--bg-sidebar)", minHeight: "100vh", padding: 24,
    display: "flex", flexWrap: "wrap", gap: 16, alignItems: "flex-start" }}>
    {cases.map((entry) => (
      // The card is `position: fixed` in the app; here each one sits in flow.
      <div key={keyFor(entry)} data-case={entry.id} className="pr-status-card project-card"
        style={{ position: "relative" }}>
        <ProjectHeaderCard directory={directory(entry)} options={options(entry)} onDone={() => {}} />
      </div>
    ))}
  </main>;
}

type Escape = { case: string; target: string; overflowPx: number };
type Problem = { case: string; problem: string };

let currentCases = defaultCases;
function caseOf(card: HTMLElement): ProjectCardCase | undefined {
  return currentCases.find((entry) => entry.id === card.dataset.case);
}

Object.assign(window, {
  /** Replace the cards, for a generated search; resolves once they are laid out. */
  async renderProjectCards(cases: ProjectCardCase[]): Promise<void> {
    renderCount += 1;
    forgeByKey = new Map(cases.map((entry) => [keyFor(entry), entry.forge]));
    currentCases = cases;
    flushSync(() => setCases(cases));
    // Forge links answer asynchronously, as they do from main.
    for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    await document.fonts.ready;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  },
  /**
   * Everything painted inside a card stays inside its content box. A run of
   * text that ends past the padding edge is the bug: the card does not clip,
   * so the text either touches the border or paints outside the card. The
   * target rows deliberately bleed 6px into the padding for their hover fill.
   */
  checkProjectCardContainment(): { checked: number; escapes: Escape[] } {
    const escapes: Escape[] = [];
    let checked = 0;
    for (const card of document.querySelectorAll<HTMLElement>("[data-case]")) {
      const style = getComputedStyle(card);
      const rect = card.getBoundingClientRect();
      const left = rect.left + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft);
      const right = rect.right - parseFloat(style.borderRightWidth) - parseFloat(style.paddingRight);
      const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const parent = node.parentElement!;
        if (!node.textContent?.trim() || parent.closest(".pr-status-card__branch-full")) continue;
        // A text run clipped by an ellipsizing ancestor paints only up to that box.
        let paintRight = Number.POSITIVE_INFINITY;
        for (let el: HTMLElement | null = parent; el && el !== card; el = el.parentElement) {
          if (getComputedStyle(el).overflowX !== "visible") {
            paintRight = Math.min(paintRight, el.getBoundingClientRect().right);
          }
        }
        const range = document.createRange();
        range.selectNodeContents(node);
        for (const box of range.getClientRects()) {
          checked += 1;
          const boxRight = Math.min(box.right, paintRight);
          const overflow = Math.max(boxRight - right, left - box.left);
          if (overflow > 0.5) {
            escapes.push({
              case: card.dataset.case!,
              target: `${parent.className}: ${node.textContent.trim().slice(0, 40)}`,
              overflowPx: Math.round(overflow * 10) / 10,
            });
          }
        }
      }
    }
    return { checked, escapes };
  },
  /**
   * Containment alone passes when a row is clipped to nothing or never
   * rendered, so each card must show what it is for: its branch row (some of
   * the name's head, and the whole tail and ahead count), and in every
   * machine or forge row some of the name and the whole state beside it.
   */
  checkProjectCardVisibility(): Problem[] {
    const problems: Problem[] = [];
    const showsSome = (el: HTMLElement | null): boolean => {
      if (!el?.textContent) return false;
      // A short name shows whole; a truncated one keeps a couple of characters.
      const truncated = el.scrollWidth > el.clientWidth + 1;
      return !truncated || el.getBoundingClientRect().width >= 16;
    };
    const showsAll = (el: HTMLElement, within: DOMRect): boolean => {
      const rect = el.getBoundingClientRect();
      return rect.width >= 1 && el.scrollWidth <= Math.ceil(rect.width) + 1 && rect.right <= within.right + 0.5;
    };
    for (const card of document.querySelectorAll<HTMLElement>("[data-case]")) {
      const id = card.dataset.case!;
      const row = card.querySelector<HTMLElement>(".project-card__branch");
      const branch = caseOf(card)?.branch.trim();
      if (branch && !row) problems.push({ case: id, problem: "no branch row" });
      if (row) {
        const rowRect = row.getBoundingClientRect();
        if (rowRect.width < 1 || rowRect.height < 1) {
          problems.push({ case: id, problem: "branch row not laid out" });
        } else {
          if (!showsSome(row.querySelector(".pr-status-card__branch-head"))) {
            problems.push({ case: id, problem: "branch head shrank to nothing" });
          }
          for (const part of row.querySelectorAll<HTMLElement>(
            ".pr-status-card__branch-tail, .project-card__branch-ahead",
          )) {
            if (part.textContent && !showsAll(part, rowRect)) {
              problems.push({ case: id, problem: `${part.className} clipped` });
            }
          }
        }
      }
      for (const target of card.querySelectorAll<HTMLElement>(".project-card__target")) {
        const targetRect = target.getBoundingClientRect();
        if (!showsSome(target.querySelector(".project-card__target-name"))) {
          problems.push({ case: id, problem: `target name hidden: ${target.textContent?.slice(0, 30)}` });
        }
        // A machine's name may ellipsize; a forge state ("Your fork") is short and shows whole.
        const state = target.querySelector<HTMLElement>(".project-card__target-state");
        const short = (state?.textContent?.length ?? 0) <= 10;
        if (state && !(short ? showsAll(state, targetRect) : showsSome(state))) {
          problems.push({ case: id, problem: `target state clipped: ${state.textContent?.slice(0, 30)}` });
        }
      }
    }
    return problems;
  },
  /** The header row holds the eyebrow alone: no branch beside "Project". */
  readProjectCardHeaders(): Array<{ case: string; header: string }> {
    return [...document.querySelectorAll<HTMLElement>("[data-case]")].map((card) => ({
      case: card.dataset.case!,
      header: card.querySelector(".pr-status-card__header")?.textContent ?? "",
    }));
  },
});

createRoot(document.getElementById("root")!).render(<Fixture />);
