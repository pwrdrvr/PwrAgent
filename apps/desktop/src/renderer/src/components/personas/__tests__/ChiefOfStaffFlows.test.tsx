import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { PersonaDirectory } from "@pwragent/shared/persona-directory";
import { AgentsPanel } from "../PersonaPanels";
import { eligibleRolesForThread, ThreadDelegations, ThreadDelegateSection } from "../ThreadDelegations";

const PROJECT_A = "directory:/work/alpha";
const PROJECT_B = "directory:/work/beta";

const availableTools: NonNullable<PersonaDirectory["availableTools"]> = [
  {
    name: "assigned_agent_dispatch",
    label: "Delegate to role",
    description: "Send a task to another role.",
    category: "delegation",
  },
  {
    name: "search_threads",
    label: "Search threads",
    description: "Find existing threads.",
    category: "threads",
  },
  {
    name: "agent_memory",
    label: "Durable Agent memory",
    description: "Read and update durable Agent memory notes.",
    category: "memory",
  },
];

const chiefRole = {
  id: "role-chief",
  updatedAt: 100,
  createdAt: 10,
  name: "Chief of Staff",
  slug: "chief-of-staff",
  description: "Triage and delegate",
  mode: "singleton",
  scope: "project",
  projectKey: PROJECT_A,
  defaultBackend: "codex",
  defaultModel: "gpt-5",
  defaultReasoningEffort: "medium",
  instructionsTemplateId: "chief-instructions",
  toolAllowlist: ["search_threads"],
} as const;

const betaRole = {
  id: "role-beta",
  updatedAt: 100,
  createdAt: 10,
  name: "Beta Lead",
  slug: "beta-lead",
  description: "Beta only",
  mode: "singleton",
  scope: "project",
  projectKey: PROJECT_B,
  defaultBackend: "codex",
  defaultModel: "gpt-5",
  defaultReasoningEffort: "medium",
  toolAllowlist: [],
} as const;

const profileRole = {
  id: "role-global",
  updatedAt: 100,
  createdAt: 10,
  name: "Profile Helper",
  slug: "profile-helper",
  description: "All projects",
  mode: "isolated",
  scope: "profile",
  defaultBackend: "codex",
  defaultModel: "gpt-5",
  defaultReasoningEffort: "medium",
  toolAllowlist: [],
} as const;

