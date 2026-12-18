import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { AppServerThreadEntry, AppServerThreadOutputFile } from "@pwragent/shared/contracts/normalized-app-server";
import { recordTranscriptPrefix } from "../../../lib/transcript-append";
import { ThreadOutputFiles, TranscriptTurnOutputFiles } from "../ThreadOutputFiles";
import { createThreadOutputFilesCollector } from "../thread-artifacts-collector";
import { buildLiveToolDetails } from "../live-transcript-activity";
import { buildTranscriptRenderItems } from "../transcript-render-items";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("keeps equal server-owned URIs distinct, deduplicates replay and opens only web files", () => {
  const files: AppServerThreadOutputFile[] = [
    { kind: "resource", server: "alpha", connectionId: "unverified-owner", uri: "file:///reports/report.csv", name: "Report A" },
    { kind: "resource", server: "beta", uri: "file:///reports/report.csv", name: "Report B" },
    { kind: "resource", server: "alpha", uri: "reports://documents/1", name: "Invoice" },
    { kind: "resource", server: "alpha", uri: "https://user:secret@example.org/a", name: "Private" },
    { kind: "resource", server: "alpha", uri: "https://example.org/result.csv", name: "Web report" },
  ];
  const details = buildLiveToolDetails({
    type: "dynamicToolCall", id: "call", toolName: "alpha/report", status: "completed", outputFiles: files,
  }, undefined, "item/completed");
  const entry: AppServerThreadEntry = {
    type: "activity", id: "activity", summary: "Reports", details, turn: { id: "turn", status: "completed" },
  };
  const entries = [entry, entry];
  expect(buildTranscriptRenderItems({ entries, activeTurnId: "turn" }).some((row) => row.type === "turnArtifacts")).toBe(false);
  const card = buildTranscriptRenderItems({ entries }).at(-1);
  expect(card).toMatchObject({ type: "turnArtifacts", turnId: "turn", artifacts: [], outputFiles: files });
  const inDetails = createThreadOutputFilesCollector().collect({ entries });
  expect(inDetails).toEqual(files);
  const open = vi.spyOn(window, "open").mockImplementation(() => null);
  render(<ThreadOutputFiles files={inDetails} />);
  expect(screen.queryByText("unverified-owner")).toBeNull();
  expect(screen.getAllByRole("listitem")).toHaveLength(files.length);
  expect(screen.getAllByRole("button", { name: /^Open / })).toHaveLength(1);
  expect(screen.getAllByRole("button", { name: /^Copy URI/ })).toHaveLength(files.length);
  fireEvent.click(screen.getByRole("button", { name: "Open Web report" }));
  expect(open).toHaveBeenCalledWith("https://example.org/result.csv", "_blank", "noopener,noreferrer");
});

it("picks up a late file on an earlier call between unchanged history rows", () => {
  const entries: AppServerThreadEntry[] = Array.from({ length: 120 }, (_, id) => ({
    type: "activity", id: String(id), summary: "Call", details: [], turn: { id: "turn" },
  }));
  const collector = createThreadOutputFilesCollector();
  expect(collector.collect({ entries })).toEqual([]);
  const file = { kind: "resource" as const, server: "alpha", uri: "reports:1", name: "Forecast" };
  const replaced = entries.slice();
  replaced[1] = { type: "activity", id: "1", summary: "Call", turn: { id: "turn" },
    details: [{ id: "1", kind: "command", label: "Call", status: "completed", outputFiles: [file] }],
  };
  expect(collector.collect({ entries: replaced })).toEqual([file]);
  const removed = recordTranscriptPrefix(entries, entries.slice(), entries.length);
  recordTranscriptPrefix(entries, replaced, 1);
  expect(collector.collect({ entries: removed })).toEqual([]);
  expect(collector.collect({ entries: replaced })).toEqual([file]);
});

it("opens a native Codex PDF and copies a server-owned URI from turn end and Details", async () => {
  const pdf = { type: "resource_link", uri: "https://example.org/report.pdf", name: "report.pdf", mimeType: "application/pdf" };
  const job = { type: "resource_link", uri: "reports://jobs/42", name: "Job record" };
  const entries: AppServerThreadEntry[] = ["dev", "dev", "prod"].map((environmentId, i) => ({
    type: "activity", id: `activity-${i}`, summary: "Generate", turn: { id: "turn", status: "completed" },
    details: buildLiveToolDetails({ type: "mcpToolCall", server: "reports", environmentId,
      id: `call-${environmentId}`, tool: "generate", status: "completed",
      result: { content: environmentId === "dev" ? [pdf, job, job] : [job] } }),
  }));
  const card = buildTranscriptRenderItems({ entries, backend: "codex" }).at(-1);
  expect(card?.type).toBe("turnArtifacts");
  if (card?.type !== "turnArtifacts") throw new Error("Missing turn-end files");
  const detailFiles = createThreadOutputFilesCollector().collect({ entries });
  expect(card.outputFiles).toEqual(detailFiles);
  expect(detailFiles).toHaveLength(3);
  const open = vi.spyOn(window, "open").mockImplementation(() => null);
  const writeText = vi.fn(async () => undefined);
  vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText } }));
  try {
    render(<><TranscriptTurnOutputFiles files={card.outputFiles ?? []} /><ThreadOutputFiles files={detailFiles} /></>);
    for (const section of screen.getAllByLabelText("Output files")) {
      const rows = within(section);
      expect(rows.getByText(/reports · prod/)).toBeTruthy();
      expect(rows.queryByRole("button", { name: "Open Job record" })).toBeNull();
      fireEvent.click(rows.getByRole("button", { name: "Open report.pdf" }));
      fireEvent.click(rows.getAllByRole("button", { name: "Copy URI for Job record" })[0]!);
      await waitFor(() => expect(rows.getByRole("button", { name: /Copied/ })).toBeTruthy());
    }
    expect(open.mock.calls).toEqual(Array(2).fill([pdf.uri, "_blank", "noopener,noreferrer"]));
    expect(writeText.mock.calls).toEqual([[job.uri], [job.uri]]);
  } finally {
    vi.unstubAllGlobals();
  }
});
