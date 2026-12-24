import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { PersonaDirectory, PersonaDispatchRequest } from "@pwragent/shared/persona-directory";
import { AgentsPanel } from "../PersonaPanels";
import {
  eligibleRolesForThread,
  notifyDelegationsFocus,
  ThreadDelegations,
  ThreadDelegateSection,
  useDelegationResultJump,
} from "../ThreadDelegations";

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
  expect(within(delegations).getByText(/Chief of Staff · Chief worker/)).toBeInTheDocument();
  expect(within(delegations).getByText("1 sub-task")).toBeInTheDocument();
  fireEvent.click(within(delegations).getByRole("button", { name: "Result in conversation" }));
  expect(onJumpToResult).toHaveBeenCalledWith(expect.objectContaining({ id: "req-1" }));

  fireEvent.click(within(delegations).getByRole("button", { name: /^Triage unfinished work/ }));
  fireEvent.click(within(delegations).getByRole("button", { name: "Open Chief of Staff worker" }));
  expect(onOpenWorker).toHaveBeenCalledWith({ backend: "codex", threadId: "worker-chief-1", turnId: "turn-1" });

  // Delegate task form excludes Beta Lead completely and focuses Role combobox first when multiple roles are eligible.
  fireEvent.click(screen.getByRole("button", { name: "Delegate task…" }));
  expect(screen.queryByText("Beta Lead")).toBeNull();
  expect(screen.getByRole("combobox", { name: "Role" })).toHaveFocus();
});

it("previews rendered vs template instructions, profile dependsOnProject, renderError blocking, and skipped Off", async () => {
  const richDir: PersonaDirectory = {
    ...baseDirectory,
    roles: [
      ...baseDirectory.roles.map((role) =>
        role.id === "role-global"
          ? { ...role, instructionsTemplateId: "global-template" }
          : role,
      ),
      {
        id: "role-broken",
        name: "Broken Role",
        slug: "broken-role",
        description: "Missing required template variable",
        scope: "project",
        projectKey: PROJECT_A,
        mode: "isolated",
        defaultBackend: "codex",
        defaultModel: "gpt-5.5",
        defaultReasoningEffort: "medium",
        instructionsTemplateId: "broken-template",
        toolAllowlist: [],
        createdAt: 1,
        updatedAt: 100,
      },
      {
        id: "role-off",
        name: "Off Role",
        slug: "off-role",
        description: "Instructions turned off",
        scope: "project",
        projectKey: PROJECT_A,
        mode: "isolated",
        defaultBackend: "codex",
        defaultModel: "gpt-5.5",
        defaultReasoningEffort: "medium",
        instructionsTemplateId: "off-template",
        toolAllowlist: [],
        createdAt: 1,
        updatedAt: 100,
      },
    ],
    roleInstructions: {
      "role-chief": {
        templateId: "chief-instructions",
        body: "Triage {{repo.name}} and return decisions.",
        rendered: "Triage project-alpha and return decisions.",
        renderedDiffers: true,
        version: "abc123456789",
        scope: "global",
      },
      "role-global": {
        templateId: "global-template",
        body: "Coordinate work for {{repo.name}}.",
        dependsOnProject: true,
        version: "def123456789",
        scope: "global",
      },
      "role-broken": {
        templateId: "broken-template",
        body: "Use {{missing_var}}.",
        renderError: "Missing value for missing_var.",
        version: "bad123456789",
        scope: "global",
      },
      "role-off": {
        templateId: "off-template",
        body: "Disabled body.",
        skipped: true,
        version: "off123456789",
        scope: "global",
      },
    },
  };
  vi.stubGlobal("pwragent", {
    readPersonaDirectory: async () => richDir,
    mutatePersona: vi.fn(),
    dispatchPersona: vi.fn(),
  });

  render(<AgentsPanel onOpenThread={vi.fn()} />);

  // 1. Project role with renderedDiffers defaults to "As sent" and toggles to "Template" inside expanded body.
  fireEvent.click(await screen.findByText("Chief of Staff"));
  const chiefToggle = screen.getByRole("button", { name: /Instructions chief-instructions/ });
  fireEvent.click(chiefToggle);
  expect(screen.getByText("Sent to the worker before each task.")).toBeInTheDocument();
  expect(screen.getByText("Triage project-alpha and return decisions.")).toBeInTheDocument();
  const asSentBtn = screen.getByRole("button", { name: "As sent" });
  const templateBtn = screen.getByRole("button", { name: "Template" });
  expect(asSentBtn).toHaveAttribute("aria-pressed", "true");
  expect(chiefToggle.contains(templateBtn)).toBe(false);
  templateBtn.focus();
  fireEvent.click(templateBtn);
  expect(templateBtn).toHaveAttribute("aria-pressed", "true");
  expect(templateBtn).toHaveFocus();
  expect(screen.getByText("Triage {{repo.name}} and return decisions.")).toBeInTheDocument();

  // 2. Profile role with dependsOnProject shows template by default + plain caption.
  fireEvent.click(screen.getByText("Profile Helper"));
  fireEvent.click(screen.getByRole("button", { name: /Instructions global-template/ }));
  expect(screen.getByText("Project details are filled in when a task is sent.")).toBeInTheDocument();
  expect(screen.getByText("Coordinate work for {{repo.name}}.")).toBeInTheDocument();

  // 3. Render error shows warning on closed button, disables Send task, and renders blocking line.
  fireEvent.click(screen.getByText("Broken Role"));
  const brokenClosed = screen.getByRole("button", { name: /Instructions broken-template.*Can’t fill in/ });
  expect(brokenClosed).toHaveAttribute("aria-expanded", "false");
  expect(screen.getByRole("button", { name: "Send task" })).toBeDisabled();
  expect(screen.getByText(/Couldn’t fill in the instructions: Missing value for missing_var\..*Tasks can’t be sent until this is fixed\./)).toBeInTheDocument();

  // 4. Skipped instructions replace version with "Off" on closed button and explain plainly when expanded.
  fireEvent.click(screen.getByText("Off Role"));
  const offClosed = screen.getByRole("button", { name: /Instructions off-template · Off/ });
  expect(offClosed).toHaveAttribute("aria-expanded", "false");
  fireEvent.click(offClosed);
  expect(screen.getByText("Instructions are off for this role. Workers get only the task.")).toBeInTheDocument();
  expect(screen.getByText("Template (not sent)")).toBeInTheDocument();
});

