// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { EventEmitter } from "node:events";
import { createElement } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { WebContents } from "electron";
import type { FactoryUiCommand, FactoryUiCommandResult } from "@pwragent/shared/contracts/factory-tools";
import type { FactoryProjectProjection } from "@pwragent/shared/factory-projection";
import type { DesktopApi } from "../../renderer/src/lib/desktop-api";
import { FactoryWindow } from "../../renderer/src/features/factory/FactoryWindow";
import { buildPwrAgentFactoryToolDefinitions } from "../agent-tools/pwragent-factory-agent-tools";
import { createFactoryAgentToolsHandler } from "../factory/factory-agent-tools-service";
import { buildPwrAgentStarMapToolDefinitions } from "../agent-tools/pwragent-star-map-agent-tools";
import { createStarMapAgentToolsHandler } from "../star-map/star-map-agent-tools-service";
import { publishOperatorFocus, readOperatorFocus, recordOperatorWindowFocus, resetOperatorFocusRegistry } from "../shell/native-voice/operator-focus-registry";

afterEach(() => {
  cleanup();
  resetOperatorFocusRegistry();
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

function mountFactoryVoice() {
  const webContents = Object.assign(new EventEmitter(), { id: 17, isDestroyed: () => false }) as unknown as WebContents;
  recordOperatorWindowFocus(webContents, "factory");
  const publish = vi.fn<NonNullable<DesktopApi["publishOperatorFocus"]>>(async (focus) => {
    publishOperatorFocus({ webContents, focus });
  });
  const readTool = buildPwrAgentStarMapToolDefinitions(createStarMapAgentToolsHandler({ readFocus: readOperatorFocus }))
    .find((tool) => tool.name === "read_operator_focus")!;
  const report = vi.fn(async (_result: FactoryUiCommandResult) => {});
  let command: (request: FactoryUiCommand) => void;
  const projects = ["PwrGit", "other"].map((key) => ({ key, label: key, path: `/tmp/${key}`, origin: { owner: "team", repository: key } }));
  const api: DesktopApi = {
    listFactoryProjects: async () => projects,
    openFactoryThread: async () => {},
    readFactoryProject: async ({ projectKey }): Promise<FactoryProjectProjection> => ({
      projectKey, repository: { host: "github.com", owner: "team", name: projectKey, id: projectKey },
      authority: { source: "local_owner_github", observedAt: Date.now() }, inventory: "observed", truncated: false,
      pullRequests: projectKey === "other" ? [] : [{
        number: 112, title: "Factory navigation", url: "https://github.com/team/PwrGit/pull/112",
        lifecycle: "open", draft: false, firstParty: true, revision: { headOid: "a".repeat(40), baseOid: "b".repeat(40) },
        activity: { checks: "failed", updatedAt: Date.now() },
      }],
    }),
    publishOperatorFocus: publish, reportFactoryUiCommandResult: report,
    onFactoryUiCommand: (listener) => { command = listener; return () => {}; },
  };
  vi.stubGlobal("pwragent", api);
  render(createElement(FactoryWindow));
  const send = (args: FactoryUiCommand["args"]) => act(async () => command({ requestId: "nav", kind: "focus_item", args }));
  const unexpected = (): never => { throw new Error("A navigation command called an unrelated owner service"); };
  const focusTool = buildPwrAgentFactoryToolDefinitions(createFactoryAgentToolsHandler({
    readFocus: readOperatorFocus,
    sendUiCommand: async ({ args }) => {
      await send(args);
      return report.mock.lastCall?.[0].response;
    },
    listProjects: unexpected, readProject: unexpected, readPolicy: unexpected, readGuards: unexpected,
    resolveDecisionAuthority: unexpected, invokeFactoryAssessment: unexpected, dispatchFollowUp: unexpected, mergePullRequest: unexpected,
  })).find((tool) => tool.name === "focus_factory_item")!;
  const caller = { backend: "codex", threadId: "voice-manager", transport: "mcp" } as const;
  return {
    publish, report, send,
    focus: (args: FactoryUiCommand["args"]) => focusTool.dispatch(args, caller),
    read: () => readTool.dispatch({}, caller),
  };
}

it.each([
  ["todos", "backlog"],
  ["walkthrough", "queue"],
] as const)("acknowledges %s with the visible Factory tab and drawer", async (mode, tab) => {
  const { publish, report, focus, read } = mountFactoryVoice();
  await screen.findByRole("button", { name: /PwrGit.*#112/ });
  if (mode === "walkthrough") fireEvent.click(screen.getByRole("tab", { name: /^Backlog/ }));
  const args = mode === "walkthrough" ? { mode, prNumber: 112 } : { mode };
  const acknowledged = await focus(args);
  const result = report.mock.lastCall?.[0].response;
  expect(screen.getByRole("tab", { name: new RegExp(`^${tab}`, "i") })).toHaveAttribute("aria-selected", "true");
  expect(result).toMatchObject({ ok: true, data: { focus: { factory: { mode: tab } } } });
  if (!result?.ok) throw new Error("Missing navigation receipt");
  if (tab === "queue") {
    expect(within(screen.getByRole("complementary")).getByText("#112")).toBeVisible();
    expect(result.data.focus.factory?.focusedPr?.number).toBe(112);
  } else {
    expect(result.data.focus.factory?.focusedTodoId).toBeUndefined();
    expect(result.data.focus.factory?.focusedPr).toBeUndefined();
  }
  expect(acknowledged).toMatchObject({ ok: true, data: result.data });
  expect(result.data.actionSummary).toContain(tab);
  expect(publish.mock.lastCall?.[0]).toEqual(result.data.focus);
  await expect(read()).resolves.toMatchObject({ ok: true, data: { selectionStatus: "current", focus: result.data.focus } });
});

it("refuses an unsupported to-do selection before changing the project or drawer", async () => {
  const { publish, report, send, focus, read } = mountFactoryVoice();
  await screen.findByRole("button", { name: /PwrGit.*#112/ });
  await waitFor(() => expect(publish.mock.lastCall?.[0]?.factory?.focusedPr?.number).toBe(112));
  const before = publish.mock.lastCall![0];
  const args = { mode: "todos", todoId: "unselected-card", projectKey: "other" } as const;
  await expect(focus(args)).resolves.toMatchObject({ ok: false, code: "ui_not_available" });
  expect(report).not.toHaveBeenCalled();
  await send(args);
  expect(report.mock.lastCall?.[0].response).toMatchObject({ ok: false, error: { code: "ui_not_available" } });
  expect(screen.getByRole("tab", { name: /^Queue/ })).toHaveAttribute("aria-selected", "true");
  expect(within(screen.getByRole("complementary")).getByText("#112")).toBeVisible();
  expect(publish.mock.lastCall?.[0]).toEqual(before);
  await expect(read()).resolves.toMatchObject({ ok: true, data: { focus: before } });
});

it("refuses a Factory receipt when a main window owns the operator focus", async () => {
  const { focus, read } = mountFactoryVoice();
  await screen.findByRole("button", { name: /PwrGit.*#112/ });
  const main = Object.assign(new EventEmitter(), { id: 23, isDestroyed: () => false }) as unknown as WebContents;
  recordOperatorWindowFocus(main, "main");
  publishOperatorFocus({ webContents: main, focus: { view: "thread", lens: "inbox" } });
  await expect(focus({ mode: "todos" })).resolves.toMatchObject({ ok: false, code: "focus_mismatch" });
  await expect(read()).resolves.toMatchObject({ ok: true, data: { focus: { view: "thread" } } });
});
