import { expect, it } from "vitest";
import { extractThreadReplayFromReadResult } from "../codex-app-server/desktop-client";
import { buildLiveToolDetails } from "../../renderer/src/features/thread-detail/live-transcript-activity";

it.each([2, 4, 8])("preserves all %i app invocations on live delivery and reopen", (size) => {
  const items = Array.from({ length: size }, (_, i) => ({
    type: "mcpToolCall", id: String(i), server: "charts", tool: "plot", status: "completed",
    mcpAppUi: { resourceUri: "ui://charts/latest" }, mcpAppResourceUri: "ui://charts/old",
    arguments: { i }, result: { content: [{ type: "text", text: "plotted" }] },
  }));
  const replay = extractThreadReplayFromReadResult({ thread: { id: "thread", turns: [{ id: "turn", items }] } });
  const reopened = replay.entries.flatMap(entry => entry.type === "activity" ? entry.details : []);
  const live = items.flatMap(item => buildLiveToolDetails(item, undefined, "item/completed"));
  for (const details of [live, reopened]) {
    expect(details.map(detail => detail.id)).toEqual(items.map(item => item.id));
    for (const detail of details) expect(detail).toMatchObject({ mcpAppResourceUri: "ui://charts/latest", command: expect.any(Object) });
  }
});

it.each([
  [{ mcpAppResourceUri: "ui://legacy" }, "ui://legacy"],
  [{ appContext: { resourceUri: "ui://connector" } }, "ui://connector"],
  [{ toolDescriptor: { _meta: { ui: { resourceUri: "ui://descriptor" } } } }, "ui://descriptor"],
  [{ toolDescriptor: { _meta: { "ui/resourceUri": "ui://flat" } } }, "ui://flat"],
  [{ mcpAppUi: { resourceUri: "https://external.example/" }, mcpAppResourceUri: "ui://ignored" }, undefined],
  [{ result: { _meta: { ui: { resourceUri: "ui://not-a-descriptor" } } } }, undefined],
] as const)("uses presentation captured on the invocation %#", (fields, expected) => {
  const item = { type: "mcpToolCall", status: "completed", id: "one", tool: "plot", server: "charts",
    arguments: {}, result: { content: [] }, ...fields };
  expect(buildLiveToolDetails(item)[0]?.mcpAppResourceUri).toEqual(expected);
});
