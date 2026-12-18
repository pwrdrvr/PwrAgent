import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ComposerDraftSnapshotRecord } from "@pwragent/shared/contracts/composer-drafts";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { SavedPrompt } from "@pwragent/shared/saved-prompts";
import { Composer } from "../Composer";

/**
 * Model test for `{{field}}` sessions in the real composer. The promise:
 * Tab and Shift+Tab select a picked saved prompt's fields, one at a time,
 * and keep their usual meaning once no field is left that way; picking
 * anything else, or sending, ends the session, so a later draft (a recent
 * message with literal braces included) never inherits it.
 *
 * Scope: the operator's own typing replaces whole fields (`fill`) or moves
 * the caret; typing new braces by hand is not generated, because whether
 * those are fields is not part of the promise.
 */

const FIELDS = "Compare {{branch}} with {{base}} and {{scope}}.";
const PLAIN = "Summarize the open review.";
const RECENT = "Render {{user}} in the card.";

const THREAD: NavigationThreadSummary = {
  id: "thread-1",
  title: "Fields",
  titleSource: "explicit",
  source: "codex",
  executionMode: "default",
  linkedDirectories: [{ id: "repo", label: "repo", path: "/repo", kind: "local" }],
  inbox: { inInbox: false },
};

function prompt(name: string, body: string): SavedPrompt {
  return { id: `personal:/prompts/${name}.md`, name, body, source: "personal", filePath: `/prompts/${name}.md` };
}

const SENT: ComposerDraftSnapshotRecord = {
  scopeKey: "thread:codex:thread-1",
  scopeKind: "thread",
  backend: "codex",
  threadId: "thread-1",
  text: RECENT,
  skillTokens: [],
  imageAttachments: [],
  status: "sent",
  createdAt: 1,
  updatedAt: Date.now(),
  contentHash: "h",
  charCount: RECENT.length,
};

type Command =
  | { kind: "pick"; what: "fields" | "plain" | "recent" }
  | { kind: "tab"; back: boolean }
  | { kind: "fill"; value: string }
  | { kind: "caret"; at: number }
  | { kind: "send" };

/** The oracle's own field scan: `{{`, a brace-free one-line name, `}}`. */
function fields(text: string): { start: number; end: number }[] {
  const found: { start: number; end: number }[] = [];
  let from = 0;
  for (;;) {
    const open = text.indexOf("{{", from);
    if (open < 0) return found;
    const close = text.indexOf("}}", open + 2);
    if (close < 0) return found;
    const inner = text.slice(open + 2, close);
    if (!inner.includes("{") && !inner.includes("\n") && inner.trim()) {
      found.push({ start: open, end: close + 2 });
      from = close + 2;
    } else {
      from = open + 1;
    }
  }
}

