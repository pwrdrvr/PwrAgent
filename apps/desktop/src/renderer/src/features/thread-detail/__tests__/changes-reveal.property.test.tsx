import "@testing-library/jest-dom/vitest";
import { useCallback, useState } from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AppServerThreadOutputFile } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadArtifactRecord, TurnArtifactItem } from "@pwragent/shared/thread-artifacts";
import { EditsPanel } from "../context-panels/EditsPanel";
import type { ChangesReveal, ChangesRevealSection } from "../context-panels/context-tab";
import { TranscriptTurnOutputFiles } from "../ThreadOutputFiles";
import { TranscriptTurnArtifacts } from "../TranscriptTurnArtifacts";

const scrolled: string[] = [];

beforeEach(() => {
  // jsdom has no scrollIntoView; record which Changes section was asked for.
  Element.prototype.scrollIntoView = function scrollIntoView(this: Element) {
    scrolled.push(this.getAttribute("data-details-section") ?? this.tagName);
  };
});

afterEach(() => {
  cleanup();
  delete (Element.prototype as Partial<Element>).scrollIntoView;
  vi.restoreAllMocks();
});

function turnArtifacts(count: number): TurnArtifactItem[] {
  return Array.from({ length: count }, (_, index) => ({
    key: `artifact-${index}`,
    url: `https://claude.ai/artifact/page${index}`,
    title: `Page ${index}`,
  }));
}

function artifactRecords(items: readonly TurnArtifactItem[]): ThreadArtifactRecord[] {
  return items.map((item) => ({ key: item.key, url: item.url, title: item.title, state: "published" }));
}

function outputFiles(count: number): AppServerThreadOutputFile[] {
  return Array.from({ length: count }, (_, index) => ({
    kind: "resource",
    server: "alpha",
    uri: `file:///reports/${index}.csv`,
    name: `${index}.csv`,
  }));
}

// The turn's two cards and the Changes panel, joined the way ThreadView and
// the Star Map chat card join them: a click raises a reveal for the panel.
function TurnAndChanges({ pages, files }: { pages: number; files: number }) {
  const [reveal, setReveal] = useState<ChangesReveal>();
  const open = useCallback((section: ChangesRevealSection) => {
    setReveal((current) => ({ key: (current?.key ?? 0) + 1, section }));
  }, []);
  const artifacts = turnArtifacts(pages);
  const fileItems = outputFiles(files);
  return (
    <>
      <TranscriptTurnArtifacts artifacts={artifacts} onOpenInDetails={open} />
      <TranscriptTurnOutputFiles files={fileItems} onOpenInDetails={open} />
      <EditsPanel
        artifacts={artifactRecords(artifacts)}
        outputFiles={fileItems}
        changesReveal={reveal}
        groups={[]}
        dock="sidebar"
        onDockChange={() => undefined}
      />
    </>
  );
}

const CARD_NAME: Record<ChangesRevealSection, string> = {
  artifacts: "Published artifacts",
  "output-files": "Output files",
};

function clickMore(section: ChangesRevealSection) {
  const card = screen.getByRole("complementary", { name: CARD_NAME[section] });
  fireEvent.click(within(card).getByRole("button", { name: /more in Details$/ }));
}

type Scenario = { pages: number; files: number; clicks: ChangesRevealSection[] };

function replay({ pages, files, clicks }: Scenario) {
  scrolled.length = 0;
  try {
    render(<TurnAndChanges pages={pages} files={files} />);
    for (const [step, section] of clicks.entries()) {
      clickMore(section);
      // Each click scrolls once, to the section of the card that was clicked,
      // whichever card was clicked before it.
      expect({ step, scrolled: scrolled.slice(step) }).toEqual({ step, scrolled: [section] });
    }
  } finally {
    cleanup();
  }
}

// A turn returned more pages and more files than its cards show. The files
// card's link scrolled to Artifacts, above the files it promised.
it("opens Output files from the files card's link when the turn also has pages", () => {
  replay({ pages: 4, files: 4, clicks: ["output-files"] });
});

// Clicking the same link twice must scroll twice, and switching back must
// reach the other section.
it("scrolls again on a repeat click and follows a switch between cards", () => {
  replay({ pages: 5, files: 6, clicks: ["artifacts", "output-files", "output-files", "artifacts"] });
});

it("reveals the section of whichever card's link was clicked", () => {
  fc.assert(
    fc.property(
      fc.record({
        pages: fc.integer({ min: 4, max: 6 }),
        files: fc.integer({ min: 4, max: 6 }),
        clicks: fc.array(fc.constantFrom<ChangesRevealSection>("artifacts", "output-files"), {
          minLength: 1,
          maxLength: 4,
        }),
      }),
      replay,
    ),
    { numRuns: 5 },
  );
});
