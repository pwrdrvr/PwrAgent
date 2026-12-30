import "@testing-library/jest-dom/vitest";
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppServerPendingRequestNotification } from "@pwragent/shared/contracts/normalized-app-server";
import type { OperatorServerRequest } from "@pwragent/shared/contracts/operator-requests";
import { threadTodoThreadKey, type ThreadTodo, type ThreadTodoCiApproval } from "@pwragent/shared/contracts/thread-todos";
import { AppNoticeStack } from "../../notifications/AppNoticeStack";
import type { AppNoticeToastNotice } from "../../notifications/AppNoticeToast";
import { APPROVAL_STILL_OPEN_MESSAGE } from "@pwragent/shared/approval-choices";
import {
  APPROVAL_NOTICE_HIDE_LABEL,
  approvalNoticeId,
  buildApprovalNotices,
  useApprovalNotices,
} from "../approval-notices";
import { buildOperatorWaits, type OperatorWait } from "@pwragent/shared/operator-waits";

afterEach(cleanup);

function serverRequest(
  method: string,
  params: Record<string, unknown>,
  { createdAt = 1_000, threadId = "thread-a" }: { createdAt?: number; threadId?: string } = {},
): OperatorServerRequest {
  return {
    backend: "codex",
    createdAt,
    notification: {
      method,
      params: { threadId, turnId: "turn-1", requestId: `req-${createdAt}`, ...params },
    } as unknown as AppServerPendingRequestNotification,
  };
}

const commandApproval = serverRequest("item/commandExecution/requestApproval", {
  command: "/bin/zsh -lc 'pnpm test --run checkout'",
});
const mcpApproval = serverRequest("mcpServer/elicitation/request", {
  serverName: "playwright",
  mode: "form",
  _meta: { codex_approval_kind: "mcp_tool_call" },
  message: "Allow the playwright MCP server to run tool \"browser_tabs\"?",
  requestedSchema: { type: "object", properties: {} },
}, { createdAt: 2_000, threadId: "thread-b" });
const fileApproval = serverRequest("item/fileChange/requestApproval", {
  reason: "Move the route table into one module.",
}, { createdAt: 3_000, threadId: "thread-c" });
const questionnaire = serverRequest("item/tool/requestUserInput", {
  questions: [{ id: "q", header: "Pick", question: "Which build?" }],
}, { createdAt: 4_000, threadId: "thread-d" });

function waitsFor(requests: OperatorServerRequest[]): OperatorWait[] {
  return buildOperatorWaits({ serverRequests: requests, questions: [], seenKeys: [] });
}

const TITLES: Record<string, string> = {
  "codex:thread-a": "Checkout flow retries",
  "codex:thread-b": "Onboarding screenshots",
  "codex:thread-c": "Router cleanup",
};
const titleFor = (key: string) => TITLES[key] ?? "Untitled thread";

