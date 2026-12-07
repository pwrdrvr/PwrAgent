import { cleanup, render } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import type {
  AppServerThreadMessageEntry,
  AppServerThreadMessageOrigin,
  AppServerThreadMessagePart,
} from "@pwragent/shared/contracts/normalized-app-server";
import { TranscriptMessage } from "../TranscriptMessage";

afterEach(cleanup);

// The rules, for every message shape the transcript draws:
// - a message shows its time exactly once;
// - a message you typed shows no visible label;
// - on your side (typed here or delivered from anywhere else), the time sits
//   first in the row under the bubble with rewind and copy, never in a
//   header or the text;
// - rewind and copy on your side never sit in a header, where they would set
//   its height;
// - a message from anywhere else keeps a visible provenance label;
// - an answer shows no visible "Assistant" label.

const createdAt = Date.parse("2026-12-02T09:24:00Z");

const origins: Record<string, AppServerThreadMessageOrigin | undefined> = {
  none: undefined,
  messaging: {
    kind: "messaging",
    messaging: {
      platform: "telegram",
      surface: { id: "dm-1", kind: "dm" },
      actor: { platformUserId: "42", displayName: "Harold" },
    },
  },
  agent: {
    kind: "agent",
    sourceThread: { backend: "codex", threadId: "lane-d", title: "Lane D" },
  },
  automation: { kind: "automation" },
  restart: { kind: "pwragent", systemReason: "app-restart" },
};

const texts = {
  empty: "",
  prose: "Ship it once CI is green.",
  table: "| Check | Result |\n| --- | --- |\n| lint | passed |\n\nBoth passed.",
  code: "```sh\npnpm lint\n```\n\nLint passed.",
};

type Shape = {
  role: "user" | "assistant";
  origin: keyof typeof origins;
  text: keyof typeof texts;
  images: number;
  timed: boolean;
  rewind: boolean;
};

const shape: fc.Arbitrary<Shape> = fc.record({
  role: fc.constantFrom("user" as const, "assistant" as const),
  origin: fc.constantFrom(...(Object.keys(origins) as (keyof typeof origins)[])),
  text: fc.constantFrom(...(Object.keys(texts) as (keyof typeof texts)[])),
  images: fc.integer({ min: 0, max: 2 }),
  timed: fc.boolean(),
  rewind: fc.boolean(),
});

function check(input: Shape) {
  const parts: AppServerThreadMessagePart[] = [
    ...(texts[input.text] ? [{ type: "text" as const, text: texts[input.text] }] : []),
    ...Array.from({ length: input.images }, (_, index) => ({
      type: "image" as const,
      url: `data:image/png;base64,${btoa(String(index))}`,
    })),
  ];
  const message: AppServerThreadMessageEntry = {
    type: "message",
    id: "m",
    role: input.role,
    text: texts[input.text],
    parts,
    ...(input.timed ? { createdAt } : {}),
    ...(origins[input.origin] ? { origin: origins[input.origin] } : {}),
  };
  const { container } = render(
    <TranscriptMessage
      parentThreadId="thread-1"
      parentThreadBackend="codex"
      skills={[]}
      desktopApi={{ copyText: vi.fn() }}
      onRewind={input.rewind ? vi.fn() : undefined}
      message={message}
    />,
  );
  try {
    const visibleRoles = [...container.querySelectorAll(".transcript-message__role")]
      .filter((role) => !role.classList.contains("transcript-message__role--hidden"))
      .map((role) => role.textContent);
    const times = container.querySelectorAll("time");
    const injected = input.origin !== "none";
    const yours = input.role === "user" && !injected;

    expect({ input, times: times.length }).toEqual({ input, times: input.timed ? 1 : 0 });
    if (yours) {
      expect({ input, visibleRoles }).toEqual({ input, visibleRoles: [] });
    }
    if (input.role === "user" && input.timed) {
      const time = times[0];
      expect({ input, timeLeadsRow: time?.parentElement?.matches(".transcript-message__controls") === true && time.previousElementSibling === null })
        .toEqual({ input, timeLeadsRow: true });
    }
    if (input.role === "user") {
      expect({ input, buttonsInHeader: container.querySelector(".transcript-message__header button") !== null })
        .toEqual({ input, buttonsInHeader: false });
    }
    if (input.role === "user" && injected) {
      expect({ input, labelled: visibleRoles.length > 0 }).toEqual({ input, labelled: true });
    }
    if (input.role === "assistant" && !injected) {
      expect({ input, visibleRoles }).toEqual({ input, visibleRoles: [] });
    }
  } finally {
    cleanup();
  }
}

// Shrunk against the first cut of this change: an empty message you typed
// took the no-segments path, which still drew the visible "User" header.
it.each([false, true])("draws no label for an empty message you typed (timed: %s)", (timed) => {
  check({ role: "user", origin: "none", text: "empty", images: 0, timed, rewind: false });
});

// Shrunk while building the clock-in-the-bubble layout: an empty answer took
// the no-segments path, which still drew the visible "Assistant" label.
it("draws no label for an empty answer", () => {
  check({ role: "assistant", origin: "none", text: "empty", images: 0, timed: false, rewind: false });
});

it("shows each message's time once, and labels only messages you did not type", () => {
  // A mounted tree per run, so CI keeps to five; raise it locally to search.
  fc.assert(fc.property(shape, check), { numRuns: 5 });
});
