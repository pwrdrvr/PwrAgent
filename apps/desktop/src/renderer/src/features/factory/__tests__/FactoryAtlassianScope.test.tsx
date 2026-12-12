import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createEmptyDeliveryLoopAttempts,
  defaultFactoryDeliveryLoopConfig,
  type FactoryAtlassianScopeOptions,
  type FactoryDeliveryLoopIssueInput,
  type FactoryDeliveryLoopSnapshot,
} from "@pwragent/shared/factory-delivery-loop";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import {
  FactoryAtlassianScopeFields,
  useAtlassianScopeOptions,
  type AtlassianScopeSelection,
} from "../FactoryAtlassianScope";
import { FactoryBacklogView } from "../FactoryBacklogView";

afterEach(cleanup);

const NOW = 1_790_000_000_000;
const PROJECT: FactoryProjectOption = {
  key: "directory:/work/acme-app",
  label: "acme-app",
  path: "/work/acme-app",
  origin: { owner: "acme", repository: "acme-app" },
  tracked: true,
};

function jiraIssue(index: number): FactoryDeliveryLoopIssueInput {
  return {
    id: `atlassian:acme.atlassian.net:${10_000 + index}`,
    key: `ACME-${index}`,
    title: `Jira work item ${index}`,
    source: "atlassian",
    state: "todo",
    labels: [],
    updatedAt: NOW - index * 1_000,
    blockedBy: [],
    preflightStatus: "posted",
    attempts: createEmptyDeliveryLoopAttempts(),
  };
}

function snapshot(input: {
  atlassian: boolean;
  readFailed?: boolean;
  issues?: FactoryDeliveryLoopIssueInput[];
}): FactoryDeliveryLoopSnapshot {
  const config = {
    ...defaultFactoryDeliveryLoopConfig(PROJECT.key, { now: NOW }),
    enrolled: true,
    ...(input.atlassian ? { atlassianSite: "acme.atlassian.net", atlassianProjectKey: "ACME" } : {}),
  };
  return {
    projectKey: PROJECT.key,
    linearConnected: false,
    githubConnected: true,
    availableTrackers: { local: true, github: true, linear: false, atlassian: input.atlassian },
    liveExecutionAvailable: true,
    config,
    issues: input.issues ?? [],
    ...(input.atlassian
      ? {
        atlassianConnected: true,
        atlassianIssueCounts: {
          todo: 0,
          otherStatuses: [{ name: "Backlog", count: 4 }, { name: "In Progress", count: 2 }],
          truncated: false,
        },
        atlassianPrdScope: { confluenceSpace: "PRD", prdPages: ["333", "444"] },
        ...(input.readFailed ? { atlassianReadFailed: true } : {}),
      }
      : {}),
  };
}

/** Text a machine without the connection must never show. */
const ATLASSIAN_TEXT = /jira|atlassian|confluence/i;

function expectNoAtlassianChrome(container: HTMLElement) {
  expect(container.textContent ?? "").not.toMatch(ATLASSIAN_TEXT);
  expect(container.textContent ?? "").not.toMatch(/unavailable/i);
  for (const element of container.querySelectorAll("[aria-label], [title], [placeholder]")) {
    for (const attribute of ["aria-label", "title", "placeholder"]) {
      expect(element.getAttribute(attribute) ?? "").not.toMatch(ATLASSIAN_TEXT);
    }
  }
}

describe("Jira intake on a machine without Atlassian Rovo MCP", () => {
  it("renders no Jira tab, chip, field, or error in the Backlog", () => {
    // A repository can declare Jira scope in FACTORY.md and still be opened on
    // a machine without the connection; that scope must stay invisible here.
    // Rows persisted while the connection existed stay hidden too.
    const unconfigured = snapshot({ atlassian: false, readFailed: true, issues: [jiraIssue(1), jiraIssue(2)] });
    unconfigured.config = { ...unconfigured.config, atlassianSite: "acme.atlassian.net", atlassianProjectKey: "ACME" };
    const { container } = render(
      <FactoryBacklogView
        scope={PROJECT.key}
        projects={[PROJECT]}
        todos={[]}
        startHostOptions={[]}
        deliveryLoopProject={PROJECT}
        deliveryLoopSnapshot={unconfigured}
        onDeliveryLoopCommand={vi.fn()}
        onOpenThread={() => undefined}
      />,
    );
    expect(screen.queryByRole("tab", { name: "Jira" })).toBeNull();
    expect(screen.queryByText("Jira work item 1")).toBeNull();
    expectNoAtlassianChrome(container);
    expect(screen.getByRole("row", { name: /Open a pull request/ }).textContent).toContain("Asks you first");
  });
});