describe("buildApprovalNotices", () => {
  it("gives each approval off screen a durable warning card", () => {
    const notices = buildApprovalNotices({
      waits: waitsFor([commandApproval, mcpApproval, fileApproval, questionnaire]),
      hiddenKeys: new Set(),
      threadTitleForKey: titleFor,
      onReview: vi.fn(),
      onHide: vi.fn(),
      onHideAll: vi.fn(),
    });

    // Approvals only: the questionnaire needs its card's inputs.
    expect(notices.map((notice) => notice.title)).toEqual([
      "Approval needed",
      "Approval needed",
      "Tool approval needed",
    ]);
    // Kind first, then newest first: the To-dos order.
    const [files, command, mcp] = notices;
    expect(command).toMatchObject({
      id: approvalNoticeId("request:codex:thread-a:req-1000"),
      message: "The agent wants to run a command.",
      facts: [{ label: "Command", value: "pnpm test --run checkout" }],
      tone: "warning",
      autoDismiss: false,
      dismissLabel: APPROVAL_NOTICE_HIDE_LABEL,
      threadLink: { backend: "codex", threadId: "thread-a", title: "Checkout flow retries" },
    });
    expect(files).toMatchObject({ message: "Move the route table into one module." });
    expect(mcp).toMatchObject({
      message: "Allow the playwright MCP server to run tool \"browser_tabs\"?",
      facts: [{ label: "Server", value: "playwright" }],
    });
  });

  it.each([
    { ownerTitle: undefined, displayTitle: "Untitled thread", expectedOrigin: undefined },
    { ownerTitle: "Owner title", displayTitle: "Owner title", expectedOrigin: "owner" },
    { ownerTitle: "Older owner title", displayTitle: "New navigation title", expectedOrigin: undefined },
  ])("marks only the exact owner-supplied title ($displayTitle)", ({ ownerTitle, displayTitle, expectedOrigin }) => {
    const [notice] = buildApprovalNotices({
      waits: waitsFor([{ ...commandApproval, threadTitle: ownerTitle }]),
      hiddenKeys: new Set(), threadTitleForKey: () => displayTitle,
      onReview: vi.fn(), onHide: vi.fn(), onHideAll: vi.fn(),
    });
    expect(notice?.threadLink?.title).toBe(displayTitle);
    expect(notice?.threadLink?.titleOrigin).toBe(expectedOrigin);
  });

  it("leaves out the thread on screen and the cards the operator hid", () => {
    const waits = waitsFor([commandApproval, mcpApproval, fileApproval]);
    const notices = buildApprovalNotices({
      waits,
      selectedThreadKey: "codex:thread-a",
      hiddenKeys: new Set(["request:codex:thread-c:req-3000"]),
      threadTitleForKey: titleFor,
      onReview: vi.fn(),
      onHide: vi.fn(),
      onHideAll: vi.fn(),
    });
    expect(notices.map((notice) => notice.threadLink?.threadId)).toEqual(["thread-b"]);
  });

  it("surfaces sandbox bypass, distinct reasons, blocked paths, and network targets on off-screen approval notices", () => {
    const bypassCommand = serverRequest("item/commandExecution/requestApproval", {
      prompt: "Antigravity wants to run a command",
      reason: "Antigravity wants to run a command",
      command: ".local/bench/target/release/profile_tree /",
      bypassSandbox: true,
    }, { createdAt: 5_000, threadId: "thread-a" });
    const reasonedCommand = serverRequest("item/commandExecution/requestApproval", {
      reason: "Needs network access to query the npm registry.",
      command: "npm view pwragent version",
      bypassSandbox: true,
      blockedPath: "/etc/hosts",
      networkApprovalContext: { protocol: "https", host: "registry.npmjs.org" },
    }, { createdAt: 4_000, threadId: "thread-b" });

    const notices = buildApprovalNotices({
      waits: waitsFor([bypassCommand, reasonedCommand]),
      hiddenKeys: new Set(),
      threadTitleForKey: titleFor,
      onReview: vi.fn(),
      onHide: vi.fn(),
      onHideAll: vi.fn(),
    });

    expect(notices[0]).toMatchObject({
      message: "Requested to run outside the sandbox.",
      facts: [{ label: "Command", value: ".local/bench/target/release/profile_tree /" }],
    });
    expect(notices[1]).toMatchObject({
      message: "Needs network access to query the npm registry.",
      facts: [
        { label: "Command", value: "npm view pwragent version" },
        { label: "Sandbox", value: "Outside sandbox" },
        { label: "Path", value: "/etc/hosts" },
        { label: "Network", value: "https://registry.npmjs.org" },
      ],
    });
  });
});

function Harness(props: {
  initialWaits: OperatorWait[];
  ciApprovalTodos?: ThreadTodo[];
  threadAKey?: string;
  otherNotices?: AppNoticeToastNotice[];
  onReview?: (wait: OperatorWait) => void;
  respond?: (wait: OperatorWait, response: unknown) => Promise<void>;
  reviewCiDeployment?: (todo: ThreadTodo, approval: ThreadTodoCiApproval) => Promise<ThreadTodo | undefined>;
  runningTodoIds?: ReadonlySet<string>;
}) {
  const [waits, setWaits] = useState(props.initialWaits);
  const [selected, setSelected] = useState<string>();
  const approvalNotices = useApprovalNotices({
    waits,
    ciApprovalTodos: props.ciApprovalTodos,
    selectedThreadKey: selected,
    threadTitleForKey: titleFor,
    onReview: props.onReview ?? (() => {}),
    ...(props.respond ? { respond: props.respond } : {}),
    ...(props.reviewCiDeployment ? { reviewCiDeployment: props.reviewCiDeployment } : {}),
    ...(props.runningTodoIds ? { runningTodoIds: props.runningTodoIds } : {}),
  });
  return (
    <>
      <AppNoticeStack
        durableNotices={[...approvalNotices, ...(props.otherNotices ?? [])]}
        onDismissDurable={() => {}}
        onOpenThread={() => {}}
      />
      <button type="button" onClick={() => setWaits((current) => current.slice(1))}>
        Answer first
      </button>
      <button type="button" onClick={() => setSelected(props.threadAKey ?? "codex:thread-a")}>
        Open thread A
      </button>
      <button type="button" onClick={() => setSelected(undefined)}>
        Leave thread A
      </button>
    </>
  );
}