it("preserves Done status and displays honest pending, failed, and uncertain delivery states in Delegations and Tasks", async () => {
  const deliveryDir: PersonaDirectory = {
    ...baseDirectory,
    tasks: [
      {
        id: "dispatch:req-pending",
        requestId: "req-pending",
        roleId: "role-chief",
        roleSlug: "chief-of-staff",
        roleName: "Chief of Staff",
        agentMode: "singleton",
        projectKey: PROJECT_A,
        title: "Pending delivery task",
        status: "completed",
        startedAt: 1700000003000,
        finishedAt: 1700000003500,
        parent: { backend: "codex", threadId: "origin-alpha" },
        child: { backend: "codex", threadId: "worker-chief-1", turnId: "turn-p" },
        startedByLabel: "Release planning",
        resultDelivered: false,
        deliveryState: "pending",
      },
      {
        id: "dispatch:req-failed",
        requestId: "req-failed",
        roleId: "role-chief",
        roleSlug: "chief-of-staff",
        roleName: "Chief of Staff",
        agentMode: "singleton",
        projectKey: PROJECT_A,
        title: "Failed delivery task",
        status: "completed",
        startedAt: 1700000002000,
        finishedAt: 1700000002500,
        parent: { backend: "codex", threadId: "origin-alpha" },
        child: { backend: "codex", threadId: "worker-chief-1", turnId: "turn-f" },
        startedByLabel: "Release planning",
        resultDelivered: false,
        deliveryState: "failed",
        deliveryError: "This project discards wake-ups while paused.",
      },
      {
        id: "dispatch:req-uncertain",
        requestId: "req-uncertain",
        roleId: "role-chief",
        roleSlug: "chief-of-staff",
        roleName: "Chief of Staff",
        agentMode: "singleton",
        projectKey: PROJECT_A,
        title: "Uncertain delivery task",
        status: "completed",
        startedAt: 1700000001000,
        finishedAt: 1700000001500,
        parent: { backend: "codex", threadId: "origin-alpha" },
        child: { backend: "codex", threadId: "worker-chief-1", turnId: "turn-u" },
        startedByLabel: "Release planning",
        resultDelivered: false,
        deliveryState: "uncertain",
      },
    ],
  };

  vi.stubGlobal("pwragent", {
    readPersonaDirectory: async () => deliveryDir,
    mutatePersona: vi.fn(),
    dispatchPersona: vi.fn(),
  });

  const onOpenWorker = vi.fn();
  render(
    <div>
      <ThreadDelegations
        origin={{ backend: "codex", threadId: "origin-alpha" }}
        onOpenWorker={onOpenWorker}
        onJumpToResult={vi.fn()}
      />
      <AgentsPanel onOpenThread={vi.fn()} />
    </div>,
  );

  // ThreadDelegations: all 3 keep "Done", NONE show "Result in conversation", exact per-state copy,
  // and failed + uncertain rows surface an inline "Open worker" button without requiring expansion.
  const delegations = await screen.findByRole("region", { name: "Delegations" });
  expect(within(delegations).queryByRole("button", { name: "Result in conversation" })).toBeNull();
  expect(within(delegations).getAllByText("Done")).toHaveLength(3);
  expect(within(delegations).getByText("Result will post here after the current turn.")).toBeInTheDocument();
  expect(within(delegations).getByText("Couldn’t post the result here.")).toBeInTheDocument();
  expect(within(delegations).getByText("The project was paused, so the result wasn’t posted.")).toBeInTheDocument();
  expect(within(delegations).getByText("Couldn’t confirm the result posted here. Check above, or open the worker.")).toBeInTheDocument();
  const inlineOpenWorkerButtons = within(delegations).getAllByRole("button", { name: "Open Chief of Staff worker" });
  expect(inlineOpenWorkerButtons).toHaveLength(2);
  fireEvent.click(inlineOpenWorkerButtons[0]!);
  expect(onOpenWorker).toHaveBeenCalledWith({ backend: "codex", threadId: "worker-chief-1", turnId: "turn-f" });

  // Agents -> Chief of Staff -> Tasks: collapsed meta shows delivery status, expanded shows full Agents copy!
  const agents = screen.getByRole("region", { name: "Agents" });
  fireEvent.click(within(agents).getByText("Chief of Staff"));
  expect(within(agents).getByText("Posting…")).toBeInTheDocument();
  expect(within(agents).getByText("Not posted")).toBeInTheDocument();
  expect(within(agents).getByText("Unconfirmed")).toBeInTheDocument();
  fireEvent.click(within(agents).getByRole("button", { name: /Pending delivery task/ }));
  fireEvent.click(within(agents).getByRole("button", { name: /Failed delivery task/ }));
  fireEvent.click(within(agents).getByRole("button", { name: /Uncertain delivery task/ }));
  expect(within(agents).getByText("Waiting to post the result to Release planning.")).toBeInTheDocument();
  expect(within(agents).getByText("Couldn’t post the result to Release planning.")).toBeInTheDocument();
  expect(within(agents).getByText("The project was paused, so the result wasn’t posted.")).toBeInTheDocument();
  expect(within(agents).getByText("Couldn’t confirm the result reached Release planning. Check that conversation or the worker thread.")).toBeInTheDocument();
  expect(within(agents).getAllByRole("button", { name: "Return to conversation" })).toHaveLength(3);
});

