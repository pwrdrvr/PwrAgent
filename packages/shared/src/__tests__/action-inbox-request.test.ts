import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { inboxLimits, type InboxAnswers } from "../action-inbox";
import {
  buildInboxRequestDetail,
  InboxDecisionError,
  INBOX_DISMISS_CHOICE,
  INBOX_REQUEST_TOO_LONG,
  INBOX_SUBMIT_CHOICE,
  MAX_INBOX_DETAIL_LENGTH,
  resolveInboxDecision,
} from "../action-inbox-request";
import { approvalChoices } from "../approval-choices";
import { parseCodexAsyncQuestionReply } from "../codex-async-questions";
import type { AppServerPendingRequestNotification } from "../contracts/normalized-app-server";
import { buildOperatorWaits, type OperatorWait } from "../operator-waits";

const none: InboxAnswers = new Map();

function pending(method: string, params: Record<string, unknown>): OperatorWait {
  const [wait] = buildOperatorWaits({ questions: [], seenKeys: [], serverRequests: [{
    backend: "codex", createdAt: 1, notification: { method, params: { threadId: "t", requestId: "r", ...params } } as AppServerPendingRequestNotification,
  }] });
  return wait!;
}
const command = (params: Record<string, unknown> = {}) => pending("item/commandExecution/requestApproval", { command: "git push", ...params });
const form = (properties: Record<string, unknown>, required: string[] = [], params: Record<string, unknown> = {}) =>
  pending("mcpServer/elicitation/request", { serverName: "linear", message: "File it?", mode: "form",
    requestedSchema: { type: "object", properties, required }, ...params });
const ask = (questions: { title: string; options: string[] | null }[]) => buildOperatorWaits({ serverRequests: [], seenKeys: [],
  questions: [{ backend: "codex", threadId: "t", messageId: "m", createdAt: 1, questions }] })[0]!;