describe("Jira intake on a configured machine", () => {
  it("shows the Jira scope and a Confluence PRD source row in the Trackers card", () => {
    render(
      <FactoryBacklogView
        scope={PROJECT.key}
        projects={[PROJECT]}
        todos={[]}
        startHostOptions={[]}
        deliveryLoopProject={PROJECT}
        deliveryLoopSnapshot={snapshot({ atlassian: true })}
        onDeliveryLoopCommand={vi.fn()}
        onOpenThread={() => undefined}
      />,
    );
    const scope = screen.getByRole("group", { name: "Jira intake scope" });
    expect(within(scope).getByRole("textbox", { name: "Atlassian site" })).toHaveValue("acme.atlassian.net");
    expect(within(scope).getByRole("textbox", { name: "Jira project" })).toHaveValue("ACME");
    const trackers = screen.getByTestId("factory-trackers");
    const prd = trackers.querySelector<HTMLElement>('[data-tracker-source="confluence"]');
    expect(prd).not.toBeNull();
    expect(within(prd!).getByText("Confluence PRD")).toBeVisible();
    expect(within(prd!).getByText(/^2 pages in space PRD/)).toBeVisible();
  });

  it("reaches the PRD popover and each page's Open action from the keyboard, and returns focus on Escape", async () => {
    const user = userEvent.setup();
    render(
      <FactoryBacklogView
        scope={PROJECT.key}
        projects={[PROJECT]}
        todos={[]}
        startHostOptions={[]}
        deliveryLoopProject={PROJECT}
        deliveryLoopSnapshot={snapshot({ atlassian: true })}
        onDeliveryLoopCommand={vi.fn()}
        onOpenThread={() => undefined}
      />,
    );
    const trackers = screen.getByTestId("factory-trackers");
    const details = within(trackers).getByRole("button", { name: "Confluence PRD details" });
    expect(details).toHaveAttribute("aria-expanded", "false");
    details.focus();
    await user.keyboard("{Enter}");
    const popover = screen.getByRole("dialog", { name: "Confluence PRD" });
    expect(details).toHaveAttribute("aria-expanded", "true");
    expect(within(popover).getAllByText("Space PRD")).toHaveLength(2);
    await user.tab();
    expect(within(popover).getByRole("button", { name: "Open Page 333" })).toHaveFocus();
    await user.tab();
    expect(within(popover).getByRole("button", { name: "Open Page 444" })).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "Confluence PRD" })).toBeNull();
    expect(details).toHaveFocus();
  });

  it("lists Jira rows under a Jira tab in the Backlog", async () => {
    const onCommand = vi.fn(async () => ({ ok: true }) as never);
    render(
      <FactoryBacklogView
        scope={PROJECT.key}
        projects={[PROJECT]}
        todos={[]}
        startHostOptions={[]}
        deliveryLoopProject={PROJECT}
        deliveryLoopSnapshot={snapshot({ atlassian: true, issues: [jiraIssue(1)] })}
        onDeliveryLoopCommand={onCommand}
        onOpenThread={() => undefined}
      />,
    );
    const row = screen.getByText("Jira work item 1").closest("[role='listitem']") as HTMLElement;
    expect(within(row).getByText("Jira ACME-1")).toBeVisible();
    expect(within(row).queryByText(/Linear/)).toBeNull();

    await act(async () => { fireEvent.click(screen.getByRole("tab", { name: "Jira" })); });
    expect(screen.getByText("Jira work item 1")).toBeVisible();
  });

  it("shows the connected project and its counts when no Jira issue is ready", async () => {
    render(
      <FactoryBacklogView
        scope={PROJECT.key}
        projects={[PROJECT]}
        todos={[]}
        startHostOptions={[]}
        deliveryLoopProject={PROJECT}
        deliveryLoopSnapshot={snapshot({ atlassian: true })}
        onDeliveryLoopCommand={vi.fn()}
        onOpenThread={() => undefined}
      />,
    );
    await act(async () => { fireEvent.click(screen.getByRole("tab", { name: "Jira" })); });
    expect(screen.getByRole("heading", { name: "Connected to Jira ACME" })).toBeVisible();
    expect(screen.getByLabelText("Jira issue counts")).toHaveTextContent("0 issues in To Do (4 in Backlog, 2 In Progress)");
    expect(screen.getByText("2 pages in space PRD", { selector: ".factory-backlog__empty *" })).toBeVisible();
  });

  it("reports a failed Jira read only on a configured machine", async () => {
    render(
      <FactoryBacklogView
        scope={PROJECT.key}
        projects={[PROJECT]}
        todos={[]}
        startHostOptions={[]}
        deliveryLoopProject={PROJECT}
        deliveryLoopSnapshot={snapshot({ atlassian: true, readFailed: true })}
        onDeliveryLoopCommand={vi.fn()}
        onOpenThread={() => undefined}
      />,
    );
    await act(async () => { fireEvent.click(screen.getByRole("tab", { name: "Jira" })); });
    expect(screen.getByRole("heading", { name: "Couldn’t read Jira ACME" })).toBeVisible();
  });
});

