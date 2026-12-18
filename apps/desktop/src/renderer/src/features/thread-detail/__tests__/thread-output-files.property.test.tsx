import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import type { AppServerThreadOutputFile } from "@pwragent/shared/contracts/normalized-app-server";
import { formatOutputFileLocation, ThreadOutputFiles, TranscriptTurnOutputFiles } from "../ThreadOutputFiles";
import { MAX_TURN_ARTIFACT_ROWS } from "../TranscriptTurnArtifacts";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const segment = fc.constantFrom("report", "summary", "q3", "data");
const resourceFile = fc.record({
  server: fc.constantFrom("alpha", "beta"),
  uri: fc.oneof(
    fc.tuple(segment, segment).map(([dir, name]) => `file:///${dir}/${name}.csv`),
    segment.map((name) => `https://example.org/${name}.csv`),
    segment.map((name) => `reports://documents/${name}`),
  ),
  // Few names, so most runs return two files under one name.
  name: fc.constantFrom("report.csv", "Summary"),
}).map((file): AppServerThreadOutputFile => ({ kind: "resource", ...file }));
const distinctFiles = fc.uniqueArray(resourceFile, {
  minLength: 2,
  maxLength: 6,
  selector: (file) => file.kind === "resource" ? `${file.server} ${file.uri}` : file.documentId,
});

function rowTexts(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll(".details-artifacts__text, .transcript-artifact-card__text"))
    .map((row) => row.textContent ?? "");
}

// Two servers, or two folders, can each return a "report.csv". The operator
// picks one by what the row says, so rows for different files must read
// differently wherever they are listed.
it("gives every returned file a row that reads differently from the others", () => {
  fc.assert(
    fc.property(distinctFiles, (files) => {
      try {
        const details = render(<ThreadOutputFiles files={files} />);
        const detailTexts = rowTexts(details.container);
        expect(detailTexts).toHaveLength(files.length);
        expect(new Set(detailTexts).size).toBe(files.length);
        cleanup();
        const card = render(<TranscriptTurnOutputFiles files={files} onOpenInDetails={() => undefined} />);
        const cardTexts = rowTexts(card.container);
        expect(cardTexts).toHaveLength(Math.min(files.length, MAX_TURN_ARTIFACT_ROWS));
        expect(new Set(cardTexts).size).toBe(cardTexts.length);
      } finally {
        cleanup();
      }
    }),
    { numRuns: 5 },
  );
});

it("examples: same name from two servers, and from two folders on one server", () => {
  const files: AppServerThreadOutputFile[] = [
    { kind: "resource", server: "alpha", uri: "file:///reports/report.csv", name: "report.csv" },
    { kind: "resource", server: "beta", uri: "file:///reports/report.csv", name: "report.csv" },
    { kind: "resource", server: "alpha", uri: "file:///archive/report.csv", name: "report.csv" },
  ];
  const { container } = render(<ThreadOutputFiles files={files} />);
  expect(rowTexts(container)).toEqual([
    "report.csvalpha · /archive/report.csv",
    "report.csvbeta · /reports/report.csv",
    "report.csvalpha · /reports/report.csv",
  ]);
});

it("shows a turn's first files with their actions in view and sends the rest to Details", async () => {
  const files: AppServerThreadOutputFile[] = Array.from({ length: 5 }, (_, index) => ({
    kind: "resource", server: "alpha", uri: `https://example.org/${index}.csv`, name: `File ${index}`,
  }));
  const open = vi.spyOn(window, "open").mockImplementation(() => null);
  const onOpenInDetails = vi.fn();
  const desktopApi = { copyText: vi.fn(async () => undefined) };
  render(<TranscriptTurnOutputFiles files={files} desktopApi={desktopApi} onOpenInDetails={onOpenInDetails} />);
  const card = screen.getByRole("complementary", { name: "Output files" });
  expect(within(card).getAllByRole("button", { name: /^Open File/ })).toHaveLength(MAX_TURN_ARTIFACT_ROWS);
  expect(within(card).getAllByRole("button", { name: /^Copy URI/ })).toHaveLength(MAX_TURN_ARTIFACT_ROWS);
  expect(within(card).queryByText("File 3")).toBeNull();
  fireEvent.click(within(card).getByRole("button", { name: "Open File 0" }));
  expect(open).toHaveBeenCalledWith("https://example.org/0.csv", "_blank", "noopener,noreferrer");
  fireEvent.click(within(card).getByRole("button", { name: "Copy URI for File 1" }));
  expect(desktopApi.copyText).toHaveBeenCalledWith("https://example.org/1.csv");
  await waitFor(() => expect(within(card).getByRole("button", { name: "Copied URI for File 1" })).toBeVisible());
  fireEvent.click(within(card).getByRole("button", { name: "2 more in Details" }));
  expect(onOpenInDetails).toHaveBeenCalledTimes(1);
  expect(onOpenInDetails).toHaveBeenCalledWith("output-files");
});

it("formats a location without credentials", () => {
  expect(formatOutputFileLocation("file:///reports/Q3%20plan.csv")).toBe("/reports/Q3 plan.csv");
  expect(formatOutputFileLocation("file://alpha/reports/q3.csv")).toBe("//alpha/reports/q3.csv");
  expect(formatOutputFileLocation("file://localhost/reports/q3.csv")).toBe("/reports/q3.csv");
  expect(formatOutputFileLocation("https://user:secret@example.org/a?b=1")).toBe("example.org/a?b=1");
  expect(formatOutputFileLocation("reports://documents/1")).toBe("reports://documents/1");
  expect(formatOutputFileLocation("not a uri")).toBe("not a uri");
});