const baseDirectory: PersonaDirectory = {
  instanceId: "local",
  machine: "M2",
  defaults: {
    defaultBackend: "codex",
    defaultModel: "gpt-5",
    defaultReasoningEffort: "medium",
  },
  backends: [
    {
      kind: "codex",
      available: true,
      label: "Codex",
      launchpadOptions: {
        models: [{ id: "gpt-5", label: "GPT-5", reasoningEfforts: ["low", "medium", "high"] }],
      },
    } as PersonaDirectory["backends"][number],
  ],
  queueDepth: { "role-chief": 0 },
  presets: [
    {
      id: "preset-chief",
      name: "Chief of Staff",
      instructions: "Triage unfinished work, delegate an independent review, then return the top three decisions with links.",
    },
  ],
  prompts: [
    {
      name: "chief-instructions",
      scope: "personal",
      version: "v1abcdef",
      body: "Triage unfinished work, delegate an independent review, then return the top three decisions with links.",
    },
  ],
  roleInstructions: {
    "role-chief": {
      templateId: "chief-instructions",
      body: "Triage unfinished work, delegate an independent review, then return the top three decisions with links.",
      version: "v1abcdef",
      scope: "personal",
    },
  },
  availableTools,
  projects: [PROJECT_A, PROJECT_B],
  projectLabels: { [PROJECT_A]: "Alpha", [PROJECT_B]: "Beta" },
  roles: [
    { ...chiefRole, toolAllowlist: [...chiefRole.toolAllowlist] },
    { ...betaRole, toolAllowlist: [...betaRole.toolAllowlist] },
    { ...profileRole, toolAllowlist: [...profileRole.toolAllowlist] },
  ],
  workers: [
    {
      backend: "codex",
      threadId: "worker-chief-1",
      name: "Chief worker",
      status: "notLoaded",
      projectKey: PROJECT_A,
      roleId: "role-chief",
      grants: ["search_threads"],
      fullAccess: false,
    },
  ],
  relationships: [],
  tasks: [
    {
      id: "req-1",
      requestId: "req-1",
      roleId: "role-chief",
      roleSlug: "chief-of-staff",
      roleName: "Chief of Staff",
      agentMode: "singleton",
      projectKey: PROJECT_A,
      title: "Triage unfinished work",
      status: "completed",
      startedAt: 1700000000000,
      finishedAt: 1700000005000,
      parent: { backend: "codex", threadId: "origin-alpha" },
      child: { backend: "codex", threadId: "worker-chief-1", turnId: "turn-1" },
      startedByLabel: "Release planning",
      resultExcerpt: "Top 3 decisions ready with links.",
      resultDelivered: true,
      children: [
        {
          id: "rev-1",
          roleId: "role-reviewer",
          roleSlug: "reviewer",
          roleName: "Independent Reviewer",
          agentMode: "isolated",
          projectKey: PROJECT_A,
          title: "Review release blockers",
          status: "completed",
          startedAt: 1700000001000,
          finishedAt: 1700000004000,
          child: { backend: "codex", threadId: "worker-rev-1", turnId: "turn-2" },
        },
      ],
    },
  ],
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("supports adding exact tools via grouped checklist and confirmation without pre-ticking", async () => {
  const mutate = vi.fn(async () => baseDirectory);
  vi.stubGlobal("pwragent", {
    readPersonaDirectory: async () => baseDirectory,
    mutatePersona: mutate,
    dispatchPersona: vi.fn(),
  });

  render(<AgentsPanel onOpenThread={vi.fn()} />);
  fireEvent.click(await screen.findByText("Chief of Staff"));

  fireEvent.click(screen.getByRole("button", { name: "Add tools…" }));
  const dispatchBox = screen.getByRole("checkbox", { name: /assigned_agent_dispatch/ });
  const searchBox = screen.getByRole("checkbox", { name: /search_threads/ });
  const memoryBox = screen.getByRole("checkbox", { name: /agent_memory/ });

  // Existing tool is ticked & disabled; new tools are unticked (nothing pre-ticked, no Select all).
  expect(searchBox).toBeChecked();
  expect(searchBox).toBeDisabled();
  expect(dispatchBox).not.toBeChecked();
  expect(memoryBox).not.toBeChecked();
  expect(screen.queryByText(/Select all/i)).toBeNull();

  fireEvent.click(dispatchBox);
  fireEvent.click(memoryBox);
  fireEvent.click(screen.getByRole("button", { name: "Allow (2)" }));

  // Confirmation shows explicit heading and work-starting warning.
  expect(screen.getByText("Allow Chief of Staff to call these owner tools?")).toBeInTheDocument();
  expect(screen.getByText(/start work in other threads/i)).toBeInTheDocument();
  expect(mutate).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Allow" }));
  await waitFor(() =>
    expect(mutate).toHaveBeenCalledWith({
      action: "grant",
      id: "role-chief",
      updatedAt: 100,
      tools: ["assigned_agent_dispatch", "agent_memory"],
    }),
  );
});

it("preserves Send task when worker is Not loaded, blocks when paused, reveals instructions, and returns to conversation", async () => {
  const dispatch = vi.fn(async () => ({
    requestId: "req-new",
    roleId: "role-chief",
    roleSlug: "chief-of-staff",
    roleName: "Chief of Staff",
    projectKey: PROJECT_A,
    status: "running" as const,
  }));
  const onOpenThread = vi.fn();
  vi.stubGlobal("pwragent", {
    readPersonaDirectory: async () => baseDirectory,
    mutatePersona: vi.fn(async () => baseDirectory),
    dispatchPersona: dispatch,
  });

  render(<AgentsPanel onOpenThread={onOpenThread} />);
  fireEvent.click(await screen.findByText("Chief of Staff"));

  // Worker "Not loaded" after restart MUST NOT block Send task!
  const sendButton = screen.getByRole("button", { name: "Send task" });
  expect(sendButton).not.toBeDisabled();

  // Instructions are collapsed by default and expand to show read-only exact text with normal-case template id.
  const instructionsToggle = screen.getByRole("button", { name: /Instructions chief-instructions/ });
  expect(instructionsToggle).toHaveAttribute("aria-expanded", "false");
  expect(within(instructionsToggle).getByText("chief-instructions").tagName).toBe("CODE");
  fireEvent.click(instructionsToggle);
  expect(instructionsToggle).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByText(/Triage unfinished work, delegate an independent review/)).toBeInTheDocument();

  // Expand completed task row to inspect Reviewer sub-task, distinct Open thread labels, and Return to conversation.
  const taskToggle = screen.getByRole("button", { name: /Triage unfinished work/ });
  expect(taskToggle).toHaveAttribute("aria-expanded", "false");
  fireEvent.click(taskToggle);
  expect(screen.getByText(/Independent Reviewer · Per task · Done/)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Open Independent Reviewer thread" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Open Chief of Staff thread" })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Return to conversation" }));
  expect(onOpenThread).toHaveBeenCalledWith("codex", "origin-alpha", undefined, true);

  // Send a new task inline.
  fireEvent.click(sendButton);
  const taskInput = screen.getByLabelText("Task");
  fireEvent.change(taskInput, { target: { value: "Follow up after restart" } });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  await waitFor(() =>
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        roleId: "role-chief",
        updatedAt: 100,
        task: "Follow up after restart",
        projectKey: PROJECT_A,
      }),
    ),
  );
});