function PickerHarness(props: {
  read: (site?: string) => Promise<FactoryAtlassianScopeOptions>;
  onChange: (scope: AtlassianScopeSelection) => void;
}) {
  const [selection, setSelection] = useState<AtlassianScopeSelection>({ atlassianSite: null, atlassianProjectKey: null });
  const options = useAtlassianScopeOptions(true, selection.atlassianSite, props.read);
  return (
    <FactoryAtlassianScopeFields selection={selection} options={options}
      onChange={(next) => { props.onChange(next); setSelection(next); }} />
  );
}

describe("Jira scope pickers", () => {
  it("offers sites, then that site's projects, and clears the project on a site change", async () => {
    const read = vi.fn(async (site?: string): Promise<FactoryAtlassianScopeOptions> => (
      site
        ? { projects: [{ key: site.startsWith("acme") ? "ACME" : "OPS", name: "Work" }] }
        : { sites: [
          { id: "c1", site: "acme.atlassian.net", name: "Acme" },
          { id: "c2", site: "ops.atlassian.net", name: "Ops" },
        ] }
    ));
    const onChange = vi.fn();
    render(<PickerHarness read={read} onChange={onChange} />);

    expect(screen.queryByRole("combobox", { name: "Jira project" })).toBeNull();
    const site = await screen.findByRole("combobox", { name: "Atlassian site" });
    await act(async () => { fireEvent.click(site); });
    await act(async () => { fireEvent.click(screen.getByRole("option", { name: /acme\.atlassian\.net/ })); });
    expect(onChange).toHaveBeenLastCalledWith({ atlassianSite: "acme.atlassian.net", atlassianProjectKey: null });

    const project = await screen.findByRole("combobox", { name: "Jira project" });
    await act(async () => { fireEvent.click(project); });
    await act(async () => { fireEvent.click(screen.getByRole("option", { name: /ACME/ })); });
    expect(onChange).toHaveBeenLastCalledWith({ atlassianSite: "acme.atlassian.net", atlassianProjectKey: "ACME" });

    await act(async () => { fireEvent.click(screen.getByRole("combobox", { name: "Atlassian site" })); });
    await act(async () => { fireEvent.click(screen.getByRole("option", { name: /ops\.atlassian\.net/ })); });
    expect(onChange).toHaveBeenLastCalledWith({ atlassianSite: "ops.atlassian.net", atlassianProjectKey: null });
    await waitFor(() => expect(read).toHaveBeenCalledWith("ops.atlassian.net"));
  });

  it("falls back to text fields, without an error, when the lists cannot be read", async () => {
    const read = vi.fn(async () => { throw new Error("MCP read failed"); });
    const { container } = render(<PickerHarness read={read} onChange={vi.fn()} />);
    await waitFor(() => expect(read).toHaveBeenCalled());
    expect(screen.getByRole("textbox", { name: "Atlassian site" })).toBeVisible();
    expect(container.textContent ?? "").not.toMatch(/unavailable|failed|retry/i);
  });

  it("falls back to text fields when a list comes back empty", async () => {
    // Regression: an empty site or project list rendered a Select whose only
    // option was the placeholder, so the operator could not enter a value.
    for (const emptyList of ["sites", "projects"] as const) {
      const read = vi.fn(async (site?: string): Promise<FactoryAtlassianScopeOptions> => (
        site
          ? { projects: [] }
          : { sites: emptyList === "sites" ? [] : [{ id: "c1", site: "acme.atlassian.net", name: "Acme" }] }
      ));
      const onChange = vi.fn();
      render(<PickerHarness read={read} onChange={onChange} />);
      await waitFor(() => expect(read).toHaveBeenCalled());
      if (emptyList === "sites") {
        const site = await screen.findByRole("textbox", { name: "Atlassian site" });
        fireEvent.change(site, { target: { value: "acme.atlassian.net" } });
        fireEvent.keyDown(site, { key: "Enter" });
        expect(onChange).toHaveBeenLastCalledWith({ atlassianSite: "acme.atlassian.net", atlassianProjectKey: null });
      } else {
        const site = await screen.findByRole("combobox", { name: "Atlassian site" });
        await act(async () => { fireEvent.click(site); });
        await act(async () => { fireEvent.click(screen.getByRole("option", { name: /acme\.atlassian\.net/ })); });
      }
      await waitFor(() => expect(read).toHaveBeenCalledWith("acme.atlassian.net"));
      const project = await screen.findByRole("textbox", { name: "Jira project" });
      fireEvent.change(project, { target: { value: "acme" } });
      fireEvent.keyDown(project, { key: "Enter" });
      expect(onChange).toHaveBeenLastCalledWith({ atlassianSite: "acme.atlassian.net", atlassianProjectKey: "ACME" });
      expect(screen.queryByRole("combobox", { name: "Jira project" })).toBeNull();
      cleanup();
    }
  });
});