it("queues a follow-up directory refresh when personas:changed arrives during an in-flight mutation", async () => {
  let changeHandler: (() => void) | undefined;
  let readCount = 0;
  let resolveMutation!: (value: PersonaDirectory) => void;
  const freshAfterMutation: PersonaDirectory = {
    ...baseDirectory,
    tasks: [
      {
        id: "dispatch:req-concurrent",
        requestId: "req-concurrent",
        roleId: "role-chief",
        roleSlug: "chief-of-staff",
        roleName: "Chief of Staff",
        agentMode: "singleton",
        projectKey: PROJECT_A,
        title: "Completed while edit was in flight",
        status: "completed",
        startedAt: 1700000004000,
        finishedAt: 1700000004500,
        resultDelivered: true,
        deliveryState: "delivered",
      },
    ],
  };

  vi.stubGlobal("pwragent", {
    readPersonaDirectory: vi.fn(async () => {
      readCount += 1;
      return readCount === 1 ? baseDirectory : freshAfterMutation;
    }),
    mutatePersona: vi.fn(() => new Promise<PersonaDirectory>((resolve) => { resolveMutation = resolve; })),
    dispatchPersona: vi.fn(),
    onPersonaDirectoryChanged: (cb: () => void) => {
      changeHandler = cb;
      return () => { changeHandler = undefined; };
    },
  });

  render(<AgentsPanel onOpenThread={vi.fn()} />);
  fireEvent.click(await screen.findByText("Chief of Staff"));
  fireEvent.click(screen.getByRole("button", { name: "Pause" }));

  // Background worker completes and emits personas:changed while Pause mutation is still in flight.
  changeHandler?.();
  resolveMutation(baseDirectory);

  // After mutation settles, the queued refresh runs and surfaces the completed task.
  expect(await screen.findByText("Completed while edit was in flight")).toBeInTheDocument();
  expect(readCount).toBe(2);
});

