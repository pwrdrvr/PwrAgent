import { createRoot } from "react-dom/client";
import "../src/renderer/src/styles/fonts.css";
import "../src/renderer/src/styles/app.css";
import {
  ProjectHeaderCard,
  type ProjectHeaderCardOptions,
} from "../src/renderer/src/features/navigation/ProjectHeaderCard";
import type { NavigationDirectoryView } from "../src/renderer/src/lib/navigation-loaded-rows";

const params = new URLSearchParams(location.search);
document.documentElement.dataset.theme = params.get("theme") ?? "dark";

/** Checkout branches the project card has to fit, short to pathological. */
const cases: Array<{ id: string; branch: string; ahead?: number; path?: string; remote?: string }> = [
  { id: "short", branch: "main" },
  { id: "prefixed", branch: "harold/pwr-684-linux-clipboard-parity" },
  { id: "prefixed-ahead", branch: "harold/pwr-684-linux-clipboard-parity", ahead: 12 },
  { id: "unbroken", branch: "feature-branch-with-a-very-long-name-and-no-separators-anywhere-at-all" },
  { id: "long-path", branch: "claude/fix-the-thing-that-broke-the-other-thing", ahead: 3,
    path: "/Users/fixture-user/some/deeply/nested/workspace/folder/with-a-long-project-folder-name" },
  { id: "remote", branch: "agent/remote-machine-checkout-on-a-long-branch-name", ahead: 1,
    remote: "Build box / studio" },
];

const options = (remote?: string): ProjectHeaderCardOptions => ({
  localLabel: "This Mac",
  localDetail: "M5 Max",
  remoteMachineLabel: remote,
  revealLabel: "Show in Finder",
  onReveal: () => {},
  onStartLocal: () => {},
  peers: [],
  threads: [],
  onOpenForgeLink: () => {},
});

const directory = (entry: (typeof cases)[number]) => ({
  key: `directory:${entry.id}`,
  kind: "directory",
  label: "dormer",
  path: entry.path ?? "/Users/fixture-user/pwrdrvr/dormer",
  gitStatus: { currentBranch: entry.branch, ahead: entry.ahead ?? 0 },
}) as unknown as NavigationDirectoryView;

function Fixture() {
  return <main style={{ background: "var(--bg-sidebar)", minHeight: "100vh", padding: 24,
    display: "flex", flexWrap: "wrap", gap: 16, alignItems: "flex-start" }}>
    {cases.map((entry) => (
      // The card is `position: fixed` in the app; here each one sits in flow.
      <div key={entry.id} data-case={entry.id} className="pr-status-card project-card"
        style={{ position: "relative" }}>
        <ProjectHeaderCard directory={directory(entry)} options={options(entry.remote)} onDone={() => {}} />
      </div>
    ))}
  </main>;
}

type Escape = { case: string; target: string; overflowPx: number };

Object.assign(window, {
  /**
   * Everything painted inside a card stays inside its content box. A run of
   * text that ends past the padding edge is the bug: the card does not clip,
   * so the text either touches the border or paints outside the card.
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
  /** The header row holds the eyebrow alone: no branch beside "Project". */
  readProjectCardHeaders(): Array<{ case: string; header: string }> {
    return [...document.querySelectorAll<HTMLElement>("[data-case]")].map((card) => ({
      case: card.dataset.case!,
      header: card.querySelector(".pr-status-card__header")?.textContent ?? "",
    }));
  },
});

createRoot(document.getElementById("root")!).render(<Fixture />);
