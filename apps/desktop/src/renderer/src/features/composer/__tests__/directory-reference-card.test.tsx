import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { NavigationDirectorySummary } from "@pwragent/shared/contracts/navigation";
import { DATA_TOOLTIP_SELECTOR } from "../../../lib/DataTooltipLayer";
import { ComposerTiptapInput } from "../ComposerTiptapInput";
import type { ComposerSkillToken } from "../ComposerInputTypes";
import {
  useDirectoryReferenceCard,
  type DirectoryReferenceTarget,
} from "../DirectoryReferenceCard";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const present: NavigationDirectorySummary = {
  key: "directory:/src/pwrdrvr/PwrSuiteLab",
  kind: "directory",
  label: "PwrSuiteLab",
  path: "/src/pwrdrvr/PwrSuiteLab",
  repositoryKey: "github.com/pwrdrvr/PwrSuiteLab",
  threadKeys: [],
  needsAttentionCount: 0,
};

const missing: NavigationDirectorySummary = {
  ...present,
  key: "directory:/src/old/PwrSuiteLab",
  path: "/src/old/PwrSuiteLab",
  gitStatus: { syncState: "status-unavailable", directoryMissing: true },
};

function Harness(props: {
  target: DirectoryReferenceTarget;
  directories?: NavigationDirectorySummary[];
  onMoveProject?: (directory: NavigationDirectorySummary, returnFocus?: HTMLElement | null) => void;
  onReveal?: (path: string, label: string) => void;
  copyText?: (text: string) => Promise<void>;
}) {
  const card = useDirectoryReferenceCard({
    desktopApi: { copyText: props.copyText ?? vi.fn(async () => undefined) },
    directories: props.directories,
    onMoveProject: props.onMoveProject as never,
    onReveal: props.onReveal,
    revealLabel: props.onReveal ? "Show in Finder" : undefined,
  });
  return (
    <>
      <button
        aria-expanded={card.isOpenFor(props.target.path)}
        type="button"
        onClick={(event) => card.toggleFromPress(props.target, event.currentTarget)}
        onPointerEnter={(event) => card.hoverAnchor(props.target, event.currentTarget)}
        onPointerLeave={card.leaveAnchor}
      >
        Pill
      </button>
      {card.cardNode}
    </>
  );
}

function card(): HTMLElement {
  const node = document.querySelector<HTMLElement>(".directory-reference-card");
  if (!node) throw new Error("no folder card");
  return node;
}

it("shows a present project's path, repository, Copy Path and Show in Finder", async () => {
  const copyText = vi.fn(async () => undefined);
  const onReveal = vi.fn();
  render(<Harness
    target={{ path: present.path!, label: present.label, hint: "pwrdrvr" }}
    directories={[present, missing]}
    copyText={copyText}
    onReveal={onReveal}
    onMoveProject={vi.fn()}
  />);
  fireEvent.click(screen.getByRole("button", { name: "Pill" }));
  const group = card();
  expect(group).toHaveAccessibleName("Project: PwrSuiteLab");
  expect(within(group).getByText("pwrdrvr")).toBeInTheDocument();
  expect(group.querySelector(".directory-reference-card__path")).toHaveTextContent(present.path!);
  expect(within(group).getByText("github.com/pwrdrvr/PwrSuiteLab")).toBeInTheDocument();
  // Present on disk: no warning and no Move or Relink in the card.
  expect(group).not.toHaveAttribute("data-missing");
  expect(within(group).queryByRole("button", { name: "Move or Relink…" })).toBeNull();
  // Opened from the keyboard: focus starts on the first action.
  expect(within(group).getByRole("button", { name: "Copy Path" })).toHaveFocus();

  await act(async () => {
    fireEvent.click(within(group).getByRole("button", { name: "Copy Path" }));
  });
  expect(copyText).toHaveBeenCalledWith(present.path);
  expect(within(card()).getByRole("button", { name: "Copied" })).toBeInTheDocument();

  fireEvent.click(within(card()).getByRole("button", { name: "Show in Finder" }));
  expect(onReveal).toHaveBeenCalledWith(present.path, "PwrSuiteLab");
  expect(document.querySelector(".directory-reference-card")).toBeNull();
});

it("says a missing folder is missing and offers Move or Relink instead of Show in Finder", () => {
  const onMoveProject = vi.fn();
  render(<Harness
    target={{ path: missing.path!, label: missing.label }}
    directories={[present, missing]}
    onReveal={vi.fn()}
    onMoveProject={onMoveProject}
  />);
  const pill = screen.getByRole("button", { name: "Pill" });
  fireEvent.click(pill);
  const group = card();
  expect(group).toHaveAttribute("data-missing");
  expect(group.querySelector(".directory-reference-card__eyebrow")).toHaveTextContent("Missing folder");
  expect(group.querySelector(".directory-reference-card__warning"))
    .toHaveTextContent("Threads on other machines can still start in it.");
  expect(within(group).queryByRole("button", { name: "Show in Finder" })).toBeNull();
  const move = within(group).getByRole("button", { name: "Move or Relink…" });
  expect(move).toHaveFocus();
  fireEvent.click(move);
  expect(onMoveProject).toHaveBeenCalledWith(missing, pill);
  expect(document.querySelector(".directory-reference-card")).toBeNull();
});