describe("action inbox requests", () => {
  it("names MCP cancellation for the request it answers, including forms", () => {
    for (const wait of [form({}), form({ city: { type: "string" } })]) {
      const choice = buildInboxRequestDetail(wait).choices.find(({ effect }) => effect === "cancel")!;
      expect(choice.label).toBe("Cancel request");
      expect(resolveInboxDecision(wait, choice.id, none)).toEqual({
        type: "respond", response: { action: "cancel", content: null, _meta: null },
      });
    }
  });

  it("shows the whole command, its folder and why it was asked", () => {
    const detail = buildInboxRequestDetail(command({ command: "rm -rf build && make", cwd: "/repo/app", reason: "Clean build" }));
    expect(detail.sections).toEqual(expect.arrayContaining([
      { kind: "code", text: "rm -rf build && make" },
      { kind: "fact", label: "Folder", text: "/repo/app" },
      { kind: "text", text: "Clean build" },
    ]));
    expect(detail.choices[0]).toMatchObject({ role: "primary", effect: "allow" });
    expect(detail.choices).toContainEqual(expect.objectContaining({ role: "decline", effect: "decline" }));
  });

  // The desktop card is the oracle for what an approval answer means.
  it("sends the response the desktop sends for the same choice", () => {
    for (const wait of [command(), pending("item/fileChange/requestApproval", {}), form({}), form({}, [], {
      _meta: { pwragent_approval_kind: "mcp_tool_call", codex_approval_kind: "mcp_tool_call", persist: ["session", "always"] },
    })]) {
      const offered = approvalChoices(wait)!;
      const all = [offered.accept!, offered.decline!, ...offered.alternatives];
      expect(buildInboxRequestDetail(wait).choices.map(({ id }) => id)).toEqual(all.map(({ id }) => id));
      for (const choice of all) {
        expect(resolveInboxDecision(wait, choice.id, none)).toEqual({ type: "respond", response: choice.buildResponse() });
      }
    }
  });

  it("refuses every answer the request did not offer", () => {
    const waits = [command(), form({}), form({ a: { type: "string" } }), ask([{ title: "Which?", options: ["A"] }])];
    fc.assert(fc.property(fc.constantFrom(...waits), fc.oneof(fc.string(), fc.constantFrom("always", "submit", "accept", "dismiss")), (wait, choice) => {
      const offered = buildInboxRequestDetail(wait).choices.some(({ id }) => id === choice);
      if (!offered) expect(() => resolveInboxDecision(wait, choice, none)).toThrow(InboxDecisionError);
    }));
  });

  it("never offers to allow a request it had to cut", () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 3 * MAX_INBOX_DETAIL_LENGTH }), fc.constantFrom("x", "😀"), (length, unit) => {
      const text = unit.repeat(Math.ceil(length / unit.length));
      const wait = command({ command: text });
      const detail = buildInboxRequestDetail(wait);
      const shown = detail.sections.find(({ kind }) => kind === "code")?.text;
      expect(JSON.stringify(detail).length).toBeLessThan(MAX_INBOX_DETAIL_LENGTH + 2_000);
      // A cut never splits a character.
      expect(shown ?? "").not.toMatch(/[\uD800-\uDFFF]/u);
      expect(detail.choices.some(({ effect }) => effect === "allow")).toBe(shown === text);
      expect(detail.choices.some(({ effect }) => effect === "decline")).toBe(true);
      if (shown !== text) expect(() => resolveInboxDecision(wait, approvalChoices(wait)!.accept!.id, none)).toThrow(InboxDecisionError);
    }), { numRuns: 40 });
  });

  it("cuts a request with more parts than one reply may hold", () => {
    const { options, fields } = inboxLimits;
    const names = (count: number) => Array.from({ length: count }, (_, index) => `n${index}`);
    const choose = (count: number) => buildInboxRequestDetail(form({ zone: { type: "string", enum: names(count) } }));
    const ask = (count: number) => buildInboxRequestDetail(form(Object.fromEntries(names(count).map((name) => [name, { type: "boolean" }]))));
    for (const detail of [choose(options), ask(fields)]) expect([detail.note, detail.choices[0]!.effect]).toEqual([undefined, "allow"]);
    for (const detail of [choose(options + 1), ask(fields + 1)]) {
      expect(detail).toMatchObject({ fields: [], note: INBOX_REQUEST_TOO_LONG });
      expect(detail.choices.map(({ effect }) => effect)).toEqual(["decline", "cancel"]);
    }
  });

  it("warns when an edit does not say what it changes", () => {
    const bare = pending("item/fileChange/requestApproval", {});
    expect(buildInboxRequestDetail(bare).sections[0]).toMatchObject({ kind: "warning" });
    const listed = pending("item/fileChange/requestApproval", { changes: [{ path: "/repo/a.ts", kind: "update", diff: "@@ -1 +1 @@\n-a\n+b" }] });
    const { sections } = buildInboxRequestDetail(listed, { directoryPaths: ["/repo"] });
    expect(sections).toContainEqual({ kind: "diff", label: "a.ts", text: expect.stringContaining("+b") });
    expect(sections.some(({ kind }) => kind === "warning")).toBe(false);
  });

  it("says when a tool call is marked high risk", () => {
    const warnings = (riskLevel?: string) => buildInboxRequestDetail(pending("mcpServer/elicitation/request", { serverName: "forge", message: "Merge it?", mode: "form",
      requestedSchema: { type: "object", properties: {} }, _meta: { pwragent_approval_kind: "mcp_tool_call", ...(riskLevel ? { riskLevel } : {}) } }))
      .sections.filter(({ kind }) => kind === "warning").length;
    expect([warnings("high"), warnings("low"), warnings()]).toEqual([1, 0, 0]);
  });

  it("hides a credential in a tool's arguments", () => {
    const detail = buildInboxRequestDetail(form({}, [], { _meta: { tool_params_display: [{ name: "api_key", value: "sk-live-123" }] } }));
    expect(JSON.stringify(detail)).not.toContain("sk-live-123");
  });

  it("checks a form's answers against its schema", () => {
    const wait = form({ title: { type: "string" }, points: { type: "integer", maximum: 5 }, urgent: { type: "boolean" } }, ["title"]);
    const answers = (points: string): InboxAnswers => new Map([
      ["title", { values: ["Bug"] }], ["points", { values: [points] }], ["urgent", { values: ["true"] }],
    ]);
    expect(resolveInboxDecision(wait, INBOX_SUBMIT_CHOICE, answers("3")))
      .toMatchObject({ response: { action: "accept", content: { title: "Bug", points: 3, urgent: true } } });
    expect(() => resolveInboxDecision(wait, INBOX_SUBMIT_CHOICE, answers("9"))).toThrow(InboxDecisionError);
    expect(() => resolveInboxDecision(wait, INBOX_SUBMIT_CHOICE, answers("soon"))).toThrow("needs a number");
    expect(() => resolveInboxDecision(wait, INBOX_SUBMIT_CHOICE, new Map())).toThrow(InboxDecisionError);
    expect(resolveInboxDecision(wait, "decline", none)).toMatchObject({ response: { action: "decline" } });
  });

  it("never collects a password, and never opens a link", () => {
    const secret = buildInboxRequestDetail(form({ password: { type: "string" } }, ["password"]));
    expect(secret.fields).toEqual([]);
    expect(secret.choices.every(({ effect }) => effect !== "allow")).toBe(true);
    const link = pending("mcpServer/elicitation/request", { serverName: "linear", message: "Sign in", mode: "url", url: "https://example.com/x" });
    expect(buildInboxRequestDetail(link)).toMatchObject({ choices: [{ id: "decline" }], note: expect.stringContaining("computer") });
  });

  it("takes only listed answers, and typed ones only where the question allows them", () => {
    const wait = pending("item/tool/requestUserInput", { questions: [
      { id: "a", header: "Where", question: "Where?", isOther: false, isSecret: false, options: [{ label: "Here", description: "" }] },
      { id: "b", header: "Which", question: "Which?", isOther: true, isSecret: false, multiSelect: true,
        options: [{ label: "One", description: "" }, { label: "Two", description: "" }] },
    ] });
    const answer = (a: string, text?: string): InboxAnswers => new Map([
      ["a", { values: a ? [a] : [] }], ["b", { values: ["Two", "One"], ...(text ? { text } : {}) }],
    ]);
    expect(resolveInboxDecision(wait, INBOX_SUBMIT_CHOICE, answer("Here", "Three"))).toEqual({ type: "respond",
      response: { answers: { a: { answers: ["Here"] }, b: { answers: ["One", "Two", "Three"] } } } });
    expect(() => resolveInboxDecision(wait, INBOX_SUBMIT_CHOICE, answer("There"))).toThrow(InboxDecisionError);
    expect(() => resolveInboxDecision(wait, INBOX_SUBMIT_CHOICE, answer(""))).toThrow("Answer every question");
    expect(() => resolveInboxDecision(wait, INBOX_SUBMIT_CHOICE, new Map([["a", { values: [], text: "typed" }]]))).toThrow(InboxDecisionError);
  });

  it("answers an async question with the envelope Codex reads back", () => {
    const wait = ask([{ title: "Which?", options: ["A", "B"] }, { title: "Why?", options: null }]);
    const decision = resolveInboxDecision(wait, INBOX_SUBMIT_CHOICE, new Map([["0", { values: ["B"] }]]));
    expect(decision.type === "reply" && parseCodexAsyncQuestionReply(decision.text)).toEqual([expect.objectContaining({ answer: "B", question: "Which?" })]);
    expect(resolveInboxDecision(wait, INBOX_DISMISS_CHOICE, none)).toEqual({ type: "dismiss" });
    expect(() => resolveInboxDecision(wait, INBOX_SUBMIT_CHOICE, new Map([["1", { values: [] }]]))).toThrow("Write an answer");
    // A field without options holds what was typed as its value.
    const typed = resolveInboxDecision(wait, INBOX_SUBMIT_CHOICE, new Map([["0", { values: [] }], ["1", { values: [" Because "] }]]));
    expect(typed.type === "reply" && parseCodexAsyncQuestionReply(typed.text)).toEqual([expect.objectContaining({ answer: "Because", question: "Why?" })]);
    expect(() => resolveInboxDecision(wait, INBOX_SUBMIT_CHOICE, new Map([["0", { values: ["C"] }]]))).toThrow("listed answers");
  });
});