async function replay(commands: Command[]): Promise<void> {
  const startTurn = vi.fn(async () => ({ backend: "codex" as const, threadId: "thread-1", turnId: "turn" }));
  render(
    <Composer
      desktopApi={{
        onAgentEvent: () => () => undefined,
        startTurn,
        listSavedPrompts: async () => ({ prompts: [prompt("fields", FIELDS), prompt("plain", PLAIN)] }),
        listSentComposerDrafts: async () => ({ drafts: [SENT] }),
      }}
      disabled={false}
      skills={[]}
      thread={THREAD}
    />,
  );
  const reply = screen.getByLabelText("Reply") as HTMLTextAreaElement;
  // The model: the draft, the selection, and whether a session is live.
  let text = "";
  let selection = { start: 0, end: 0 };
  let session = false;

  const press = async (init: KeyboardEventInit) => {
    let claimed = false;
    await act(async () => {
      claimed = !fireEvent.keyDown(reply, init);
    });
    return claimed;
  };
  const setDraft = async (value: string) => {
    await act(async () => {
      fireEvent.change(reply, { target: { value } });
    });
  };

  try {
    for (const [step, cmd] of commands.entries()) {
      if (cmd.kind === "pick") {
        // Typed afresh, as the operator would: one whole-value change equal
        // to the draft before the last insert reads as that insert's stale
        // echo and is dropped by design.
        await setDraft("");
        if (cmd.what === "recent") {
          await setDraft("/");
          await waitFor(() => expect(screen.getByRole("tab", { name: /Recent/ })).toHaveTextContent("Recent1"));
          await press({ key: "ArrowRight" });
          await press({ key: "ArrowRight" });
        } else {
          await setDraft(`/${cmd.what}`);
          await waitFor(() => expect(screen.getByRole("option", { name: new RegExp(`/${cmd.what}`) })).toBeInTheDocument());
        }
        await press({ key: "Enter" });
        text = cmd.what === "fields" ? FIELDS : cmd.what === "plain" ? PLAIN : RECENT;
        session = cmd.what === "fields";
        const first = session ? fields(text)[0]! : { start: text.length, end: text.length };
        selection = { start: first.start, end: first.end };
        await waitFor(() => expect({ step, value: reply.value, start: reply.selectionStart, end: reply.selectionEnd })
          .toEqual({ step, value: text, start: selection.start, end: selection.end }));
      } else if (cmd.kind === "tab") {
        const ahead = cmd.back
          ? fields(text).filter((field) => field.end <= selection.start).at(-1)
          : fields(text).find((field) => field.start >= selection.end);
        const expectClaim = session && ahead !== undefined;
        reply.setSelectionRange(selection.start, selection.end);
        const claimed = await press({ key: "Tab", shiftKey: cmd.back });
        expect({ step, cmd, claimed }).toEqual({ step, cmd, claimed: expectClaim });
        if (expectClaim) {
          selection = { start: ahead!.start, end: ahead!.end };
          expect({ step, start: reply.selectionStart, end: reply.selectionEnd })
            .toEqual({ step, start: selection.start, end: selection.end });
        } else {
          session = false;
        }
      } else if (cmd.kind === "fill") {
        if (!text) continue;
        text = `${text.slice(0, selection.start)}${cmd.value}${text.slice(selection.end)}`;
        const caret = selection.start + cmd.value.length;
        await setDraft(text);
        reply.setSelectionRange(caret, caret);
        selection = { start: caret, end: caret };
        if (!text.includes("{{")) session = false;
      } else if (cmd.kind === "caret") {
        const at = Math.min(cmd.at, text.length);
        reply.setSelectionRange(at, at);
        selection = { start: at, end: at };
      } else {
        if (!text.trim()) continue;
        await press({ key: "Enter" });
        await waitFor(() => expect(reply.value).toBe(""));
        text = "";
        selection = { start: 0, end: 0 };
        session = false;
      }
    }
  } finally {
    cleanup();
  }
}

describe("{{field}} sessions in the composer", () => {
  afterEach(() => {
    cleanup();
  });

  // The generated model (fc.array(command) through replay) runs locally;
  // mounting the composer per run is too heavy for CI. These are its cases.

  it("steps through every field in order, then lets Tab go, and ends at send", () => replay([
    { kind: "pick", what: "fields" },
    { kind: "fill", value: "main" },
    { kind: "tab", back: false },
    { kind: "fill", value: "x" },
    { kind: "tab", back: false },
    { kind: "fill", value: "" },
    { kind: "tab", back: false },
    { kind: "send" },
    { kind: "tab", back: true },
  ]));

  it("finishes the fields when Shift+Tab finds none before the selection", () => replay([
    { kind: "pick", what: "fields" },
    { kind: "tab", back: true },
    { kind: "tab", back: false },
  ]));

  // Recent rows reuse the saved-prompt insert path; before the fix a recent
  // message's literal braces started a field session of their own.
  it("treats a recent message's braces as text", () => replay([
    { kind: "pick", what: "fields" },
    { kind: "pick", what: "recent" },
    { kind: "tab", back: true },
    { kind: "caret", at: 0 },
    { kind: "tab", back: false },
  ]));
});