it("rotates requestId after a failed dispatch and on edits so retries are never silently dropped", async () => {
  const seenRequestIds: string[] = [];
  let attempt = 0;
  vi.stubGlobal("pwragent", {
    readPersonaDirectory: async () => baseDirectory,
    mutatePersona: vi.fn(),
    dispatchPersona: vi.fn(async (req: PersonaDispatchRequest) => {
      seenRequestIds.push(req.requestId);
      attempt += 1;
      if (attempt === 1) throw new Error("Template render failed");
      if (attempt === 2) {
        return {
          requestId: req.requestId,
          roleId: req.roleId,
          roleSlug: "chief-of-staff",
          roleName: "Chief of Staff",
          status: "failed" as const,
          duplicate: true,
          error: "Stale failed dispatch",
        };
      }
      return {
        requestId: req.requestId,
        roleId: req.roleId,
        roleSlug: "chief-of-staff",
        roleName: "Chief of Staff",
        status: "running" as const,
      };
    }),
  });

  render(<AgentsPanel onOpenThread={vi.fn()} />);
  fireEvent.click(await screen.findByText("Chief of Staff"));
  fireEvent.click(screen.getByRole("button", { name: "Send task" }));

  const taskInput = screen.getByLabelText("Task");
  fireEvent.change(taskInput, { target: { value: "First attempt" } });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  expect(await screen.findByText("Template render failed")).toBeInTheDocument();

  // Retry after rejection sends a fresh requestId; if server returns status: "failed", form stays open with error.
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  expect(await screen.findByText("Stale failed dispatch")).toBeInTheDocument();

  // Editing and retrying again sends yet another distinct requestId and succeeds.
  fireEvent.change(taskInput, { target: { value: "Edited retry" } });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(seenRequestIds).toHaveLength(3));
  expect(new Set(seenRequestIds).size).toBe(3);
});

it("jumps to the exact clicked task for a standing worker and buffers focusDelegations across thread switches", async () => {
  const entries = [
    { type: "message" as const, id: "m-task-1", role: "user" as const, text: 'Chief of Staff finished "Task One".\nWorker: [Chief of Staff](pwragent://thread/worker-chief-1?backend=codex)' },
    { type: "message" as const, id: "m-task-2", role: "user" as const, text: 'Chief of Staff finished "Task Two".\nWorker: [Chief of Staff](pwragent://thread/worker-chief-1?backend=codex)' },
  ];
  const expandLimit = vi.fn();
  const jumped: Array<string | undefined> = [];

  function JumpHarness() {
    const { linked, jumpToResult } = useDelegationResultJump(entries, expandLimit, "codex:origin-alpha");
    if (linked?.messageId) jumped.push(linked.messageId);
    return <ThreadDelegations
      origin={{ backend: "codex", threadId: "origin-alpha" }}
      onJumpToResult={jumpToResult}
    />;
  }

  const twoTaskDir: PersonaDirectory = {
    ...baseDirectory,
    tasks: [
      {
        id: "dispatch:req-2",
        requestId: "req-2",
        roleId: "role-chief",
        roleSlug: "chief-of-staff",
        roleName: "Chief of Staff",
        agentMode: "singleton",
        projectKey: PROJECT_A,
        title: "Task Two",
        status: "completed",
        startedAt: 2000,
        finishedAt: 2500,
        parent: { backend: "codex", threadId: "origin-alpha" },
        child: { backend: "codex", threadId: "worker-chief-1", turnId: "turn-2" },
        resultDelivered: true,
        deliveryState: "delivered",
      },
      {
        id: "dispatch:req-1",
        requestId: "req-1",
        roleId: "role-chief",
        roleSlug: "chief-of-staff",
        roleName: "Chief of Staff",
        agentMode: "singleton",
        projectKey: PROJECT_A,
        title: "Task One",
        status: "completed",
        startedAt: 1000,
        finishedAt: 1500,
        parent: { backend: "codex", threadId: "origin-alpha" },
        child: { backend: "codex", threadId: "worker-chief-1", turnId: "turn-1" },
        resultDelivered: true,
        deliveryState: "delivered",
      },
    ],
  };

  vi.stubGlobal("pwragent", {
    readPersonaDirectory: async () => twoTaskDir,
    mutatePersona: vi.fn(),
    dispatchPersona: vi.fn(),
  });

  // Fire focus event BEFORE mounting ThreadDelegations (simulating switching threads/views).
  notifyDelegationsFocus("codex:origin-alpha");
  render(<JumpHarness />);

  const heading = await screen.findByRole("heading", { name: "Delegations" });
  await waitFor(() => expect(heading).toHaveFocus());

  // Clicking "Result in conversation" on older Task One jumps to m-task-1 (NOT newer m-task-2).
  const jumpButtons = screen.getAllByRole("button", { name: "Result in conversation" });
  expect(jumpButtons).toHaveLength(2);
  fireEvent.click(jumpButtons[1]!);
  await waitFor(() => expect(jumped).toContain("m-task-1"));
  expect(jumped[jumped.length - 1]).toBe("m-task-1");
});
