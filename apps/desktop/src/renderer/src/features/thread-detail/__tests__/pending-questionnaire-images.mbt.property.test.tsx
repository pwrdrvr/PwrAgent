import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import fc from "fast-check";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { PendingQuestionnaire } from "../PendingQuestionnaire";
import type { PendingQuestionnaireState } from "@pwragent/shared/questionnaire";

// Image preparation finishes when the test says so, in any order, so the
// replay can land a screenshot after navigation, a re-render, or a new
// request. GIFs skip canvas normalization and go straight to this read.
const reads = new Map<string, { resolve: (url: string) => void; reject: (error: Error) => void }>();
vi.mock("../../composer/composer-image-files", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../composer/composer-image-files")>();
  return {
    ...actual,
    readFileAsImageDataUrl: (file: File) =>
      new Promise<string>((resolve, reject) => {
        reads.set(file.name, { resolve, reject });
      }),
  };
});

afterEach(() => {
  cleanup();
  reads.clear();
});

type Command =
  | { kind: "paste" }
  | { kind: "resolve"; pick: number }
  // Two reads finish in one task, before React renders either result.
  | { kind: "resolveTwo"; pick: number }
  | { kind: "fail"; pick: number }
  | { kind: "type"; text: string }
  | { kind: "next" }
  | { kind: "back" }
  | { kind: "remove" }
  | { kind: "option" }
  | { kind: "enter" }
  | { kind: "replace" };

const command: fc.Arbitrary<Command> = fc.oneof(
  { arbitrary: fc.constant({ kind: "paste" as const }), weight: 3 },
  { arbitrary: fc.record({ kind: fc.constant("resolve" as const), pick: fc.nat() }), weight: 3 },
  fc.record({ kind: fc.constant("resolveTwo" as const), pick: fc.nat() }),
  fc.record({ kind: fc.constant("fail" as const), pick: fc.nat() }),
  fc.record({ kind: fc.constant("type" as const), text: fc.constantFrom("", "See it", "Two\nlines") }),
  fc.constant({ kind: "next" as const }),
  fc.constant({ kind: "back" as const }),
  fc.constant({ kind: "remove" as const }),
  fc.constant({ kind: "option" as const }),
  fc.constant({ kind: "enter" as const }),
  fc.constant({ kind: "replace" as const }),
);

function questionnaire(requestId: string): PendingQuestionnaireState {
  return {
    method: "item/tool/requestUserInput",
    requestId,
    threadId: "thread-1",
    currentIndex: 0,
    phase: "answering",
    answers: [null, null],
    questions: [
      { id: "first", header: "", question: "What broke?", options: [], allowFreeform: true, secret: false },
      {
        id: "last",
        header: "",
        question: "Which fix?",
        options: [{ key: "A", label: "Wrap", description: "", recommended: false }],
        allowFreeform: true,
        secret: false,
      },
    ],
  };
}

type Pending = { name: string; requestId: string; questionId: string };

type Store = {
  current: PendingQuestionnaireState;
  replace?: (state: PendingQuestionnaireState) => void;
};

/**
 * The thread's session store as React state, as useThreadSessionState holds
 * it: a change for a request that is no longer current is dropped, and
 * onChange replaces the whole state the card handed over.
 */
function Host(props: { store: Store; onSubmit: (state: PendingQuestionnaireState) => void }) {
  const [state, setState] = useState(props.store.current);
  props.store.current = state;
  props.store.replace = setState;
  return (
    <PendingQuestionnaire
      key={state.requestId}
      state={state}
      onChange={(next) => setState((current) => current.requestId === next.requestId ? next : current)}
      onUpdate={(requestId, updater) =>
        setState((current) => current.requestId === requestId ? updater(current) : current)}
      onSubmit={props.onSubmit}
    />
  );
}

