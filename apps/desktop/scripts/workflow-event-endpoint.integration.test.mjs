// @vitest-environment jsdom
import { createElement } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { WorkflowService } from "../src/main/workflows/workflow-service";
import { WorkflowWebhook } from "../src/renderer/src/features/workflows/WorkflowWebhook";

// Exercise both sides of the existing desktop request contract without
// starting Electron, touching a profile or issuing an external request.
it("pairs and revokes a local event sender with the owner's one-time key", async () => {
  const host = {
    resolveAgentCallerExecutionMode: async () => "full-access",
    getThreadAgentMetadata: async () => ({}),
  };
  const store = { pendingTasks: () => [], recover: () => [] };
  const owner = new WorkflowService(host, async () => ({ state: "satisfied" }), () => false, String, store, {});
  owner.start({ available: () => true, changed: () => {} });
  const actor = { backend: "codex", threadId: "test" };
  const request = action => owner.desktop({ operation: "workflow_event_endpoint", args: { action }, actor });
  const click = async name => act(async () => {
    fireEvent.click(screen.getByRole("button", { name }));
  });
  const key = /^whsec_[a-zA-Z0-9+/]{43}=$/;
  try {
    render(createElement(WorkflowWebhook, { request, agent: "Agent" }));
    await click("Manage signed webhook");
    await click("Turn on webhook");
    expect(await request("read")).toEqual({ enabled: false });
    await click("Create URL and key");
    await screen.findByRole("button", { name: "Reveal key" });
    expect(screen.queryByText(key)).toBeNull();
    await click("Reveal key");
    expect(screen.getByText(key)).toBeTruthy();
    await click("Dismiss key");
    expect(screen.queryByText(key)).toBeNull();
    expect(await request("read")).toEqual({ enabled: true, url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:/) });
    await click("Disable webhook");
    await click("Confirm disable");
    expect(await request("read")).toEqual({ enabled: false });
  } finally {
    cleanup();
    owner.stop();
  }
});
