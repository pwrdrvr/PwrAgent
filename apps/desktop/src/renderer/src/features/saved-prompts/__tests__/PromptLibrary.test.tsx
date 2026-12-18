import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { PromptCommand, PromptCommandResult, PromptDefinition } from "@pwragent/shared/prompt-template";
import { PromptLibrary } from "../PromptLibrary";

afterEach(cleanup);

it("shows the owner winner and digest, keeps a conflicted draft and gates restore and reset by reason and version", async () => {
  const name = "merge-resolve";
  const saved: PromptDefinition = { name, scope: "global", version: "original", body: "Saved", source: "personal" };
  const old = { author: "codex:owner", timestamp: 100, reason: "Prior", version: "old" };
  const command = vi.fn(async ({ action, args }: PromptCommand): Promise<PromptCommandResult> => {
    switch (action) {
      case "list": return { prompts: [saved], unreadable: 0 };
      case "get": return args.version ? { ...old, snapshot: { body: "Historic" } } : saved;
      case "history": return { history: [old] };
      case "preview": return { text: "Owner bytes", errors: [], resolved: [], missing: [],
        receipt: { digest: "computed", selections: [{ key: "merge.*", scope: "agent", version: "abc" }] } };
      case "upsert": throw new Error("Prompt changed.");
      case "restore": return saved;
      case "delete": return { deleted: name };
    }
  });
  const click = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
  const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
  const reason = "Reason for change";
  render(<PromptLibrary command={command} listAgents={undefined} onChange={vi.fn()} copy={vi.fn()} />);
  expect(await screen.findByLabelText("Template source")).toHaveValue("Saved");
  click("Preview effective");
  expect(await screen.findByText("Owner bytes")).toBeVisible();
  expect(screen.getByText("merge.* · agent · abc")).toBeVisible();
  expect(screen.getByText(/SHA-256 computed/)).toBeVisible();
  fill("Template source", "Local");
  expect(screen.queryByText("Owner bytes")).toBeNull();
  click("Preview draft");
  await screen.findByText("Owner bytes");
  expect(command).toHaveBeenCalledWith(expect.objectContaining({ action: "preview",
    args: expect.objectContaining({ draftKey: name, body: "Local", scope: "global" }) }));
  click("Save global override");
  expect(screen.getByLabelText(reason)).toHaveFocus();
  fill(reason, "Update");
  click("Save global override");
  expect(await screen.findByRole("alert")).toHaveTextContent("Prompt changed.");
  expect(screen.getByLabelText("Template source")).toHaveValue("Local");
  click("Discard");
  click("Inspect");
  expect(await screen.findByText("Historic")).toBeVisible();
  click(/Restore revision/);
  fill(reason, "Return");
  click(/Confirm restore/);
  await waitFor(() => expect(command).toHaveBeenCalledWith(expect.objectContaining({
    action: "restore", args: { name, scope: "global", version: "old", expectedVersion: "original", reason: "Return" },
  })));
  await waitFor(() => expect(screen.getByRole("button", { name: /Reset override/ })).toBeEnabled());
  click(/Reset override/);
  fill(reason, "Reset");
  click("Confirm reset");
  await waitFor(() => expect(command).toHaveBeenCalledWith(expect.objectContaining({
    action: "delete", args: { name, scope: "global", expectedVersion: "original", reason: "Reset" },
  })));
});
