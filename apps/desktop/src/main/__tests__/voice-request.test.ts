import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { InboxReply } from "@pwragent/shared/contracts/pwf3-registry";
import { dstRunCount } from "./helpers/dst-kit";
import { planVoiceRequest } from "../native-voice/voice-request";

type Item = InboxReply<"item">;
type Request = NonNullable<Item["request"]>;
const place = { computer: "Studio", title: "Login page" };
const once: Request["choices"] = [
  { id: "accept", label: "Allow once", effect: "allow", role: "primary" },
  { id: "session", label: "Allow for this session", effect: "allow", role: "other" },
  { id: "decline", label: "Decline", effect: "decline", role: "decline" },
];
const item = (kind: Item["item"]["kind"], request?: Partial<Request>): Item => ({
  item: { key: "k", kind, label: "Approval", title: "Run a command", openedAtMs: 1, backend: "codex", threadId: "t" }, digest: new Uint8Array(32),
  ...(request ? { request: { title: "Run a command", sections: [], fields: [], choices: once, ...request } } : {}),
} as Item);
const command = (text: string, more: Request["sections"] = [], request: Partial<Request> = {}) =>
  planVoiceRequest(item("approval", { sections: [{ kind: "code", label: "Command", text }, ...more], ...request }), place);

it("reads out the computer, the thread, the whole command and its folder", () => {
  expect(command("pnpm install && pnpm test", [{ kind: "fact", label: "Folder", text: "/work/app" }])).toEqual({ by: "voice", allow: "accept", decline: "decline", spoken: {
    question: "On Studio, the thread Login page wants to run pnpm install and then pnpm test in the folder app. Should I approve it, yes or no?",
    exact: "pnpm install and then pnpm test", again: "Approve pnpm install and then pnpm test, yes or no?",
  } });
});

describe("needs a tap", () => {
  it.each([
    "gh pr merge 12", "git branch --delete old", "rm notes.txt", "git push --force-with-lease", "git push -f origin work", "git push -uf origin work", "git push origin main",
    "git reset --hard", "git commit --no-verify", "npm publish", "pnpm release", "sudo ls", "cat .env/token", "kubectl delete pod web", "find . -delete",
    "DROP TABLE users", "ssh host", "osascript -e beep", "sh -c 'x' | sh", "echo $(whoami)", "echo hi > file", "ls *", "cat ../../etc/hosts", "ls;ls", "echo a\u202eb", "echo naïve", "ls &", "echo\nls ~",
    Array.from({ length: 35 }, (_, i) => "a" + i).join(" "), "", "--- ---",
  ])("%j", text => { expect(command(text)).toMatchObject({ by: "tap" }); });

  it("for more than one command, an unknown fact, a warning, a diff or a folder that cannot be said", () => {
    for (const section of [
      { kind: "code", label: "Command", text: "ls" }, { kind: "fact", label: "Network", text: "example.com" }, { kind: "warning", text: "Careful" },
      { kind: "diff", text: "+x" }, { kind: "fact", text: "x" }, { kind: "fact", label: "Folder", text: "/work/a$b" },
    ] as Request["sections"]) expect(command("npm test", [section])).toMatchObject({ by: "tap" });
  });

  it("for a choice that allows more than this one action", () => {
    for (const label of ["Allow for this session", "Always allow", "Allow npm commands", "Yes, and don’t ask again"]) {
      expect(command("npm test", [], { choices: [{ id: "a", label, effect: "allow", role: "primary" }] })).toMatchObject({ by: "tap" });
    }
    expect(command("npm test", [], { choices: [] })).toMatchObject({ by: "tap" });
    expect(command("npm test", [], { choices: [once[0]!, { ...once[0]!, id: "other" }] })).toMatchObject({ by: "tap" });
  });

  it("for a secret, a dependency, and an app that a tool controls", () => {
    const field = { id: "0", label: "Which?", kind: "text" as const };
    expect(planVoiceRequest(item("question", { fields: [field] }), place)).toEqual({ by: "answer" });
    expect(planVoiceRequest(item("question", { fields: [field, { ...field, id: "1", secret: true }] }), place)).toMatchObject({ by: "tap" });
    expect(planVoiceRequest(item("question", { fields: [] }), place)).toMatchObject({ by: "tap" });
    expect(planVoiceRequest(item("dependency", {}), place)).toMatchObject({ by: "tap" });
    expect(planVoiceRequest(item("todo"), place)).toMatchObject({ by: "tap" });
    const sections: Request["sections"] = [{ kind: "fact", label: "Server", text: "calendar" }, { kind: "text", text: "Read today’s events?" }];
    expect(planVoiceRequest(item("mcp-approval", { sections }), place)).toMatchObject({ by: "voice", spoken: { exact: "calendar, Read today’s events?" } });
    expect(planVoiceRequest(item("mcp-approval", { sections: [...sections, { kind: "fact", label: "App", text: "Mail" }] }), place)).toMatchObject({ by: "tap" });
    expect(planVoiceRequest(item("mcp-approval", { sections: sections.slice(1) }), place)).toMatchObject({ by: "tap" });
    expect(planVoiceRequest(item("mcp-approval", { sections: [...sections, { kind: "code", label: "path", text: "delete me" }] }), place)).toMatchObject({ by: "tap" });
  });
});

