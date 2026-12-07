import { expect, it } from "vitest";
import { extractThreadReplayFromReadResult } from "../codex-app-server/desktop-client";
import { projectThreadDisplay } from "../app-server/thread-display";
import { buildLiveToolDetails, mergeActivityDetails } from "../../renderer/src/features/thread-detail/live-transcript-activity";

const pdf = { type: "resource_link", uri: "https://example.org/report.pdf", name: "report.pdf",
  mimeType: "application/pdf", title: "Quarterly report" };
const local = { type: "resource_link", uri: "reports://jobs/42", name: "Job record" };
const image = { type: "resource_link", uri: "pwrsnap://captures/42", mimeType: "image/png", name: "Capture" };
const item = (id: string, environmentId: string, content: unknown[]) => ({
  id, type: "mcpToolCall", status: "completed", server: "reports", environmentId, tool: "generate",
  result: { content },
});
const pdfFile = { kind: "resource", server: "reports", environmentId: "local", uri: pdf.uri, name: pdf.name,
  mimeType: pdf.mimeType, title: pdf.title };
const localFile = { kind: "resource", server: "reports", environmentId: "local", uri: local.uri, name: local.name };

it("reopens same-label calls with exactly the resources from each call and keeps the PwrSnap preview", () => {
  const calls = [
    item("first", "local", [pdf, pdf, { ...local, server: "spoofed", environmentId: "spoofed" }, image,
      { type: "text", text: JSON.stringify({ ...pdf, uri: "reports:embedded" }) },
      { type: "text", text: "x".repeat(2_100) }, { ...local, uri: "relative" },
      { ...local, name: "", uri: "reports:unnamed" }, { ...local, type: "resource", uri: "reports:embedded" }]),
    item("second", "remote", [local]),
    item("awaiting-a-late-result", "local", []),
    item("also-awaiting", "local", []),
  ];
  const replay = extractThreadReplayFromReadResult({ thread: { turns: [{ id: "turn", status: "completed", items: calls }] } });
  const display = projectThreadDisplay({ backend: "codex", threadId: "thread", fetchedAt: 1, replay },
    { threadId: "thread", display: { resource: "transcript", deferActivityDetails: true } });
  expect(display.replay.entries[0]).toHaveProperty("detailsRef");
  const reopened = display.replay.entries.flatMap((entry) => entry.type === "activity" ? entry.details : []);
  const live = calls.flatMap((call) => buildLiveToolDetails(call, undefined, "item/completed"));
  for (const details of [reopened, live]) {
    expect(details.map(({ id, outputFiles }) => [id, outputFiles])).toEqual([
      ["first", [pdfFile, localFile]], ["second", [{ ...localFile, environmentId: "remote" }]],
      ["awaiting-a-late-result", undefined], ["also-awaiting", undefined],
    ]);
    expect(details[0]?.images).toEqual([{ type: "image", url: image.uri, alt: image.name }]);
  }
});

it("retains earlier files on the same live call across late and repeated results", () => {
  let details = buildLiveToolDetails(item("call", "local", [pdf]));
  for (const content of [[local], [pdf], [local, pdf]]) {
    details = mergeActivityDetails(details, buildLiveToolDetails(item("call", "local", content)));
    expect(details).toMatchObject([{ id: "call", outputFiles: [pdfFile, localFile] }]);
  }
});

it("requires a successful native result and its originating server", () => {
  const call = item("call", "local", [pdf]);
  for (const invalid of [
    { ...call, server: "" }, { ...call, status: "inProgress" }, { ...call, status: "failed" },
    { ...call, result: { ...call.result, isError: true } }, { ...call, error: { message: "failed" } },
  ]) {
    expect(buildLiveToolDetails(invalid)[0]?.outputFiles).toBeUndefined();
  }
});
