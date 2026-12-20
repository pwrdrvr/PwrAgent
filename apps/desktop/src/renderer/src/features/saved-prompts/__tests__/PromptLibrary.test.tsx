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
  expect(command).toHaveBeenCalledWith(expect.objectContaining({ action: "list", args: { includeShadowed: true } }));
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

it("retains the edited body while adopting the latest version for the next save", async () => {
  const saved: PromptDefinition = { name: "review", scope: "global", version: "original", body: "Saved", source: "personal" };
  let latest = saved;
  const command = vi.fn(async ({ action }: PromptCommand): Promise<PromptCommandResult> => {
    if (action === "list") return { prompts: [latest], unreadable: 0 };
    if (action === "get") return latest;
    if (action === "history") return { history: [] };
    if (action === "upsert" && latest === saved) {
      latest = { ...saved, version: "newer", body: "Remote" };
      throw new Error("Prompt changed.");
    }
    if (action === "upsert") return latest;
    throw new Error("Unexpected command");
  });
  render(<PromptLibrary command={command} listAgents={undefined} onChange={vi.fn()} copy={vi.fn()} />);
  const body = await screen.findByLabelText("Template source");
  fireEvent.change(body, { target: { value: "Local" } });
  const submit = () => {
    fireEvent.change(screen.getByLabelText("Reason for change"), { target: { value: "Retain draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Save global override" }));
  };
  submit();
  fireEvent.click(await screen.findByRole("button", { name: "Keep edits on latest version" }));
  expect(screen.getByLabelText("Template source")).toHaveValue("Local");
  submit();
  await waitFor(() => expect(command).toHaveBeenCalledWith(expect.objectContaining({
    action: "upsert", args: expect.objectContaining({ body: "Local", expectedVersion: "newer" }),
  })));
});

it("keeps one history page and the local draft while moving both ways", async () => {
  const command = vi.fn(async ({ action, args }: PromptCommand): Promise<PromptCommandResult> => {
    if (action === "list") return { prompts: [], unreadable: 0 };
    if (action !== "history") throw new Error("Unexpected command");
    const version = args.before ? "old-version" : "new-version";
    return { history: [{ version, author: "agent", timestamp: 10, reason: "Reviewed" }],
      next: args.before ? undefined : version };
  });
  render(<PromptLibrary command={command} listAgents={undefined} onChange={vi.fn()} copy={vi.fn()} />);
  const body = await screen.findByLabelText("Template source");
  fireEvent.change(body, { target: { value: "Keep this draft" } });
  const older = screen.getByRole("button", { name: "Older changes" });
  older.focus();
  fireEvent.click(older);
  await screen.findByText(/old-version/);
  expect(screen.queryByText(/new-version/)).toBeNull();
  expect(older).toHaveFocus();
  fireEvent.click(screen.getByRole("button", { name: "Newer changes" }));
  await screen.findByText(/new-version/);
  expect(screen.queryByText(/old-version/)).toBeNull();
  expect(body).toHaveValue("Keep this draft");
});
