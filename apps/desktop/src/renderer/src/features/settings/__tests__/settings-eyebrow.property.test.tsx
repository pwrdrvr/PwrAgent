import "@testing-library/jest-dom/vitest";
import { cleanup, render } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, expect, it } from "vitest";
import {
  SettingsPanelHead,
  SettingsSection,
  SettingsSectionGroup,
  SettingsSectionStack,
} from "../SettingsLayout";

// The promise: a card or group header never repeats an eyebrow that already
// labels it from above (the pane head, or the group the card sits in), and
// no header draws a chip that only says `default`. The model replays the
// renders a pane goes through: its head appearing, changing or leaving, and
// its cards and groups changing, on one mounted stack.

afterEach(() => {
  cleanup();
});

const EYEBROWS = ["General", "GENERAL", "Deprecated", "Git"] as const;
const CHIPS = ["default", "On", "config"] as const;

type Card = { eyebrow?: string; chip?: string };
type Item =
  | { kind: "card"; card: Card }
  | { kind: "group"; eyebrow?: string; chip?: string; cards: Card[] };
type Pane = { head?: string; items: Item[] };
type Scenario = Pane[];

const eyebrow = fc.option(fc.constantFrom(...EYEBROWS), { nil: undefined });
const chip = fc.option(fc.constantFrom(...CHIPS), { nil: undefined });
const card: fc.Arbitrary<Card> = fc.record({ eyebrow, chip });
const item: fc.Arbitrary<Item> = fc.oneof(
  fc.record({ kind: fc.constant("card" as const), card }),
  fc.record({
    kind: fc.constant("group" as const),
    eyebrow,
    chip,
    cards: fc.array(card, { minLength: 1, maxLength: 3 }),
  }),
);
const pane: fc.Arbitrary<Pane> = fc.record({
  head: eyebrow,
  items: fc.array(item, { minLength: 1, maxLength: 4 }),
});
const scenario: fc.Arbitrary<Scenario> = fc.array(pane, { minLength: 1, maxLength: 5 });

function renderPane(value: Pane) {
  return (
    <SettingsSectionStack paneId="eyebrow-model" aria-label="Model pane">
      {value.head ? <SettingsPanelHead eyebrow={value.head} title="Pane" /> : null}
      {value.items.map((entry, index) => entry.kind === "card" ? (
        <SettingsSection
          key={`card-${index}`}
          title={`Card ${index}`}
          eyebrow={entry.card.eyebrow}
          chip={entry.card.chip}
        >
          <p>Body</p>
        </SettingsSection>
      ) : (
        <SettingsSectionGroup
          key={`group-${index}`}
          groupId={`eyebrow-model-group-${index}`}
          title={`Group ${index}`}
          eyebrow={entry.eyebrow}
          chip={entry.chip}
        >
          {entry.cards.map((child, childIndex) => (
            <SettingsSection
              key={childIndex}
              title={`Group ${index} card ${childIndex}`}
              eyebrow={child.eyebrow}
              chip={child.chip}
            >
              <p>Body</p>
            </SettingsSection>
          ))}
        </SettingsSectionGroup>
      ))}
    </SettingsSectionStack>
  );
}

type Header = { eyebrow?: string; chip?: string };

function expectedHeader(value: Card, above: Array<string | undefined>): Header {
  const repeated = above.some((label) =>
    label !== undefined && label.toLowerCase() === value.eyebrow?.toLowerCase());
  return {
    eyebrow: repeated ? undefined : value.eyebrow,
    chip: value.chip === "default" ? undefined : value.chip,
  };
}

function expectedHeaders(value: Pane): Record<string, Header> {
  const headers: Record<string, Header> = {};
  value.items.forEach((entry, index) => {
    if (entry.kind === "card") {
      headers[`Card ${index}`] = expectedHeader(entry.card, [value.head]);
      return;
    }
    headers[`Group ${index}`] = expectedHeader(entry, [value.head]);
    entry.cards.forEach((child, childIndex) => {
      headers[`Group ${index} card ${childIndex}`] =
        expectedHeader(child, [value.head, entry.eyebrow]);
    });
  });
  return headers;
}

function renderedHeaders(container: HTMLElement): Record<string, Header> {
  const headers: Record<string, Header> = {};
  for (const header of container.querySelectorAll(".settings-panel__header")) {
    const title = header.querySelector("h2")?.textContent ?? "";
    const eyebrowText = header.querySelector(".eyebrow")?.textContent ?? undefined;
    const chipText = header.querySelector(".settings-card__chip")?.textContent ?? undefined;
    headers[title] = { eyebrow: eyebrowText, chip: chipText };
  }
  return headers;
}

function replay(panes: Scenario) {
  const view = render(renderPane(panes[0]!));
  try {
    for (const [step, value] of panes.entries()) {
      if (step > 0) view.rerender(renderPane(value));
      expect({ step, headers: renderedHeaders(view.container) })
        .toEqual({ step, headers: expectedHeaders(value) });
    }
  } finally {
    view.unmount();
  }
}

// Experimental's "Soon to be removed" group is DEPRECATED and so is the
// Token Miser (Legacy) card inside it: the card repeated the group's eyebrow.
it("drops a card eyebrow that repeats its group's", () => replay([
  {
    head: "Git",
    items: [{ kind: "group", eyebrow: "Deprecated", cards: [{ eyebrow: "Deprecated" }] }],
  },
]));

// A card inside a group still sits under the pane head; the group's nested
// stack started with no pane eyebrow, so the card kept "GENERAL".
it("drops a grouped card eyebrow that repeats the pane head", () => replay([
  { head: "General", items: [{ kind: "group", cards: [{ eyebrow: "General" }] }] },
]));

// The group header drew a `default` chip that a card header hides.
it("hides a group chip that only says default", () => replay([
  { items: [{ kind: "group", chip: "default", cards: [{}] }] },
]));

// The head leaves and comes back with another label on the same stack.
it("follows the pane head as it changes", () => replay([
  { head: "General", items: [{ kind: "card", card: { eyebrow: "General" } }] },
  { items: [{ kind: "card", card: { eyebrow: "General" } }] },
  { head: "Git", items: [{ kind: "card", card: { eyebrow: "General" } }] },
]));

it("never repeats an eyebrow from above or draws a default chip", () => {
  fc.assert(fc.property(scenario, (panes) => {
    cleanup();
    replay(panes);
    // It renders through Testing Library, so CI keeps it at the heavy-fixture
    // budget. Its wider search (2,000 runs) ran locally when the three cases
    // above were found; raise this by hand to search again.
  }), { numRuns: 5 });
});