describe("approval notice cards", () => {
  it.each(["local", "remote"])("shows a signing gate on the selected %s thread and opens its exact GitHub run", (scope) => {
    const url = "https://github.com/example/app/actions/runs/42";
    const todo: ThreadTodo = {
      id: scope === "remote" ? "remote-todo:release-owner:todo-42" : "todo-42",
      backend: "codex", threadId: "thread-a", kind: "reminder", status: "open",
      ...(scope === "remote" ? { federationTarget: { scope, instanceId: "release-owner" } } : {}),
      title: "Review the signing gate", createdAt: 42, updatedAt: 42,
      ciApprovals: [{ url, repository: "example/app", runId: 42, environments: ["apple-signing"] }],
    };
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    try {
      const threadAKey = threadTodoThreadKey(todo);
      const { rerender } = render(<Harness initialWaits={[]} ciApprovalTodos={[]} threadAKey={threadAKey} />);
      fireEvent.click(screen.getByRole("button", { name: "Open thread A" }));
      rerender(<Harness initialWaits={[]} ciApprovalTodos={[todo]} threadAKey={threadAKey} />);
      // A saved, one-shot milestone can be delivered after GitHub advances the run.
      expect(screen.getByText("Deployment approval gate reached")).toBeInTheDocument();
      expect(screen.queryByText("Deployment approval needed")).not.toBeInTheDocument();
      expect(screen.getByText("apple-signing")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Review on GitHub" }));
      expect(open).toHaveBeenCalledWith(url, "_blank", "noopener,noreferrer");
      expect(screen.getByText("Deployment approval gate reached")).toBeInTheDocument();
      rerender(<Harness initialWaits={[]} ciApprovalTodos={[]} threadAKey={threadAKey} />);
      expect(screen.queryByText("Deployment approval gate reached")).not.toBeInTheDocument();
    } finally {
      open.mockRestore();
    }
  });

  describe("approving a deployment gate from the notice", () => {
    // Invented run and environment: no real release gate is involved.
    const url = "https://github.com/example/app/actions/runs/88";
    const reviewable: ThreadTodo = {
      id: "remote-todo:release-owner:todo-88", backend: "codex", threadId: "thread-b", kind: "reminder", status: "open",
      federationTarget: { scope: "remote", instanceId: "release-owner" },
      title: "Review the signing gate", createdAt: 88, updatedAt: 88,
      ciApprovals: [{ url, repository: "example/app", runId: 88, environments: ["windows-signing"], environmentIds: [301],
        attempt: 2, headSha: "a".repeat(40), ref: "v2.4.1" }],
    };

    it("asks first, then sends exactly the card's gate once, and keeps Review on GitHub", async () => {
      const review = vi.fn(async () => undefined);
      render(<Harness initialWaits={[]} ciApprovalTodos={[reviewable]} reviewCiDeployment={review} />);
      expect(screen.getByRole("button", { name: "Review on GitHub" })).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      expect(review).not.toHaveBeenCalled();
      // The facts name the repository, run, attempt and commit.
      expect(screen.getByText(/^Approve windows-signing for this run\?/)).toBeInTheDocument();
      expect(screen.getByText(/account signed in on the card's PwrAgent/)).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(review).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      expect(review).toHaveBeenCalledExactlyOnceWith(reviewable, reviewable.ciApprovals![0]);
    });

    it("shows a running review and the owner's or GitHub's refusal on the notice", async () => {
      const review = vi.fn(async () => { throw new Error("Error invoking remote method 'thread-todos:review-ci-deployment': Error: This card's deployment gate changed after you saw it. Review it again."); });
      const { rerender } = render(<Harness initialWaits={[]} ciApprovalTodos={[reviewable]} reviewCiDeployment={review}
        runningTodoIds={new Set([reviewable.id])} />);
      expect(screen.getByText("Approving…")).toBeInTheDocument();
      // In its place, so the card does not reflow; it takes no second click.
      expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled();
      const refused = { ...reviewable, error: "GitHub returned HTTP 422: Reviewer is not allowed to approve" };
      rerender(<Harness initialWaits={[]} ciApprovalTodos={[refused]} reviewCiDeployment={review} />);
      expect(screen.getByText(refused.error)).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      expect(await screen.findByText("Could not approve: This card's deployment gate changed after you saw it. Review it again."))
        .toBeInTheDocument();
    });

    it("offers GitHub alone for a gate the owner cannot approve here", () => {
      const older = { ...reviewable, ciApprovals: [{ ...reviewable.ciApprovals![0]!, environmentIds: undefined }] };
      render(<Harness initialWaits={[]} ciApprovalTodos={[older]} reviewCiDeployment={vi.fn()} />);
      expect(screen.getByRole("button", { name: "Review on GitHub" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
    });

    describe("keeps one shape from the gate's arrival to its answer", () => {
      // What sizes the card, in jsdom's terms: the texts its message block
      // is sized for, the fact rows it keeps, and each footer place with the
      // labels it is sized for. Approve moved, and the card resized, at each
      // step because these changed (#4850's fixed shape held only the
      // waiting state); Chromium measures the result in the layout harness.
      function shape(): string {
        const card = document.querySelector(".app-notice-toast")!;
        const facts = card.querySelector<HTMLElement>(".app-notice-toast__facts");
        return JSON.stringify({
          fixed: card.getAttribute("data-fixed-shape"),
          texts: [...card.querySelectorAll(".app-notice-toast__text-sizer")].map((sizer) => sizer.getAttribute("data-text")),
          factRows: facts?.style.getPropertyValue("--app-notice-fact-rows"),
          places: [...card.querySelectorAll(".app-notice-toast__footer button")].map((button) => {
            const labels = [...button.querySelectorAll(".app-notice-toast__label-sizer")]
              .map((sizer) => sizer.getAttribute("data-text"));
            return labels.length > 0 ? labels : button.getAttribute("aria-label") ?? button.textContent;
          }),
        });
      }

      function shownText(): string {
        return document.querySelector(".app-notice-toast__text-slot > .app-notice-toast__message")?.textContent ?? "";
      }

      type Step = "approve" | "cancel" | "refuse" | "fail";
      const REFUSAL = "GitHub returned HTTP 422: Reviewer is not allowed to approve this deployment";

      /** Drives the card through `steps` as the app does, checking the shape after each. */
      async function walk(start: ThreadTodo, steps: readonly Step[]): Promise<void> {
        let todo = start;
        let running = new Set<string>();
        let settle: ((error?: Error) => void) | undefined;
        const review = vi.fn(() => new Promise<ThreadTodo | undefined>((resolve, reject) => {
          settle = (error) => (error ? reject(error) : resolve(undefined));
        }));
        const view = () => <Harness initialWaits={[]} ciApprovalTodos={[todo]} reviewCiDeployment={review}
          runningTodoIds={running} />;
        const { rerender, unmount } = render(view());
        const first = shape();
        const check = (step: string) => {
          expect(shape(), `after ${step}`).toBe(first);
          // Approve keeps its place in every state.
          expect(screen.getByRole("button", { name: "Approve" }), `after ${step}`).toBeInTheDocument();
          if (screen.queryByRole("button", { name: "Cancel" })) {
            // The question outranks an earlier refusal.
            expect(shownText(), `after ${step}`).toMatch(/for this run\?/);
          }
        };
        check("arrival");
        for (const step of steps) {
          const approve = screen.getByRole("button", { name: "Approve" });
          if (step === "approve" && !(approve as HTMLButtonElement).disabled) {
            const confirming = screen.queryByRole("button", { name: "Cancel" }) !== null;
            fireEvent.click(approve);
            if (confirming) {
              running = new Set([todo.id]);
              rerender(view());
            }
          } else if (step === "cancel" && screen.queryByRole("button", { name: "Cancel" })) {
            fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
          } else if ((step === "refuse" || step === "fail") && running.size > 0) {
            running = new Set();
            if (step === "refuse") todo = { ...todo, error: REFUSAL };
            await act(async () => settle?.(step === "fail" ? new Error("This card's deployment gate changed.") : undefined));
            rerender(view());
          }
          check(step);
        }
        unmount();
      }

      it("through the reported run: confirm, approve, refusal", async () => {
        const reported: ThreadTodo = { ...reviewable, ciApprovals: [{ ...reviewable.ciApprovals![0]!,
          repository: "pwrdrvr/PwrSnap", runId: 46765143972, attempt: 1, environments: ["apple-signing"],
          headSha: "2d04ac1051e2f00d", ref: "refs/tags/v0.4.0" }] };
        await walk(reported, ["approve", "approve", "refuse", "approve"]);
      });

      it("asks its question over an earlier refusal", async () => {
        await walk({ ...reviewable, error: REFUSAL }, ["approve", "cancel", "approve"]);
      });

      it("sizes a refusal in full when the notice cannot approve", () => {
        render(<Harness initialWaits={[]} ciApprovalTodos={[{ ...reviewable, error: REFUSAL }]} />);
        expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
        expect(shownText()).toBe(REFUSAL);
        // Only the waiting line was sized, so the refusal was cut to one line.
        expect(JSON.parse(shape()).texts).toContain(REFUSAL);
      });

      it("for any gate and any order of steps", async () => {
        await fc.assert(fc.asyncProperty(
          fc.record({
            remote: fc.boolean(),
            refused: fc.boolean(),
            environments: fc.subarray(["apple-signing", "windows-signing", "linux-signing"], { minLength: 1 }),
            steps: fc.array(fc.constantFrom<Step>("approve", "cancel", "refuse", "fail"), { minLength: 1, maxLength: 12 }),
          }),
          async ({ remote, refused, environments, steps }) => {
            const { federationTarget: _target, ...local } = reviewable;
            const gate = { ...reviewable.ciApprovals![0]!, environments, environmentIds: environments.map((_, i) => 301 + i) };
            await walk({ ...(remote ? reviewable : local), ciApprovals: [gate], ...(refused ? { error: REFUSAL } : {}) }, steps);
          },
        ), { numRuns: 5 });
      });
    });
  });

  it("hides one card without answering it, and keeps it hidden", () => {
    render(<Harness initialWaits={waitsFor([commandApproval, fileApproval])} />);

    // Newest approval first.
    expect(screen.getByText("1 of 2")).toBeInTheDocument();
    expect(screen.getByText("Move the route table into one module.")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: APPROVAL_NOTICE_HIDE_LABEL }));
    expect(screen.queryByText("Move the route table into one module.")).not.toBeInTheDocument();
    expect(screen.getByText("pnpm test --run checkout")).toBeInTheDocument();
    expect(screen.getByText("1 of 1")).toBeInTheDocument();

    // Hiding the other card, opening its thread and leaving it brings
    // neither back.
    fireEvent.click(screen.getByRole("button", { name: APPROVAL_NOTICE_HIDE_LABEL }));
    fireEvent.click(screen.getByRole("button", { name: "Open thread A" }));
    fireEvent.click(screen.getByRole("button", { name: "Leave thread A" }));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("drops the card while its thread is on screen and once it is answered", () => {
    render(<Harness initialWaits={waitsFor([commandApproval])} />);

    fireEvent.click(screen.getByRole("button", { name: "Open thread A" }));
    expect(screen.queryByText("pnpm test --run checkout")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Leave thread A" }));
    expect(screen.getByText("pnpm test --run checkout")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Answer first" }));
    expect(screen.queryByText("pnpm test --run checkout")).not.toBeInTheDocument();
  });

  it("hides every approval card at once and leaves other notices", () => {
    render(
      <Harness
        initialWaits={waitsFor([commandApproval, mcpApproval])}
        otherNotices={[{ id: "other", title: "Codex login required", message: "Sign in again.", autoDismiss: false }]}
      />,
    );

    expect(screen.getByText("1 of 3")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Hide all approval notices" }));
    expect(screen.getByText("Codex login required")).toBeInTheDocument();
    expect(screen.getByText("1 of 1")).toBeInTheDocument();
  });

  it("Hide all also hides the approval in the thread on screen", () => {
    render(
      <Harness
        initialWaits={waitsFor([commandApproval, mcpApproval, fileApproval])}
        otherNotices={[{ id: "other", title: "Codex login required", message: "Sign in again.", autoDismiss: false }]}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Open thread A" }));
    expect(screen.getByText("1 of 3")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Hide all approval notices" }));
    fireEvent.click(screen.getByRole("button", { name: "Leave thread A" }));
    expect(screen.getByText("Codex login required")).toBeInTheDocument();
    expect(screen.getByText("1 of 1")).toBeInTheDocument();
  });

  it("opens the request's thread from Review", () => {
    const onReview = vi.fn();
    render(<Harness initialWaits={waitsFor([commandApproval])} onReview={onReview} />);

    fireEvent.click(screen.getByRole("button", { name: "Review" }));
    expect(onReview).toHaveBeenCalledWith(expect.objectContaining({
      threadId: "thread-a",
      key: "request:codex:thread-a:req-1000",
    }));
  });
});

const mcpSessionApproval = serverRequest("mcpServer/elicitation/request", {
  serverName: "github",
  mode: "form",
  _meta: {
    codex_approval_kind: "mcp_tool_call",
    pwragent_approval_kind: "mcp_tool_call",
    persist: ["session", "always"],
  },
  message: "Allow the agent to open a pull request on GitHub?",
  requestedSchema: { type: "object", properties: {} },
}, { createdAt: 5_000, threadId: "thread-e" });

describe("answering from an approval notice", () => {
  it("offers Review alone when the window cannot answer", () => {
    const [notice] = buildApprovalNotices({
      waits: waitsFor([commandApproval]),
      hiddenKeys: new Set(),
      threadTitleForKey: titleFor,
      onReview: vi.fn(),
      onHide: vi.fn(),
      onHideAll: vi.fn(),
    });
    expect(notice.actions).toHaveLength(1);
    expect(notice.actions?.[0]).not.toHaveProperty("menu");
  });

  it("keeps Review the default and lists the answers on its chevron", async () => {
    const onReview = vi.fn();
    const respond = vi.fn(() => new Promise<void>(() => {}));
    render(
      <Harness
        initialWaits={waitsFor([mcpSessionApproval])}
        onReview={onReview}
        respond={respond}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Review" }));
    expect(onReview).toHaveBeenCalledTimes(1);
    expect(respond).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Approval options" }));
    const menu = screen.getByRole("menu", { name: "Approval options" });
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "Allow",
      "Allow this tool for this conversation",
      "Always allow",
      "Decline",
      "Cancel request",
    ]);

    fireEvent.click(within(menu).getByRole("menuitem", { name: "Allow this tool for this conversation" }));
    await vi.waitFor(() => expect(respond).toHaveBeenCalledTimes(1));
    expect(respond.mock.calls[0]).toEqual([
      expect.objectContaining({ threadId: "thread-e" }),
      expect.objectContaining({ action: "accept" }),
    ]);
    // In flight: the card says so and takes no second answer.
    expect(screen.getByText("Allowing…")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Approval options" })).not.toBeInTheDocument();
  });

  it("answers a command approval and shows a refusal on the card", async () => {
    const respond = vi.fn(async () => {
      throw new Error("Error invoking remote method 'agent:submitServerRequest': Error: The turn already ended.");
    });
    render(<Harness initialWaits={waitsFor([commandApproval])} respond={respond} />);

    fireEvent.click(screen.getByRole("button", { name: "Approval options" }));
    const menu = screen.getByRole("menu", { name: "Approval options" });
    const labels = within(menu).getAllByRole("menuitem").map((item) => item.textContent);
    expect(labels[0]).toMatch(/^(Approve|Allow)/);
    expect(labels).toContain("Decline");

    fireEvent.click(within(menu).getAllByRole("menuitem")[0]!);
    // Named as a failure, so it does not read as the request's own text.
    expect(await screen.findByText("Could not answer: The turn already ended.")).toBeInTheDocument();
    // A refused answer can be sent again.
    expect(screen.getByRole("button", { name: "Approval options" })).toBeInTheDocument();
  });

  it("closes an open menu when another notice takes the card", () => {
    const respond = vi.fn(() => new Promise<void>(() => {}));
    render(
      <Harness
        initialWaits={waitsFor([mcpSessionApproval, commandApproval])}
        respond={respond}
      />,
    );

    // Approvals lead the stack, so the command's notice is on the card.
    expect(screen.getByText("pnpm test --run checkout")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Approval options" }));
    expect(screen.getByRole("menu", { name: "Approval options" })).toBeInTheDocument();
    // The command is answered elsewhere; the MCP notice takes the card.
    fireEvent.click(screen.getByRole("button", { name: "Answer first" }));
    expect(screen.getByText("Allow the agent to open a pull request on GitHub?")).toBeInTheDocument();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(respond).not.toHaveBeenCalled();
  });

  it("gives the answers back when the owner still lists the request", async () => {
    // `respond` re-reads the queue before resolving, and the wait stays.
    const respond = vi.fn(async () => undefined);
    render(<Harness initialWaits={waitsFor([commandApproval])} respond={respond} />);

    fireEvent.click(screen.getByRole("button", { name: "Approval options" }));
    fireEvent.click(within(screen.getByRole("menu")).getAllByRole("menuitem")[0]!);
    expect(await screen.findByText(APPROVAL_STILL_OPEN_MESSAGE)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Approval options" })).toBeInTheDocument();
  });
});
