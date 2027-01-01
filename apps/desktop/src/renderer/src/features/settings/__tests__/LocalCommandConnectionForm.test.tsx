import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  LocalCommandFields, LocalCommandTestResult, localCommandDraftFromLaunch, localCommandLaunchInput, type LocalCommandDraft,
} from "../LocalCommandConnectionForm";

afterEach(cleanup);

it.each([
  ["legacy", "MCP Events was not found. The server connected with an earlier MCP version. If it was still installing or starting, test again."],
  ["available", "MCP Events is available. The count includes pwragent_events_list and pwragent_events_poll"],
  ["unavailable", "The server does not offer MCP Events. Its own tools still work."],
] as const)("explains the %s discovery outcome", (eventDiscovery, message) => {
  render(<LocalCommandTestResult result={{ ok: true, command: "/server", elapsedMs: 40, toolCount: 2, eventDiscovery }} />);
  expect(screen.getByRole("status")).toHaveTextContent(message);
});

it.each([
  ["late", "The server offered MCP Events too late for this session. Test again."],
  ["timed_out", "The MCP Events check timed out."],
] as const)("distinguishes %s from an explicit earlier version", (eventDiscoveryDelay, message) => {
  render(<LocalCommandTestResult result={{
    ok: true, command: "/server", elapsedMs: 3_000, toolCount: 1, eventDiscovery: "legacy", eventDiscoveryDelay,
  }} />);
  expect(screen.getByRole("status")).toHaveTextContent(message);
});

it("keeps MCP Events off by default and round-trips the switch without changing the command", () => {
  const saved = { command: "/server", args: ["--stdio"], env: [] };
  const change = vi.fn<(draft: LocalCommandDraft) => void>();
  const fields = (enabled: boolean, disabled = false) => (
    <LocalCommandFields
      draft={localCommandDraftFromLaunch({ ...saved, mcpEvents: enabled })}
      disabled={disabled}
      onChange={change}
    />
  );
  const view = render(fields(false));
  const control = screen.getByRole("switch", { name: "MCP Events" });
  expect(control).not.toBeChecked();
  expect(control).toHaveAccessibleDescription(/No background polling/);
  fireEvent.click(control);
  expect(localCommandLaunchInput(change.mock.calls[0]![0])).toEqual({ ...saved, mcpEvents: true });
  view.rerender(fields(true));
  expect(control).toBeChecked();
  fireEvent.click(control);
  expect(localCommandLaunchInput(change.mock.calls[1]![0])).toEqual(saved);
  view.rerender(fields(true, true));
  expect(control).toBeDisabled();
});