it("closes on Escape and returns focus to the pill that opened it", () => {
  render(<Harness target={{ path: present.path!, label: present.label }} directories={[present]} />);
  const pill = screen.getByRole("button", { name: "Pill" });
  fireEvent.click(pill);
  expect(pill).toHaveAttribute("aria-expanded", "true");
  fireEvent.keyDown(window, { key: "Escape" });
  expect(document.querySelector(".directory-reference-card")).toBeNull();
  expect(pill).toHaveFocus();
  expect(pill).toHaveAttribute("aria-expanded", "false");
});

it("opens on hover after its delay and stays while the pointer crosses into the card", () => {
  vi.useFakeTimers();
  render(<Harness target={{ path: present.path!, label: present.label }} directories={[present]} />);
  const pill = screen.getByRole("button", { name: "Pill" });
  fireEvent.pointerEnter(pill);
  act(() => vi.advanceTimersByTime(299));
  expect(document.querySelector(".directory-reference-card")).toBeNull();
  act(() => vi.advanceTimersByTime(1));
  expect(card()).toBeInTheDocument();
  // Hovered, not pressed: focus stays where it was (the composer's caret).
  expect(within(card()).getByRole("button", { name: "Copy Path" })).not.toHaveFocus();

  fireEvent.pointerLeave(pill);
  fireEvent.pointerEnter(card());
  act(() => vi.advanceTimersByTime(1000));
  expect(card()).toBeInTheDocument();

  fireEvent.pointerLeave(card());
  act(() => vi.advanceTimersByTime(1000));
  expect(document.querySelector(".directory-reference-card")).toBeNull();
});

// The bug: `#thread`, `@file` and `@instance` chips carried `data-tooltip`
// without `tooltip-target`, so `DataTooltipLayer` (which only draws
// `.tooltip-target[data-tooltip]`) never showed them. Every mention chip with
// plain tooltip text must now match the layer's selector, except the folder
// chip, whose tooltip is the enterable folder card instead.
it("gives every plain-tooltip mention chip the data-tooltip layer's selector", async () => {
  const value = "#lab-thread @app.css @dev-box @PwrSuiteLab";
  const at = (needle: string) => value.indexOf(needle);
  const skillTokens: ComposerSkillToken[] = [
    { id: "t", index: at("#lab-thread"), kind: "thread", name: "lab-thread", path: "pwragent:thread/lab-thread" },
    { id: "f", index: at("@app.css"), kind: "file", name: "app.css", path: "/src/app/app.css" },
    { id: "i", index: at("@dev-box"), kind: "instance", name: "dev-box", path: "instance:dev-box" },
    { id: "d", index: at("@PwrSuiteLab"), kind: "directory", name: "PwrSuiteLab", path: present.path! },
  ];
  const onDirectoryChipPointerEnter = vi.fn();
  const onDirectoryChipPointerLeave = vi.fn();
  render(
    <ComposerTiptapInput
      id="reply"
      label="Reply"
      markdownConversion
      onChange={vi.fn()}
      onDirectoryChipPointerEnter={onDirectoryChipPointerEnter}
      onDirectoryChipPointerLeave={onDirectoryChipPointerLeave}
      placeholder="Ask anything"
      skillTokens={skillTokens}
      value={value}
    />,
  );
  const editor = await screen.findByRole("textbox", { name: "Reply" });
  const chip = (kind: string) =>
    editor.querySelector<HTMLElement>(`.composer-tiptap-input__mention[data-mention-kind="${kind}"]`)!;
  for (const kind of ["thread", "file", "instance"]) {
    expect(chip(kind), kind).toHaveAttribute("data-tooltip");
    expect(chip(kind).matches(DATA_TOOLTIP_SELECTOR), kind).toBe(true);
  }
  expect(chip("directory").matches(DATA_TOOLTIP_SELECTOR)).toBe(false);

  fireEvent.pointerOver(chip("directory"));
  expect(onDirectoryChipPointerEnter).toHaveBeenCalledWith(
    { path: present.path, label: "PwrSuiteLab" },
    chip("directory"),
  );
  fireEvent.pointerOut(chip("directory"), { relatedTarget: editor });
  expect(onDirectoryChipPointerLeave).toHaveBeenCalledOnce();
});