async function replay(commands: Command[]): Promise<void> {
  const store: Store = { current: questionnaire("request-0") };
  const submitted: Array<{ state: PendingQuestionnaireState; inFlight: number; expected: string[] }> = [];
  // Model: the screenshots each question of the current request must hold.
  let expected = new Map<string, string[]>();
  const pending: Pending[] = [];
  let pasted = 0;
  let requests = 0;

  const flatten = (map: Map<string, string[]>) =>
    [...map.entries()].flatMap(([questionId, names]) => names.map((name) => `${questionId}:${name}`)).sort();
  const held = () =>
    (store.current.images ?? []).map((image) => `${image.questionId}:${image.name}`).sort();
  render(
    <Host
      store={store}
      onSubmit={(state) => {
        const inFlight = pending.filter((entry) => entry.requestId === state.requestId).length;
        submitted.push({ state, inFlight, expected: flatten(expected) });
      }}
    />,
  );
  const userAction = async (action: () => void) => {
    await act(async () => action());
  };
  const textbox = () => screen.getByRole("textbox", { name: "Other answer" });
  // Settle reads in one act: React renders only after all of them.
  const settle = (indexes: number[], outcome: "resolve" | "reject") =>
    act(async () => {
      const entries = indexes
        .sort((a, b) => b - a)
        .map((index) => pending.splice(index, 1)[0]!)
        .reverse();
      for (const entry of entries) {
        const read = reads.get(entry.name);
        if (outcome === "resolve") {
          read?.resolve(`data:image/gif;base64,R0lGODlh`);
          if (entry.requestId === store.current.requestId) {
            const names = expected.get(entry.questionId) ?? [];
            expected.set(entry.questionId, [...names, entry.name]);
          }
        } else {
          read?.reject(new Error("unreadable"));
        }
      }
      for (let tick = 0; tick < 10; tick += 1) await Promise.resolve();
    });

  for (const [step, cmd] of commands.entries()) {
    const label = `${step}: ${JSON.stringify(cmd)}`;
    const shown = store.current.questions[store.current.currentIndex]!;
    switch (cmd.kind) {
      case "paste": {
        // Stay under the limit: this property is about where screenshots
        // land, not which ones the limit refuses.
        const requestTotal = held().length
          + pending.filter((entry) => entry.requestId === store.current.requestId).length;
        if (requestTotal >= 6) continue;
        pasted += 1;
        const name = `shot-${pasted}.gif`;
        const file = new File([new Uint8Array([71, 73, 70])], name, { type: "image/gif" });
        await userAction(() => {
          fireEvent.paste(textbox(), {
            clipboardData: { files: [file], items: [], types: ["Files"], getData: () => "" },
          });
        });
        pending.push({ name, requestId: store.current.requestId, questionId: shown.id });
        break;
      }
      case "resolve":
      case "fail":
        if (pending.length === 0) continue;
        await settle([cmd.pick % pending.length], cmd.kind === "resolve" ? "resolve" : "reject");
        break;
      case "resolveTwo": {
        if (pending.length < 2) continue;
        const first = cmd.pick % pending.length;
        await settle([first, (first + 1) % pending.length], "resolve");
        break;
      }
      case "type":
        await userAction(() => fireEvent.change(textbox(), { target: { value: cmd.text } }));
        break;
      case "next":
      case "back": {
        const button = screen.queryByRole("button", { name: cmd.kind === "next" ? "Next" : "Back" });
        if (!button || button.hasAttribute("disabled")) continue;
        await userAction(() => fireEvent.click(button));
        break;
      }
      case "remove": {
        const button = screen.queryAllByRole("button", { name: /^Remove shot-/ })[0];
        if (!button) continue;
        const name = button.getAttribute("aria-label")!.replace(/^Remove /, "");
        await userAction(() => fireEvent.click(button));
        expected.set(shown.id, (expected.get(shown.id) ?? []).filter((candidate) => candidate !== name));
        break;
      }
      case "option": {
        const button = screen.queryByRole("button", { name: /Wrap/ });
        if (!button || button.hasAttribute("disabled")) continue;
        await userAction(() => fireEvent.click(button));
        break;
      }
      case "enter":
        await userAction(() => fireEvent.keyDown(textbox(), { key: "Enter" }));
        break;
      case "replace":
        requests += 1;
        expected = new Map();
        await act(async () => store.replace?.(questionnaire(`request-${requests}`)));
        break;
    }

    // Every screenshot that finished preparing sits on the question it was
    // pasted into, until the operator removes it; a failed or replaced one
    // is nowhere.
    expect({ label, held: held() }).toEqual({ label, held: flatten(expected) });
  }

  // Each answer sent carried every screenshot of its request, and none was
  // still preparing.
  for (const [index, entry] of submitted.entries()) {
    expect({ submit: index, inFlight: entry.inFlight }).toEqual({ submit: index, inFlight: 0 });
    expect({
      submit: index,
      images: (entry.state.images ?? []).map((image) => `${image.questionId}:${image.name}`).sort(),
    }).toEqual({ submit: index, images: entry.expected });
  }
}

it("keeps both screenshots when two finish before the card re-renders", async () => {
  // Caught a whole-state write from the last render dropping the first.
  await replay([{ kind: "paste" }, { kind: "paste" }, { kind: "resolveTwo", pick: 0 }]);
});

it("waits for a preparing screenshot before a last-question choice sends", async () => {
  // Caught a choice on the last question sending the answer while its
  // screenshot was still preparing, so the agent never got it.
  await replay([{ kind: "next" }, { kind: "type", text: "See it" }, { kind: "back" }, { kind: "type", text: "See it" },
    { kind: "next" }, { kind: "paste" }, { kind: "option" }, { kind: "resolve", pick: 0 }, { kind: "option" }]);
});

it("places every screenshot on the question it was pasted into (model)", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(command, { minLength: 4, maxLength: 24, size: "max" }), async (commands) => {
      cleanup();
      reads.clear();
      await replay(commands);
    }),
    { numRuns: 5 },
  );
});