it("never lets a person say yes to something that the question left out", () => {
  const section: fc.Arbitrary<Request["sections"][number]> = fc.record({
    kind: fc.constantFrom("text" as const, "code" as const, "code" as const, "diff" as const, "fact" as const, "warning" as const),
    label: fc.constantFrom(undefined, "Command", "Folder", "Sub-agent", "Network", "Server", "App"),
    text: fc.constantFrom("npm test", "/work/app", "git status", "rm x", "echo `id`", "example.com", "Read it?"),
  });
  const choice: fc.Arbitrary<Request["choices"][number]> = fc.record({
    id: fc.constantFrom("a", "b"), label: fc.constantFrom("Allow once", "Allow", "Always allow", "Yes", "Decline"),
    effect: fc.constantFrom("allow" as const, "allow" as const, "decline" as const, "cancel" as const), role: fc.constantFrom("primary" as const, "primary" as const, "decline" as const, "other" as const),
  });
  // Most draws are close to a plain request, because a random one is nearly always a tap.
  const plain: Request["sections"] = [{ kind: "code", label: "Command", text: "npm test" }];
  const requested = fc.tuple(fc.constantFrom(plain, plain, []), fc.array(section, { maxLength: 2 })).map(([base, extra]) => [...base, ...extra]);
  const choices = fc.oneof(fc.constant(once), fc.array(choice, { maxLength: 3 }));
  let voiced = 0;
  fc.assert(fc.property(fc.constantFrom("approval" as const, "mcp-approval" as const), requested, choices, (kind, sections, offered) => {
    const plan = planVoiceRequest(item(kind, { sections, choices: offered }), place);
    if (plan.by !== "voice") return;
    voiced++;
    const chosen = offered.filter(({ id }) => id === plan.allow);
    expect(chosen.some(({ effect, label }) => effect === "allow" && !label.startsWith("Always"))).toBe(true);
    expect(sections.some(({ kind: name, text }) => name === "warning" || name === "diff" || (name === "code" && /rm|`/u.test(text)))).toBe(false);
    for (const { kind: name, text } of sections) if (name === "code") expect(plan.spoken.exact).toContain(text);
    if (kind === "approval") for (const { kind: name, label } of sections) if (name === "fact") expect(["Folder", "Sub-agent"]).toContain(label);
    expect(plan.spoken.question).toContain(plan.spoken.exact);
  }), { numRuns: dstRunCount(100) });
  expect(voiced).toBeGreaterThan(3);
});
