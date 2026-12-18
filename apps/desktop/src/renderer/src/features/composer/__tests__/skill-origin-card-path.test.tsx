import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { AppServerSkillSummary } from "@pwragent/shared/contracts/normalized-app-server";
import { expect, it, vi } from "vitest";
import { splitPathSegments } from "../../../lib/path-wrapping-segments";
import { useSkillOriginCard } from "../SkillOriginChip";

/**
 * The skill origin card's path wraps only between directories.
 *
 * The card used to put a `<wbr>` after each slash. That added break points at
 * the slashes but kept the browser's own after every hyphen, and a greedy line
 * still took the hyphen: headless Chromium broke `Open /a-a0a0a-a0-a000` inside
 * the name at 160px. The path now renders through PathWrappingText, one inline
 * block per directory, so a hyphen inside a name is never a line end.
 */
const SKILL_PATH = "/srv/agents/harbor-docs/.agents/skills/release-notes-draft/SKILL.md";

function Harness(props: { skill: AppServerSkillSummary }) {
  const card = useSkillOriginCard({
    desktopApi: { copyText: vi.fn(), openMarkdownFileViewer: vi.fn() },
    // A peer's path is shown as-is, so the test does not depend on $HOME.
    remoteInstanceLabel: "Build box",
  });
  return (
    <>
      <button
        type="button"
        onClick={(event) => card.openFromKeyboard(props.skill, event.currentTarget, event.currentTarget)}
      >
        Open origin
      </button>
      {card.cardNode}
    </>
  );
}

it("renders the skill path in directory segments with its text unchanged", async () => {
  render(<Harness skill={{
    name: "release-notes-draft",
    path: SKILL_PATH,
    origin: { kind: "project", label: "Harbor", directoryIndex: 0 },
  }} />);
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Open origin" }));
  });
  const path = document.querySelector(".skill-origin-card__path");
  expect(path).toHaveTextContent(SKILL_PATH);
  expect(path?.querySelector("wbr")).toBeNull();
  expect([...(path?.querySelectorAll(".path-wrapping-text__segment") ?? [])].map((node) => node.textContent))
    .toEqual(splitPathSegments(SKILL_PATH));
});