it("blocks Send task when paused and offers inline Resume", async () => {
  const pausedDir: PersonaDirectory = {
    ...baseDirectory,
    roles: baseDirectory.roles.map((r) => (r.id === "role-chief" ? { ...r, paused: true } : r)),
  };
  const mutate = vi.fn(async () => baseDirectory);
  vi.stubGlobal("pwragent", {
    readPersonaDirectory: async () => pausedDir,
    mutatePersona: mutate,
    dispatchPersona: vi.fn(),
  });

  render(<AgentsPanel onOpenThread={vi.fn()} />);
  fireEvent.click(await screen.findByText("Chief of Staff"));

  expect(screen.getByRole("button", { name: "Send task" })).toBeDisabled();
  expect(screen.getByText("Paused. Resume to send tasks.")).toBeInTheDocument();
  const warning = screen.getByText("Paused. Resume to send tasks.").closest(".persona-warning-row")!;
  fireEvent.click(within(warning as HTMLElement).getByRole("button", { name: "Resume" }));
  await waitFor(() =>
    expect(mutate).toHaveBeenCalledWith({ action: "resume", id: "role-chief", updatedAt: 100 }),
  );
});

it("excludes roles from other projects in Thread Info Delegate form and renders ThreadDelegations card", async () => {
  // Pure unit check on cross-project filtering.
  expect(eligibleRolesForThread(baseDirectory.roles, PROJECT_A).map((r) => r.id)).toEqual([
    "role-chief",
    "role-global",
  ]);
  expect(eligibleRolesForThread(baseDirectory.roles, undefined).map((r) => r.id)).toEqual([
    "role-global",
  ]);

  const dispatch = vi.fn(async () => ({
    requestId: "req-thread-1",
    roleId: "role-chief",
    roleSlug: "chief-of-staff",
    roleName: "Chief of Staff",
    projectKey: PROJECT_A,
    status: "running" as const,
  }));
  const onOpenWorker = vi.fn();
  const onJumpToResult = vi.fn();
  vi.stubGlobal("pwragent", {
    readPersonaDirectory: async () => baseDirectory,
    dispatchPersona: dispatch,
  });

  const alphaThread = {
    id: "origin-alpha",
    source: "codex",
    title: "Release planning",
    projectKey: PROJECT_A,
    linkedDirectories: [],
  } as unknown as NavigationThreadSummary;

  render(
    <div>
      <ThreadDelegateSection thread={alphaThread} />
      <ThreadDelegations
        origin={{ backend: "codex", threadId: "origin-alpha" }}
        focusNonce={1}
        onOpenWorker={onOpenWorker}
        onJumpToResult={onJumpToResult}
      />
    </div>,
  );

  // ThreadDelegations card appears with task title, status subtitle, sub-task count, Result in conversation, and distinct Open worker labels.
  const delegations = await screen.findByRole("region", { name: "Delegations" });
  expect(within(delegations).getByText("Triage unfinished work")).toBeInTheDocument();
  expect(within(delegations).getByText(/Chief of Staff · Done · Chief worker/)).toBeInTheDocument();
  expect(within(delegations).getByText("1 sub-task")).toBeInTheDocument();
  fireEvent.click(within(delegations).getByRole("button", { name: "Result in conversation" }));
  expect(onJumpToResult).toHaveBeenCalledWith(expect.objectContaining({ id: "req-1" }));

  fireEvent.click(within(delegations).getByRole("button", { name: /Triage unfinished work/ }));
  fireEvent.click(within(delegations).getByRole("button", { name: "Open Chief of Staff worker" }));
  expect(onOpenWorker).toHaveBeenCalledWith({ backend: "codex", threadId: "worker-chief-1", turnId: "turn-1" });

  // Delegate task form excludes Beta Lead completely and focuses Role combobox first when multiple roles are eligible.
  fireEvent.click(screen.getByRole("button", { name: "Delegate task…" }));
  expect(screen.queryByText("Beta Lead")).toBeNull();
  expect(screen.getByRole("combobox", { name: "Role" })).toHaveFocus();
});
