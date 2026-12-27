// Made-up work on two computers, for the workflow geometry and screenshots.
export const scene = ({ review }) => {
  const id = n => "00000000-0000-4000-8000-00000000000" + n;
  const now = Date.now(), ago = m => now - m * 60000;
  const long = n => Array.from({ length: n }, (_, i) => ({ id: "t" + i, items: [{ id: "u" + i, role: "user", text: "Question " + i + ": what about the cart totals?" }, { id: "a" + i, text: "Answer " + i + ". The totals round once at the end.\n\n- Read `cart.ts`\n- See https://github.com/acme/storefront/pull/412\n- Then https://github.com/acme/storefront/pull/415 and [Refunds](pwragent://thread/b?backend=codex), [Totals](pwragent://thread/c?backend=codex)\n" }] }));
  const hash = new Uint8Array(32).fill(9);
  const merge = { id: "merge", thread: "a", title: "Merge the checkout fix", detail: "CI is green and the review has no open findings.", action: ["merge_pull_request", "Squash & merge", "https://github.com/acme/storefront/pull/412", "squash"], result: "Merged #412 into main.", steps: [{ id: "s1", text: "Check the staging preview", required: true }] };
  const start = { id: "start", thread: "a", title: "Start the follow-up on refund rounding", action: ["start_thread", "Start thread", undefined, undefined, "Refunds round per line. Make them round once at the end, like the cart.", hash, "codex", "Round refunds once", "full-access", "none"], updatedAt: 1100 };
  const request = { title: "Codex wants to run a command", fields: [], choices: [{ id: "accept", label: "Approve once", effect: "allow", role: "primary" }, { id: "session", label: "Approve for this session", effect: "allow", role: "other" }, { id: "decline", label: "Decline", effect: "decline", role: "decline" }],
    sections: [{ kind: "text", text: "Staging does not have the new column yet." }, { kind: "code", label: "Command", text: "pnpm db:migrate --env staging" }] };
  const questions = { title: "Codex has 3 questions", sections: [], choices: [{ id: "submit", label: "Send answers", effect: "allow", role: "primary" }, { id: "dismiss", label: "Dismiss", effect: "decline", role: "decline" }], fields: [
    { id: "r", label: "Which region should the new queue use?", kind: "single", required: true, other: true, options: [{ value: "us", label: "us-east-1 (Recommended)", description: "Beside the database." }, { value: "eu", label: "eu-west-1" }] },
    { id: "m", label: "Which teams should hear about it?", kind: "multi", required: true, options: [{ value: "a", label: "Payments" }, { value: "b", label: "Support" }] },
    { id: "t", label: "Anything the release note must say?", kind: "text", required: true }] };
  const machine = (n, name) => ({ id: id(n), name, todos: [structuredClone(merge), structuredClone(start)],
    items: [
      { item: { key: "ap" + n, kind: "approval", label: "Approval", title: "Codex wants to run a command", detail: "pnpm db:migrate --env staging", openedAtMs: ago(4), backend: "codex", threadId: "a", threadTitle: "Ship the checkout redesign", blocking: true }, request },
      { item: { key: "q" + n, kind: "questionnaire", label: "Questions", title: "Which region should the new queue use?", openedAtMs: ago(9), backend: "codex", threadId: "b", threadTitle: "Orders retry storm", blocking: true }, request: questions },
    ],
    threads: [
      { id: "a", title: "Ship the checkout redesign", updatedAt: ago(4), attention: "approval", project: "storefront", turns: long(24), reviews: [review({ number: 412, title: "Round cart totals once" })] },
      { id: "b", title: "Orders retry storm in the regional queue after the failover on Tuesday night", updatedAt: ago(20), attention: "running", working: true, project: "orders-api", turns: long(3), reviews: [review({ number: 87, title: "Park jobs that retried too often", checks: "pending", running: true })] },
      ...Array.from({ length: 14 }, (_, i) => ({ id: "x" + i, title: "Older thread " + i, updatedAt: ago(60 + i * 30), project: i % 2 ? "storefront" : "orders-api", turns: long(2) })),
    ] });
  return [machine(1, "Studio"), machine(2, "Mini")];
};
/** The same, with nothing to check before a merge. */
export const plain = kit => scene(kit).map(machine => ({ ...machine, todos: machine.todos.map(({ steps: _steps, ...todo }) => todo) }));
