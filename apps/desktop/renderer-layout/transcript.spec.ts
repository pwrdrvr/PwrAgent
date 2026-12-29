import { expect, test, type Locator, type Page } from "@playwright/test";
import fc from "fast-check";
import type { AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import type { TranscriptUpdate } from "./transcript-fixture";
import { runAxeAudit } from "./axe-audit";

const BUNDLED_TRANSCRIPT_FONTS = [
  '400 13px "Geist Sans"',
  '500 13px "Geist Sans"',
  '600 13px "Geist Sans"',
  '700 13px "Geist Sans"',
  '800 13px "Geist Sans"',
  '400 12px "Geist Mono"',
  '500 12px "Geist Mono"',
  '600 12px "Geist Mono"',
  '700 12px "Geist Mono"',
] as const;

async function open(page: Page, options: { settleFonts?: boolean } = {}) {
  await page.goto("/transcript.html");
  await page.waitForFunction(() => Boolean(window.transcriptLayout));
  if (options.settleFonts !== false) {
    // Load the bundled transcript faces before rendering so lazy font swaps
    // cannot reflow rows between `before` and `after` measurements under CI load.
    await page.evaluate(async (fonts) => {
      await Promise.all(fonts.map((font) => document.fonts.load(font)));
      await document.fonts.ready;
    }, BUNDLED_TRANSCRIPT_FONTS);
  }
}

type ReadingPosition = "gallery" | "near-tail" | "top";

async function sample(page: Page, position: ReadingPosition, kind?: TranscriptUpdate) {
  return page.evaluate(async ({ position, kind }) => {
    const scroller = document.querySelector<HTMLElement>(".transcript-list__items")!;
    const sample = () => {
      const image = document.querySelector(`img[alt="Dashboard ${position === "top" ? 0 : 8}"]`)!;
      const rect = image.getBoundingClientRect();
      return {
        top: rect.top - scroller.getBoundingClientRect().top,
        left: rect.left,
        bottomDistance: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight,
        clickable: document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2) === image,
      };
    };
    let settled = !kind;
    const updated = kind && window.transcriptLayout.update(kind).finally(() => { settled = true; });
    async function sampleFrames() {
      const frames = [];
      let settledFrames = 0;
      while (settledFrames < 3) {
        frames.push(await new Promise<ReturnType<typeof sample>>((resolve) => {
          // ResizeObserver runs after RAF, before paint. Sample after the
          // rendering step so its corrections have a chance to take effect.
          const channel = new MessageChannel();
          channel.port1.onmessage = () => {
            channel.port1.close();
            channel.port2.close();
            resolve(sample());
          };
          requestAnimationFrame(() => channel.port2.postMessage(null));
        }));
        if (settled) settledFrames += 1;
      }
      return frames;
    }
    const [frames] = await Promise.all([sampleFrames(), updated]);
    return frames;
  }, { position, kind });
}

function positionReader(list: Locator, position: ReadingPosition) {
  return list.evaluate((scroller, position) => {
    scroller.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -1 }));
    const end = scroller.scrollHeight - scroller.clientHeight;
    if (position === "gallery") {
      const image = scroller.querySelector('img[alt="Dashboard 8"]')!;
      scroller.scrollTop += image.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 32;
    } else {
      scroller.scrollTop = position === "near-tail" ? end - 38 : 0;
    }
    scroller.dispatchEvent(new Event("scroll"));
    return end - scroller.scrollTop;
  }, position);
}

async function park(page: Page, position: ReadingPosition) {
  const pane = page.locator(".transcript-panel");
  // Keep the full gallery in view while its lazy images acquire their
  // intrinsic sizes. Bottom-follow during a resize can undo an individual
  // scrollIntoView before IntersectionObserver has even seen the tile.
  const originalHeight = await pane.evaluate((element) => {
    const height = element.style.height;
    element.style.height = "100vh";
    return height;
  });
  const list = pane.locator(".transcript-list__items");
  const images = list.locator("img");
  await expect(images).toHaveCount(12);
  await expect.poll(() => images.evaluateAll((elements: HTMLImageElement[]) =>
    elements.filter((image) => image.complete && image.naturalWidth > 0).length
  )).toBe(12);
  await pane.evaluate((element, height) => { element.style.height = height; }, originalHeight);
  await positionReader(list, position);
  return (await sample(page, position)).at(-1)!;
}

async function replay(
  page: Page,
  identified: boolean,
  position: ReadingPosition,
  updates: readonly TranscriptUpdate[],
) {
  await page.evaluate((hasId) => window.transcriptLayout.reset(hasId), identified);
  const before = await park(page, position);
  expect(before.clickable).toBe(true);
  // Background updates can move the scroll offset to compensate for inserted
  // content. The image itself must stay in place and under the pointer.
  for (const update of updates) {
    const frames = await sample(page, position, update);
    const context = JSON.stringify({ update, before, frames });
    for (const frame of frames) {
      expect(Math.abs(frame.top - before.top), context).toBeLessThan(1);
      expect(Math.abs(frame.left - before.left), context).toBeLessThan(1);
      expect(frame.clickable, context).toBe(true);
    }
  }
}

for (const [name, updates, identified, position] of [
  ["keeps the screenshot still when work finishes and usage arrives", ["finish", "pricing"], true, "near-tail"],
  ["keeps the screenshot still when late work changes its gallery group", ["regroup"], true, "gallery"],
  ["keeps the screenshot still while anonymous transcripts update", ["tools"], false, "gallery"],
  ["keeps the screenshot still through history, usage and image updates",
    ["loading", "saved-viewport", "prepend", "pricing", "tools", "usage", "image"], true, "gallery"],
  ["keeps the screenshot still when history lands at the top alongside a new reply",
    ["prepend-and-append"], true, "top"],
] as const) {
  test(name, async ({ page }) => {
    await open(page);
    await replay(page, identified, position, updates);
  });
}

test("End resumes following when a pane resize already reached the bottom", async ({ page }) => {
  await open(page);
  await page.evaluate(() => window.transcriptLayout.reset(true, "navigation"));

  const list = page.locator(".transcript-list__items");
  const bottomDistance = () => list.evaluate((element) =>
    element.scrollHeight - element.clientHeight - element.scrollTop);
  expect(await positionReader(list, "near-tail")).toBe(38);
  await list.evaluate((element) => {
    const panel = element.closest<HTMLElement>(".transcript-panel")!;
    panel.style.height = `${panel.clientHeight + 80}px`;
  });
  // Resize can reach the bottom, but only End expresses the intent to follow.
  await expect.poll(bottomDistance).toBeLessThanOrEqual(1);
  await list.press("End");
  await page.evaluate(() => window.transcriptLayout.appendReply());
  await expect.poll(bottomDistance).toBeLessThanOrEqual(1);
});

test("keeps focus on the first of two replayed work disclosures after an append", async ({ page }) => {
  await open(page);
  await page.evaluate(() => window.transcriptLayout.reset(true, "replay"));
  const disclosures = page.locator(".transcript-work-phase-group__toggle");
  await expect(disclosures).toHaveCount(2);
  const first = disclosures.first();
  await first.focus();
  await expect(first).toBeFocused();

  await page.evaluate(() => window.transcriptLayout.appendReply());

  await expect(disclosures).toHaveCount(2);
  await expect(first).toBeFocused();
});

test("renders collapsible bounded ACP reasoning blocks alongside split interject responses", async ({ page }) => {
  await open(page);
  await page.evaluate(() => {
    const turn = { id: "turn-grok-1", status: "completed" as const, startedAt: 1_000, completedAt: 10_000, durationMs: 9_000 };
    const longReasoning = Array.from(
      { length: 24 },
      (_, index) => `Step ${index + 1}: Inspecting build progress toast rows and spinner glyphs in the screenshot.`,
    ).join("\n\n");
    window.transcriptLayout.renderEntries([
      { type: "message", id: "user:1", role: "user", text: "What's in this image?", turn, createdAt: 1_000 },
      {
        type: "reasoning",
        id: "reasoning:turn-grok-1:0",
        status: "completed",
        createdAt: 1_100,
        completedAt: 3_500,
        durationMs: 2_400,
        summary: [],
        content: [longReasoning],
        turn,
      },
      { type: "message", id: "user:1:steer", role: "user", text: "Does it have any spinners in it?", turn, createdAt: 2_000 },
      {
        type: "message",
        id: "assistant:turn-grok-1:0",
        role: "assistant",
        phase: "final",
        text: "A dark toast panel with two in-progress builds, including fragments like “hecks run with and”.",
        turn,
        createdAt: 3_600,
      },
      {
        type: "reasoning",
        id: "reasoning:turn-grok-1:1",
        status: "completed",
        createdAt: 6_000,
        completedAt: 7_200,
        durationMs: 1_200,
        summary: [],
        content: ["Checking whether the image contains any spinners."],
        turn,
      },
      {
        type: "message",
        id: "assistant:turn-grok-1:1",
        role: "assistant",
        phase: "final",
        text: "Yes. Each of the two build rows has a small orange circular spinner on the left.",
        turn,
        createdAt: 7_300,
      },
    ], { height: 640 });
  });

  const assistantBubbles = page.locator("article.transcript-message--assistant");
  await expect(assistantBubbles).toHaveCount(2);
  await expect(assistantBubbles.nth(0)).toContainText("hecks run with and");
  await expect(assistantBubbles.nth(1)).toContainText("orange circular spinner");
  const toggles = page.locator(".transcript-reasoning__toggle");
  await expect(toggles).toHaveCount(2);
  await toggles.first().click();

  const body = page.locator(".transcript-reasoning__body").first();
  await expect(body).toBeVisible();
  const box = await body.boundingBox();
  expect(box?.height ?? 0).toBeLessThanOrEqual(282);
  const scrollable = await body.evaluate((element) => element.scrollHeight > element.clientHeight);
  expect(scrollable).toBe(true);
});

test("keeps transcript geometry stable across empty reasoning and unifies live streaming thoughts into the pending bar", async ({ page }) => {
  await open(page);
  await page.evaluate(() => {
    const turn = { id: "turn-live-thinking", status: "in_progress" as const, startedAt: 1_000 };
    window.transcriptLayout.renderEntries([
      { type: "message", id: "user-1", role: "user", text: "Check disk usage", turn, createdAt: 1_000 },
      {
        type: "activity",
        id: "tool-1",
        summary: "Used 9 tools",
        status: "completed",
        details: [{ id: "d-1", kind: "command", label: "du -sh *" }],
        turn,
        createdAt: 2_000,
      },
    ], {
      height: 520,
      activeTurnId: turn.id,
      activeTurnStartedAt: 1_000,
      pendingStatusText: "Thinking",
    });
  });

  const toolRow = page.locator(".transcript-activity").first();
  const pendingRow = page.locator(".transcript-list__pending");
  await expect(pendingRow).toHaveCount(1);
  const toolBoxBefore = await toolRow.boundingBox();
  const pendingBoxBefore = await pendingRow.boundingBox();
  expect(toolBoxBefore).not.toBeNull();
  expect(pendingBoxBefore).not.toBeNull();

  // Appending an empty in-progress reasoning entry (encrypted-only Codex reasoning)
  // must not render a "Thinking…" row or shift either the tool row or pending bar.
  await page.evaluate(() => {
    const turn = { id: "turn-live-thinking", status: "in_progress" as const, startedAt: 1_000 };
    window.transcriptLayout.appendEntry({
      type: "reasoning",
      id: "rs-empty-live",
      status: "in_progress",
      summary: [],
      content: [],
      turn,
      createdAt: 3_000,
    });
  });

  await expect(page.locator(".transcript-reasoning")).toHaveCount(0);
  const toolBoxEmpty = await toolRow.boundingBox();
  const pendingBoxEmpty = await pendingRow.boundingBox();
  expect(toolBoxEmpty?.y).toBe(toolBoxBefore?.y);
  expect(pendingBoxEmpty?.y).toBe(pendingBoxBefore?.y);
  expect(pendingBoxEmpty?.height).toBe(pendingBoxBefore?.height);

  // Streaming real reasoning text unifies into the same pending header (one
  // Thinking row) with the bounded live box directly underneath.
  await page.evaluate(() => {
    const turn = { id: "turn-live-thinking", status: "in_progress" as const, startedAt: 1_000 };
    window.transcriptLayout.appendEntry({
      type: "reasoning",
      id: "rs-stream-live",
      status: "in_progress",
      summary: ["Comparing APFS snapshot sizes across worktrees."],
      content: [],
      turn,
      createdAt: 4_000,
    });
  });

  await expect(page.locator(".transcript-reasoning")).toHaveCount(1);
  await expect(pendingRow).toHaveCount(1);
  await expect(page.getByText("Thinking…")).toHaveCount(0);
  const liveBox = page.locator(".transcript-reasoning__live");
  await expect(liveBox).toBeVisible();
  const pendingBoxLive = await pendingRow.boundingBox();
  const liveBoxRect = await liveBox.boundingBox();
  expect(Math.abs((pendingBoxLive?.height ?? 0) - (pendingBoxBefore?.height ?? 0))).toBeLessThanOrEqual(4);
  expect((liveBoxRect?.y ?? 0)).toBeGreaterThanOrEqual((pendingBoxLive?.y ?? 0) + (pendingBoxLive?.height ?? 0) - 1);
});

// Draws a real PNG in the page, so decode, alpha probing, and aspect
// classification run exactly as they do in the app.
function installImageFactory() {
  return `
    window.__makePng = (width, height, transparent) => {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      if (!transparent) {
        ctx.fillStyle = "#182230";
        ctx.fillRect(0, 0, width, height);
      }
      ctx.fillStyle = "#ff8a1f";
      ctx.fillRect(Math.floor(width / 4), Math.floor(height / 4), Math.max(1, Math.floor(width / 2)), Math.max(1, Math.floor(height / 2)));
      return canvas.toDataURL("image/png");
    };
  `;
}

declare global {
  interface Window {
    __makePng: (width: number, height: number, transparent: boolean) => string;
  }
}

test("decodes portrait, landscape, tall strips, and mosaics into their reserved height with frames that hug the image", async ({ page }) => {
  // Keep every lazy image within the viewport while measuring this fixture.
  const height = 2400;
  await page.setViewportSize({ ...page.viewportSize()!, height });
  await page.addInitScript(installImageFactory());
  await open(page);
  const beforeContentHeight = await page.evaluate((height) => {
    const iphone = window.__makePng(1179, 2556, false);
    const desktop = window.__makePng(1200, 800, false);
    const ultraTall = window.__makePng(100, 9000, false);
    window.transcriptLayout.renderEntries([
      {
        type: "message",
        id: "user-single",
        role: "user",
        text: "Single detached screenshot",
        parts: [
          { type: "text", text: "Single detached screenshot" },
          { type: "image", url: desktop, alt: "Single normal" },
        ],
      },
      {
        // The 1.6.0-prerelease.2 regression: a handoff's iPhone capture.
        type: "message",
        id: "handoff-iphone",
        role: "user",
        text: "Handoff: the list clips its last row.",
        origin: {
          kind: "agent",
          sourceThread: { backend: "codex", threadId: "source", title: "Polish the iOS list" },
        },
        parts: [
          { type: "text", text: "Handoff: the list clips its last row." },
          { type: "image", url: iphone, alt: "Handoff iPhone" },
        ],
      },
      {
        type: "message",
        id: "user-five",
        role: "user",
        text: "Five grid captures",
        parts: [
          { type: "text", text: "Five grid captures" },
          ...[1, 2, 3, 4, 5].map((index) => ({
            type: "image" as const,
            url: index === 2 ? iphone : desktop,
            alt: `Grid ${index}`,
          })),
        ],
      },
      {
        type: "message",
        id: "assistant-tall",
        role: "assistant",
        text: "",
        parts: [{ type: "image", url: ultraTall, alt: "Ultra tall strip" }],
      },
      { type: "message", id: "anchor-tail", role: "assistant", text: "Tail anchor message" },
    ], { height });

    return document.querySelector(".transcript-list__content")!.getBoundingClientRect().height;
  }, height);

  const content = page.locator(".transcript-list__content");
  const tile = (alt: string) => content.getByRole("button").filter({
    has: page.getByAltText(alt, { exact: true }),
  });
  await expect.poll(() => content.locator("img").evaluateAll((images: HTMLImageElement[]) =>
    images.filter((image) => image.complete && image.naturalWidth > 0).length,
  )).toBe(8);
  await expect(tile("Handoff iPhone")).toHaveAttribute("data-image-state", "loaded");
  await expect(tile("Ultra tall strip")).toHaveAttribute("data-aspect-class", "ultra-tall");

  const result = await content.evaluate((content) => {
    const rect = (element: Element) => {
      const { left, top, right, bottom, width, height } = element.getBoundingClientRect();
      return { left, top, right, bottom, width, height };
    };
    const tile = (alt: string) =>
      content.querySelector<HTMLImageElement>(`img[alt="${alt}"]`)!.closest<HTMLButtonElement>("button")!;
    const handoff = tile("Handoff iPhone");
    const handoffTurn = handoff.closest(".transcript-user-turn")!;
    const bubble = handoffTurn.querySelector(":scope > article.transcript-message")!;
    const grid5 = tile("Grid 1").parentElement!;
    return {
      contentHeight: content.getBoundingClientRect().height,
      single: rect(tile("Single normal")),
      handoff: rect(handoff),
      handoffImage: rect(handoff.querySelector("img")!),
      handoffInsideBubble: bubble.contains(handoff),
      handoffBubble: rect(bubble),
      tall: rect(tile("Ultra tall strip")),
      grid5: rect(grid5),
      grid5Tiles: [1, 2, 3, 4, 5].map((index) => rect(tile(`Grid ${index}`))),
      grid5Mode: grid5.getAttribute("data-grid-mode"),
    };
  });

  // Every shape here decodes into the height reserved before load.
  expect(Math.abs(result.contentHeight - beforeContentHeight)).toBeLessThan(1);
  expect(result.single).toMatchObject({ width: 420, height: 280 });
  expect(result.tall).toMatchObject({ width: 100, height: 280 });

  // The handoff capture sits outside its bubble, on the bubble's right edge,
  // and the image fills its frame: no pillarbox bars.
  expect(result.handoffInsideBubble).toBe(false);
  expect(Math.abs(result.handoff.right - result.handoffBubble.right)).toBeLessThan(1);
  expect(result.handoff.bottom).toBeLessThan(result.handoffBubble.top);
  expect(result.handoff.height).toBeCloseTo(280, 0);
  expect(result.handoff.width).toBeCloseTo(129, 0);
  for (const edge of ["left", "top", "right", "bottom"] as const) {
    expect(Math.abs(result.handoffImage[edge] - result.handoff[edge])).toBeLessThan(1);
  }

  // Five images: a row of three over a row of two that spans the same width.
  expect(result.grid5Mode).toBe("grid-3");
  const [first, , third, fourth, fifth] = result.grid5Tiles;
  expect(first.height).toBeCloseTo(128, 0);
  expect(fourth.height).toBeCloseTo(128, 0);
  expect(Math.abs(fourth.left - first.left)).toBeLessThan(1);
  expect(Math.abs(fifth.right - third.right)).toBeLessThan(1);
  expect(result.grid5.width).toBeCloseTo(392, 0);
});

test("anchors a long active turn at turn start with a sticky header and clear keyboard focus", async ({ page }) => {
  await page.goto("/transcript.html");
  await page.waitForFunction(() => "transcriptLayout" in window);

  const startedAt = Date.now() - (20 * 60 + 12) * 1_000;
  const activeTurn = { id: "turn-revisit-275", status: "in_progress" as const, startedAt };
  const entries: AppServerThreadEntry[] = [
    {
      type: "message" as const,
      id: "user-revisit",
      role: "user" as const,
      text: "Audit transcript grouping on thread revisit and verify sticky header focus clearance.",
      turn: activeTurn,
    },
    {
      type: "message" as const,
      id: "commentary-1",
      role: "assistant" as const,
      phase: "commentary" as const,
      text: "Inspecting `transcript-render-items.ts` to trace why replayed file edits break active-turn grouping after navigating away and returning.",
      turn: activeTurn,
    },
    {
      type: "activity" as const,
      id: "call_persisted_read_1",
      summary: "Read transcript-render-items.ts",
      status: "completed" as const,
      details: [{
        id: "d-read-1",
        kind: "read" as const,
        label: "Read transcript-render-items.ts",
        path: "/repo/apps/desktop/src/renderer/src/features/thread-detail/transcript-render-items.ts",
      }],
      turn: activeTurn,
    },
    {
      type: "activity" as const,
      id: "call_persisted_edit_1",
      summary: "Edited 2 files, +34, -18",
      status: "completed" as const,
      details: [
        {
          id: "d-edit-1",
          kind: "write" as const,
          label: "Update transcript-render-items.ts",
          path: "/repo/apps/desktop/src/renderer/src/features/thread-detail/transcript-render-items.ts",
          fileDiff: {
            kind: "update" as const,
            additions: 28,
            removals: 14,
            diff: "@@ -270,5 +270,6 @@\n-  isConcreteWorkEntry(entry)\n+  isWorkPhaseEntry(entry, trailingFileDiffs)\n",
          },
        },
        {
          id: "d-edit-2",
          kind: "write" as const,
          label: "Update TranscriptWorkPhaseGroup.tsx",
          path: "/repo/apps/desktop/src/renderer/src/features/thread-detail/TranscriptWorkPhaseGroup.tsx",
          fileDiff: {
            kind: "update" as const,
            additions: 6,
            removals: 4,
            diff: "@@ -65,2 +65,3 @@\n+  data-active={typeof props.activeStartedAt === \"number\" ? \"true\" : undefined}\n",
          },
        },
      ],
      turn: activeTurn,
    },
    {
      type: "reasoning" as const,
      id: "reason-1",
      status: "completed" as const,
      durationMs: 3_400,
      summary: ["Checking live vs thread/read replay parity across file diffs and interim commentary."],
      content: [],
      turn: activeTurn,
    },
    {
      type: "message" as const,
      id: "commentary-2",
      role: "assistant" as const,
      phase: "commentary" as const,
      text: "Running the property and layout suites to confirm live streaming and cold replay produce one top-anchored group.",
      turn: activeTurn,
    },
    {
      type: "activity" as const,
      id: "call_persisted_cmd_1",
      summary: "Ran pnpm test transcript-render-items.property.test.ts",
      status: "completed" as const,
      details: [{
        id: "d-cmd-1",
        kind: "command" as const,
        label: "pnpm test transcript-render-items.property.test.ts",
        status: "completed" as const,
        command: {
          displayCommand: "pnpm test transcript-render-items.property.test.ts",
          output: Array.from({ length: 30 }, (_, index) => `check line ${index + 1}: ok`).join("\n"),
          source: "shell",
        },
      }],
      turn: activeTurn,
    },
    {
      type: "message" as const,
      id: "commentary-3",
      role: "assistant" as const,
      phase: "commentary" as const,
      text: "Verifying focus scroll-margin clearance inside expanded work groups so Tab navigation and Find-in-thread matches never land under the sticky header.",
      turn: activeTurn,
    },
    {
      type: "activity" as const,
      id: "call_persisted_edit_2",
      summary: "Edited 1 file, +18, -6",
      status: "completed" as const,
      details: [{
        id: "d-edit-3",
        kind: "write" as const,
        label: "Update app.css",
        path: "/repo/apps/desktop/src/renderer/src/styles/app.css",
        fileDiff: {
          kind: "update" as const,
          additions: 18,
          removals: 6,
          diff: "@@ -43271,4 +43271,8 @@\n+  scroll-margin-top: calc(var(--transcript-pin-group, 0px) + 22px);\n",
        },
      }],
      turn: activeTurn,
    },
    {
      type: "activity" as const,
      id: "call_persisted_cmd_2",
      summary: "Ran pnpm lint:oxlint && pnpm typecheck",
      status: "completed" as const,
      details: [{
        id: "d-cmd-2",
        kind: "command" as const,
        label: "pnpm lint:oxlint && pnpm typecheck",
        status: "completed" as const,
        command: {
          displayCommand: "pnpm lint:oxlint && pnpm typecheck",
          output: "Found 0 errors.",
          source: "shell",
        },
      }],
      turn: activeTurn,
    },
    {
      type: "message" as const,
      id: "commentary-4",
      role: "assistant" as const,
      phase: "commentary" as const,
      // Answers carry no visible role label, so this note supplies the room
      // below the pinned command toggle. Without it, collapsing the command
      // reaches the end of the scroll range and the browser clamps scrollTop,
      // which moves the toggle for a reason this test does not cover.
      text: "Final pass checking the sticky header unsticks naturally once scrolled past the turn and preserves collapse state across streaming.\n\n"
        + "Additional verification notes:\n"
        + "- Active turn work stays anchored beneath the user prompt across live updates and cold thread/read replay.\n"
        + "- Clicking a pinned disclosure header collapses it in place and immediately re-opening it keeps the toggle under the pointer.\n"
        + "- Keyboard Tab navigation clears the sticky header stack without nudging pinned headers.\n"
        + "- Collapsing a long command card under the sticky header leaves the rows below it where they were.",
      turn: activeTurn,
    },
    {
      type: "activity" as const,
      id: "call_persisted_cmd_3",
      summary: "Ran pnpm test:renderer-layout",
      status: "in_progress" as const,
      details: [{
        id: "d-cmd-3",
        kind: "command" as const,
        label: "pnpm test:renderer-layout",
        status: "in_progress" as const,
        command: {
          displayCommand: "pnpm test:renderer-layout",
          source: "shell",
        },
      }],
      turn: activeTurn,
    },
  ];

  await page.evaluate(({ entries: list, started }) => {
    window.transcriptLayout.renderEntries(list, {
      height: 460,
      activeTurnId: "turn-revisit-275",
      activeTurnStartedAt: started,
      pendingStatusText: "Thinking",
      theme: "dark",
    });
  }, { entries: [
    ...Array.from({ length: 50 }, (_, i) => ({
      type: "message" as const, role: "user" as const, id: `prior-${i}`, text: "Earlier turn",
    })),
    ...entries,
  ], started: startedAt });

  // Single top-anchored Working-for group immediately beneath the user prompt.
  const activeButtons = page.getByRole("button", { name: /^Working for 20m \d\ds · 6 tool updates$/ });
  await expect(activeButtons).toHaveCount(1);
  await expect(activeButtons.first()).toHaveAttribute("aria-expanded", "true");

  // Scroll partway down into the active turn so the header pins at top: 0.
  const pinnedMetrics = await page.evaluate(() => {
    const scroller = document.querySelector<HTMLElement>(".transcript-list__items")!;
    scroller.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -1 }));
    const group = scroller.querySelector<HTMLElement>(".transcript-work-phase-group[data-active]")!;
    scroller.scrollTop += group.getBoundingClientRect().top - scroller.getBoundingClientRect().top + 100;
    const port = scroller.getBoundingClientRect();
    const header = document.querySelector<HTMLElement>(".transcript-work-phase-group__header")!;
    const headerBox = header.getBoundingClientRect();
    const beforeStyle = getComputedStyle(header, "::before");
    const probe = document.elementFromPoint(
      headerBox.left + headerBox.width / 2,
      headerBox.top + headerBox.height / 2,
    );
    return {
      scrollTop: scroller.scrollTop,
      headerTop: headerBox.top - port.top,
      headerBottom: headerBox.bottom - port.top,
      beforeBackground: beforeStyle.backgroundColor,
      hitsHeader: probe !== null && header.contains(probe),
    };
  });
  expect(pinnedMetrics.headerTop).toBeGreaterThanOrEqual(0);
  expect(pinnedMetrics.headerTop).toBeLessThanOrEqual(16);
  expect(pinnedMetrics.beforeBackground).toMatch(/^rgb\(/);
  expect(pinnedMetrics.hitsHeader).toBe(true);

  // Collapsing a pinned detail toggle under the sticky group header and
  // immediately re-opening it by pointer click must keep the toggle at the
  // exact same viewport y (no +10px scroll-margin jump on mouse click).
  const commandToggle = page.getByRole("button", { name: /pnpm test transcript-render-items\.property\.test\.ts/ });
  await commandToggle.click();
  await expect(page.locator(".transcript-command")).toHaveCount(1);
  await page.evaluate(() => {
    const scroller = document.querySelector<HTMLElement>(".transcript-list__items")!;
    const card = document.querySelector<HTMLElement>(".transcript-command")!;
    const box = card.getBoundingClientRect();
    scroller.scrollTop += box.top - scroller.getBoundingClientRect().top + box.height * 0.4;
  });
  const toggleTop = async () =>
    commandToggle.evaluate((element) => {
      const scroller = element.closest<HTMLElement>(".transcript-list__items")!;
      return element.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    });
  const settleDisclosureAnchor = () =>
    page.evaluate(() =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => resolve());
        });
      }),
    );
  const pinnedTop = await toggleTop();
  await commandToggle.click();
  await expect(page.locator(".transcript-command")).toHaveCount(0);
  await settleDisclosureAnchor();
  expect(Math.abs((await toggleTop()) - pinnedTop)).toBeLessThanOrEqual(1);
  const closedTop = await toggleTop();
  await commandToggle.click();
  await expect(page.locator(".transcript-command")).toHaveCount(1);
  await settleDisclosureAnchor();
  expect(Math.abs((await toggleTop()) - closedTop)).toBeLessThanOrEqual(1);
  await commandToggle.click();
  await expect(page.locator(".transcript-command")).toHaveCount(0);
  // Wait for installDisclosureAnchor's rAF to finish for this cleanup collapse
  // before scrolling for the keyboard Tab assertions below.
  await settleDisclosureAnchor();

  // Real keyboard Tab from the pinned group toggle into an inner button scrolled
  // above the viewport clears the sticky header, and Shift+Tab back onto the
  // pinned group toggle does not jump-scroll the transcript.
  await page.evaluate(() => {
    const scroller = document.querySelector<HTMLElement>(".transcript-list__items")!;
    scroller.scrollTop = scroller.scrollHeight;
    document.querySelector<HTMLElement>(".transcript-work-phase-group__toggle")!.focus();
  });
  await page.keyboard.press("Tab");
  const innerClearance = await page.evaluate(() => {
    const header = document.querySelector<HTMLElement>(".transcript-work-phase-group__header")!;
    const active = document.activeElement as HTMLElement | null;
    const headerBox = header.getBoundingClientRect();
    const activeBox = active?.getBoundingClientRect();
    return {
      isFocusVisible: active?.matches(":focus-visible") ?? false,
      inGroupContent: Boolean(active?.closest(".transcript-work-phase-group__content")),
      buttonTop: activeBox?.top ?? 0,
      headerBottom: headerBox.bottom,
    };
  });
  expect(innerClearance.isFocusVisible).toBe(true);
  expect(innerClearance.inGroupContent).toBe(true);
  expect(innerClearance.buttonTop).toBeGreaterThanOrEqual(innerClearance.headerBottom - 1);

  const scrollBeforeShiftTab = await page.evaluate(() => {
    const scroller = document.querySelector<HTMLElement>(".transcript-list__items")!;
    scroller.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -1 }));
    const group = scroller.querySelector<HTMLElement>(".transcript-work-phase-group[data-active]")!;
    scroller.scrollTop += group.getBoundingClientRect().top - scroller.getBoundingClientRect().top + 100;
    return scroller.scrollTop;
  });
  await page.keyboard.press("Shift+Tab");
  const shiftTabResult = await page.evaluate(() => {
    const scroller = document.querySelector<HTMLElement>(".transcript-list__items")!;
    const active = document.activeElement as HTMLElement | null;
    return {
      isGroupToggle: active?.classList.contains("transcript-work-phase-group__toggle") ?? false,
      isFocusVisible: active?.matches(":focus-visible") ?? false,
      scrollTop: scroller.scrollTop,
    };
  });
  expect(shiftTabResult.isGroupToggle).toBe(true);
  expect(shiftTabResult.isFocusVisible).toBe(true);
  expect(Math.abs(shiftTabResult.scrollTop - scrollBeforeShiftTab)).toBeLessThanOrEqual(1);
});

const settlingImages = [
  { name: "a transparent icon", width: 64, height: 64, transparent: true, settled: 64 },
  { name: "an opaque swatch", width: 96, height: 96, transparent: false, settled: 96 },
  { name: "a wide terminal capture", width: 2400, height: 600, transparent: false, settled: 130 },
];
for (const image of settlingImages) {
  test(`keeps the reading line still while ${image.name} above it settles shorter`, async ({ page }) => {
    await page.addInitScript(installImageFactory());
    await open(page);
    await page.evaluate((image) => {
      const filler = Array.from({ length: 6 }, (_, index) => ({
        type: "message" as const,
        id: `filler-${index}`,
        role: "assistant" as const,
        text: `Earlier context ${index + 1}.\n\nA paragraph that takes up some vertical room in the transcript.`,
      }));
      window.transcriptLayout.renderEntries([
        ...filler,
        {
          type: "message",
          id: "settling-image",
          role: "assistant",
          text: "",
          parts: [{
            type: "image",
            url: window.__makePng(image.width, image.height, image.transparent),
            alt: "Settling image",
          }],
        },
        { type: "message", id: "reading-target", role: "assistant", text: "The reader is on this line." },
        ...filler.map((entry) => ({ ...entry, id: `${entry.id}-after` })),
      ], { height: 420 });
    }, image);

    const scroller = page.locator(".transcript-list__items");
    const targetTop = (scroller: Element) => {
      const target = [...scroller.querySelectorAll("article")].find((article) =>
        article.textContent?.includes("The reader is on this line."))!;
      return target.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    };
    // Bring the reading target near the top while the image just above it is
    // still pending at its reserved 280px height.
    const baseline = await scroller.evaluate((scroller, targetTopSource) => {
      const targetTop = new Function(`return (${targetTopSource})`)() as (element: Element) => number;
      const tile = scroller.querySelector('img[alt="Settling image"]')!.closest("button")!;
      if (tile.dataset.imageState !== "pending") throw new Error("image settled before the reader arrived");
      scroller.scrollTop += targetTop(scroller) - 40;
      scroller.dispatchEvent(new Event("scroll"));
      return targetTop(scroller);
    }, targetTop.toString());

    const tile = page.locator(".transcript-list__content").getByRole("button").filter({
      has: page.getByAltText("Settling image", { exact: true }),
    });
    await expect(tile).toHaveAttribute("data-image-state", "loaded");
    if (image.transparent) {
      await expect(tile).toHaveAttribute("data-has-alpha", "true");
    } else {
      await expect(tile).not.toHaveAttribute("data-has-alpha");
    }

    const settled = await scroller.evaluate(async (scroller, targetTopSource) => {
      const targetTop = new Function(`return (${targetTopSource})`)() as (element: Element) => number;
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return {
        top: targetTop(scroller),
        height: scroller.querySelector('img[alt="Settling image"]')!.closest("button")!.getBoundingClientRect().height,
      };
    }, targetTop.toString());

    // The image did settle shorter than its reservation, and the reading
    // anchor absorbed the change.
    expect(settled.height).toBeCloseTo(image.settled, 0);
    expect(Math.abs(settled.top - baseline)).toBeLessThan(1);
  });
}

const modelRuns = Number(process.env.PWRAGENT_TRANSCRIPT_LAYOUT_RUNS ?? 0);
if (modelRuns > 0) {
  test("keeps the reading position through generated background updates", async ({ page }) => {
    test.setTimeout(1500 * modelRuns + 10_000);
    await open(page);
    const updates = fc.constantFrom<TranscriptUpdate>(
      "tools", "usage", "pricing", "loading", "saved-viewport", "prepend",
      "prepend-and-append", "finish", "regroup", "image",
    );
    await fc.assert(fc.asyncProperty(
      fc.boolean(),
      fc.constantFrom<ReadingPosition>("top", "gallery", "near-tail"),
      fc.array(updates, { minLength: 1, maxLength: 12, size: "max" }),
      (identified, position, sequence) => replay(page, identified, position, sequence),
    ), {
      numRuns: modelRuns,
      seed: process.env.PWRAGENT_LAYOUT_SEED === undefined ? undefined : Number(process.env.PWRAGENT_LAYOUT_SEED),
      path: process.env.PWRAGENT_TRANSCRIPT_LAYOUT_PATH,
    });
  });
}

test("a measured transcript keeps the reading line and bottom-follow through disclosure and history changes", async ({ page }) => {
  await open(page);
  await page.evaluate(() => window.transcriptLayout.renderEntries(Array.from({ length: 100 }, (_, i) =>
    i === 40 ? {
      type: "activity", id: "expandable", summary: "Ran verification", status: "completed",
      details: [{ kind: "command", id: "command", label: "Ran verification",
        command: { displayCommand: "verify", output: "result\n".repeat(35) } }],
    } : { type: "message", role: "user", id: String(i), text: `Message ${i}` },
  ), { height: 360 }));
  const list = page.locator(".transcript-list__items");
  const distance = () => list.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight);
  await expect.poll(distance).toBeLessThanOrEqual(1);
  await page.evaluate(() => window.transcriptLayout.appendReply());
  await expect(list.locator('[data-entry-id="new-reply"]')).toBeInViewport();
  await expect.poll(distance).toBeLessThanOrEqual(1);

  await list.evaluate(el => {
    el.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -1 }));
    el.scrollTop = el.scrollHeight * 0.39;
  });
  const toggle = list.getByRole("button", { name: "Ran verification" });
  await toggle.scrollIntoViewIfNeeded();
  const top = () => toggle.evaluate(el => el.getBoundingClientRect().top);
  const before = await top();
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect.poll(async () => Math.abs(await top() - before)).toBeLessThan(2);
  const showMore = list.getByRole("button", { name: /Show \d+ more lines/ });
  await showMore.click();
  await expect(list.getByRole("button", { name: "Show less" })).toBeVisible();
  await toggle.click();
  await toggle.click();
  await expect(showMore).toBeVisible();
  await toggle.click();
  await expect.poll(async () => Math.abs(await top() - before)).toBeLessThan(2);
  await page.evaluate(() => window.transcriptLayout.update("prepend"));
  await expect.poll(async () => Math.abs(await top() - before)).toBeLessThan(2);
  await list.press("End");
  await expect.poll(distance).toBeLessThanOrEqual(1);
});

test("command card disclosure controls keep their position when lazy fonts finish loading", async ({ page }) => {
  let releaseFonts!: () => void;
  const fontsGate = new Promise<void>((resolve) => {
    releaseFonts = resolve;
  });
  let gatedRequests = 0;
  await page.route("**/*.woff2", async (route) => {
    const url = route.request().url();
    if (url.includes("geist-mono") || url.includes("geist-sans-latin-700")) {
      gatedRequests += 1;
      await fontsGate;
    }
    await route.continue();
  });

  await open(page, { settleFonts: false });
  try {
    await page.evaluate(() => window.transcriptLayout.renderEntries([
      {
        type: "activity", id: "cmd-bare", summary: "Ran verification", status: "completed",
        details: [{ kind: "command", id: "c1", label: "Ran verification",
          command: { displayCommand: "verify", output: "result\n".repeat(35) } }],
      },
      {
        type: "activity", id: "cmd-meta", summary: "Ran build", status: "completed",
        details: [{ kind: "command", id: "c2", label: "Ran build",
          command: { displayCommand: "pnpm build", cwd: "/repo/apps/desktop", exitCode: 0, output: "line\n".repeat(35) } }],
      },
    ], { height: 720 }));
    // Settle the base sans face before opening command cards so only the gated
    // command-card fonts can swap between `before` and `after`.
    await page.evaluate(async () => {
      await document.fonts.load('400 11px "Geist Sans"');
      await document.fonts.ready;
    });

    const list = page.locator(".transcript-list__items");
    for (const name of ["Ran verification", "Ran build"]) {
      await list.getByRole("button", { name }).click();
    }
    const showMoreButtons = list.getByRole("button", { name: /Show \d+ more lines/ });
    await expect(showMoreButtons).toHaveCount(2);
    await expect.poll(() => gatedRequests).toBeGreaterThan(0);

    const measure = () => list.evaluate((root) => ({
      metas: Array.from(root.querySelectorAll(".transcript-command__meta"), (el) => {
        const rect = el.getBoundingClientRect();
        return { top: rect.top, height: rect.height };
      }),
      toggles: Array.from(root.querySelectorAll(".transcript-command__toggle"), (el) => {
        const rect = el.getBoundingClientRect();
        return { top: rect.top, left: rect.left, width: rect.width, height: rect.height };
      }),
    }));

    const before = await measure();

    releaseFonts();
    await page.evaluate(async () => {
      await document.fonts.ready;
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    const monoLoaded = await page.evaluate(() =>
      Array.from(document.fonts).some((font) => font.family.includes("Geist Mono") && font.status === "loaded"),
    );
    expect(monoLoaded).toBe(true);

    const after = await measure();
    expect(after).toEqual(before);
  } finally {
    releaseFonts();
  }
});

test("live appends keep an open table viewer's source row mounted", async ({ page }) => {
  await open(page);
  await page.evaluate(() => window.transcriptLayout.renderEntries([
    ...Array.from({ length: 40 }, (_, i) => ({
      type: "message" as const, role: "user" as const, id: String(i), text: `Message ${i}`,
    })),
    { type: "message", role: "assistant", id: "table", text: "| Name | Value |\n| --- | --- |\n| One | Two |" },
  ], { height: 360 }));
  const owner = page.locator('[data-entry-id="table"]');
  await owner.getByRole("button", { name: "Open table viewer" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await page.evaluate(() => {
    for (let i = 0; i < 40; i++) window.transcriptLayout.appendReply(`reply-${i}`);
  });
  await expect(owner).not.toBeInViewport();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("cell", { name: "Two" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

test("bounds the mounted window across replay sizes and preserves selected text on append", async ({ page }) => {
  await open(page);
  for (const length of [50, 500, 2000]) {
    await page.evaluate(length => window.transcriptLayout.renderEntries(Array.from({ length }, (_, i) => ({
      type: "message", role: "user", id: String(i), text: `Message ${i}`,
    })), { height: 360 }), length);
    const list = page.locator(".transcript-list__items");
    await expect(list.locator(`[data-entry-id="${length - 1}"]`)).toBeInViewport();
    for (const fraction of [1, 0.5, 0]) {
      await list.evaluate((el, fraction) => {
        el.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -1 }));
        el.scrollTop = fraction * (el.scrollHeight - el.clientHeight);
      }, fraction);
      // Wait for a painted row at the reading line, including after a jump
      // that initially landed inside an estimated spacer.
      const atReadingLine = () => list.evaluate(el => {
        const bounds = el.getBoundingClientRect();
        return Array.from(el.querySelectorAll("[data-entry-id]")).some(row => {
          const box = row.getBoundingClientRect();
          return box.top < bounds.bottom && box.bottom > bounds.top;
        });
      });
      await expect.poll(atReadingLine).toBeTruthy();
      const count = await list.locator("[data-entry-id]").count();
      expect(count, JSON.stringify({ length, fraction })).toBeLessThan(40);
      expect(count).toBeGreaterThan(0);
    }
    const first = list.locator('[data-entry-id="0"] p').first();
    await expect(first).toBeInViewport();
    await first.evaluate(el => {
      const range = document.createRange();
      range.selectNodeContents(el);
      document.getSelection()!.removeAllRanges();
      document.getSelection()!.addRange(range);
    });
    await page.evaluate(() => window.transcriptLayout.appendReply());
    await expect.poll(() => page.evaluate(() => document.getSelection()?.toString())).toBe("Message 0");
    await expect(first).toBeInViewport();
  }
});

test("keeps mounted rows while wheel scrolling inside the measured window", async ({ page }) => {
  await open(page);
  await page.evaluate(() => window.transcriptLayout.renderEntries(Array.from({ length: 120 }, (_, i) => ({
    type: "message", role: "user", id: String(i), text: `Measured message ${i}`,
  })), { height: 360 }));
  const list = page.locator(".transcript-list__items");
  const box = (await list.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  const scrollTop = () => list.evaluate(element => element.scrollTop);
  const bottom = await scrollTop();
  await page.mouse.wheel(0, -600);
  await expect.poll(scrollTop).toBeLessThan(bottom - 300);
  const measure = () => list.evaluate(async element => {
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const { top } = element.getBoundingClientRect();
    const mounted = Array.from(element.querySelectorAll<HTMLElement>("[data-entry-id]"));
    const line = mounted.find(row => {
      const bounds = row.getBoundingClientRect();
      return bounds.top < top + element.clientHeight && bounds.bottom > top + 32;
    });
    return {
      ids: mounted.map(row => row.dataset.entryId),
      line: line?.dataset.entryId,
      lineTop: line ? line.getBoundingClientRect().top - top : undefined,
      scrollTop: element.scrollTop,
    };
  });
  // Measure both sides of the gesture before counting churn, so late row
  // estimates cannot shift the returning reading position.
  const parked = await measure();
  await page.mouse.wheel(0, -92);
  await expect.poll(scrollTop).toBeLessThan(parked.scrollTop - 50);
  const upper = await measure();
  await page.mouse.wheel(0, 92);
  await expect.poll(scrollTop).toBeGreaterThan(upper.scrollTop + 50);
  const before = await measure();
  expect(before.line).toBeDefined();
  let changedWindows = 0;
  let previous = before;
  for (const delta of [-92, 92, -92, 92, -92, 92]) {
    await page.mouse.wheel(0, delta);
    await expect.poll(async () => Math.sign((await scrollTop()) - previous.scrollTop)).toBe(Math.sign(delta));
    const after = await measure();
    expect(after.line).toBeDefined();
    if (after.ids.join() !== previous.ids.join()) changedWindows += 1;
    previous = after;
  }
  expect(previous.line).toBe(before.line);
  expect(previous.lineTop).toBeCloseTo(before.lineTop!, 0);
  expect(changedWindows).toBeLessThanOrEqual(1);
});

test("keeps the middle of a native selection across virtual windows", async ({ page }) => {
  await open(page);
  await page.evaluate(() => window.transcriptLayout.renderEntries(Array.from({ length: 120 }, (_, i) => ({
    type: "message", role: "user", id: String(i), text: `Selected message ${i}.`,
  })), { height: 360 }));
  const list = page.locator(".transcript-list__items");
  const end = list.locator('[data-entry-id="119"] p').first();
  await expect(end).toBeInViewport();
  await end.evaluate(el => document.getSelection()!.selectAllChildren(el));
  await list.evaluate(el => {
    el.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -1 }));
    el.scrollTop = 0;
  });
  const start = list.locator('[data-entry-id="0"] p').first();
  await expect(start).toBeInViewport();
  await start.evaluate(el => {
    const selection = document.getSelection()!;
    const last = document.querySelector('[data-entry-id="119"] p')!.firstChild!;
    selection.setBaseAndExtent(last, last.textContent!.length, el.firstChild!, 0);
  });
  await expect.poll(() => page.evaluate(() =>
    document.getSelection()!.toString().match(/Selected message \d+\./g),
  )).toEqual(Array.from({ length: 120 }, (_, i) => `Selected message ${i}.`));
  await page.evaluate(() => document.getSelection()!.removeAllRanges());
  await expect.poll(() => list.locator("[data-entry-id]").count()).toBeLessThan(40);
});

// A remount restores the reading row by setting scrollTop, which Chromium
// snaps to a whole pixel at devicePixelRatio 1, so the row can land up to
// half a pixel from where it was. The width decides which side of a pixel the
// row's top falls on: rounding both offsets passed at the default 12px
// padding and failed with a 40px lane (PR #5491). Check every remount at
// several widths against the snap bound, and the lazy-font remount, whose
// correction must start from the requested position, not the snapped one.
const REMOUNT_SCROLLER_PADDINGS = [12, 30, 40] as const;
const WHOLE_PIXEL_SNAP = 0.5;

function setScrollerPadding(page: Page, right: number) {
  return page.addStyleTag({ content: `.transcript-list > .transcript-list__items { padding-right: ${right}px !important; }` });
}

function readingPositionIn(list: Locator) {
  return list.evaluate(el => {
    const top = el.getBoundingClientRect().top + 32;
    const row = Array.from(el.querySelectorAll<HTMLElement>("[data-entry-id]")).find(element => {
      const rect = element.getBoundingClientRect();
      return rect.bottom >= top;
    });
    return { id: row?.dataset.entryId, offset: row ? row.getBoundingClientRect().top - top : Number.NaN };
  });
}

async function expectRestoredReadingPosition(list: Locator, before: { id?: string; offset: number }) {
  await expect.poll(async () => {
    const after = await readingPositionIn(list);
    const drift = after.offset - before.offset;
    return { id: after.id, drift: Math.abs(drift) <= WHOLE_PIXEL_SNAP ? "within one pixel snap" : drift };
  }).toEqual({ id: before.id, drift: "within one pixel snap" });
}

for (const padding of REMOUNT_SCROLLER_PADDINGS) {
  test(`restores the same reading row after losing measured heights on remount (${padding}px scroller padding)`, async ({ page }) => {
    await open(page);
    await setScrollerPadding(page, padding);
    await page.evaluate(() => window.transcriptLayout.renderEntries(Array.from({ length: 80 }, (_, i) => ({
      type: "message", role: "user", id: String(i), text: `Message ${i}\n\n${"more text ".repeat(i % 7 * 20)}`,
    })), { height: 360 }));
    const list = page.locator(".transcript-list__items");
    await expect(list).toHaveCSS("padding-right", `${padding}px`);
    await list.evaluate(el => {
      el.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -1 }));
      el.scrollTop = el.scrollHeight / 2;
    });
    await expect.poll(async () => (await readingPositionIn(list)).id).toMatch(/^4\d$|^3\d$/);
    // Settle fonts and initial measurements before leaving the thread.
    await page.evaluate(async () => {
      await document.fonts.ready;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    const before = await readingPositionIn(list);
    await page.evaluate(() => window.transcriptLayout.reopen());
    await expectRestoredReadingPosition(list, before);
  });
}

for (const padding of REMOUNT_SCROLLER_PADDINGS) {
  test(`settles bundled fonts before measuring remount position against a wider fallback (${padding}px scroller padding)`, async ({ page }) => {
    let releaseFonts!: () => void;
    const fontsGate = new Promise<void>((resolve) => {
      releaseFonts = resolve;
    });
    let fontRequests = 0;
    await page.route("**/*.woff2", async (route) => {
      fontRequests += 1;
      await fontsGate;
      await route.continue();
    });
    await page.addInitScript(() => {
      const style = document.createElement("style");
      style.textContent = ':root { --font-sans: "Geist Sans", Verdana, "DejaVu Sans", monospace !important; }';
      document.addEventListener("DOMContentLoaded", () => document.head.append(style), { once: true });
    });
    let opening: Promise<void> | undefined;
    try {
      let opened = false;
      opening = open(page).then(() => {
        opened = true;
      });
      await expect.poll(() => fontRequests).toBeGreaterThan(0);
      expect(opened).toBe(false);
      releaseFonts();
      await opening;
      expect(opened).toBe(true);
      const sansLoaded = await page.evaluate(() =>
        Array.from(document.fonts).some((font) => font.family.includes("Geist Sans") && font.status === "loaded"),
      );
      expect(sansLoaded).toBe(true);

      await setScrollerPadding(page, padding);
      await page.evaluate(() => window.transcriptLayout.renderEntries(Array.from({ length: 80 }, (_, i) => ({
        type: "message", role: "user", id: String(i), text: `Message ${i}\n\n${"more text ".repeat(i % 7 * 20)}`,
      })), { height: 360 }));
      const list = page.locator(".transcript-list__items");
      await expect(list).toHaveCSS("padding-right", `${padding}px`);
      await list.evaluate(el => {
        el.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -1 }));
        el.scrollTop = el.scrollHeight / 2;
      });
      await expect.poll(async () => (await readingPositionIn(list)).id).toMatch(/^4\d$|^3\d$/);
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const before = await readingPositionIn(list);
      await page.evaluate(() => window.transcriptLayout.reopen());
      await expectRestoredReadingPosition(list, before);
    } finally {
      releaseFonts();
      await opening?.catch(() => undefined);
    }
  });
}

for (const padding of REMOUNT_SCROLLER_PADDINGS) {
  test(`keeps the anchored row top pinned across remount when a lazy font shrinks the row (${padding}px scroller padding)`, async ({ page }) => {
    let releaseFonts!: () => void;
    const fontsGate = new Promise<void>((resolve) => {
      releaseFonts = resolve;
    });
    let fontRequests = 0;
    await page.route("**/*.woff2", async (route) => {
      fontRequests += 1;
      await fontsGate;
      await route.continue();
    });
    await page.addInitScript(() => {
      const style = document.createElement("style");
      style.textContent = ':root { --font-sans: "Geist Sans", Verdana, "DejaVu Sans", monospace !important; }';
      document.addEventListener("DOMContentLoaded", () => document.head.append(style), { once: true });
    });
    try {
      await open(page, { settleFonts: false });
      await setScrollerPadding(page, padding);
      // Long enough that the fallback-to-Geist swap reflows the anchored row
      // at every padding: shorter rows keep their line count at some widths.
      await page.evaluate(() => window.transcriptLayout.renderEntries(Array.from({ length: 80 }, (_, i) => ({
        type: "message", role: "user", id: String(i), text: `Message ${i}\n\n${"more text ".repeat((i % 7 + 1) * 40)}`,
      })), { height: 360 }));
      const list = page.locator(".transcript-list__items");
      await expect(list).toHaveCSS("padding-right", `${padding}px`);
      await list.evaluate(el => {
        el.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -1 }));
        el.scrollTop = el.scrollHeight / 2;
      });
      const rowBox = (id: string) => list.evaluate((el, entryId) => {
        const top = el.getBoundingClientRect().top + 32;
        const row = el.querySelector<HTMLElement>(`[data-entry-id="${entryId}"]`);
        if (!row) return undefined;
        const rect = row.getBoundingClientRect();
        return { top: rect.top - top, height: rect.height };
      }, id);
      const readingRow = () => list.evaluate(el => {
        const top = el.getBoundingClientRect().top + 32;
        const row = Array.from(el.querySelectorAll<HTMLElement>("[data-entry-id]")).find(element =>
          element.getBoundingClientRect().bottom >= top,
        );
        return row?.dataset.entryId;
      });
      // Any row away from both ends of the 80 will do: the half-height scroll
      // lands where the measured tail and the 88px estimates for the rest put
      // it, which moves whenever a message's height changes.
      await expect.poll(readingRow).toMatch(/^[2-6]\d$/);
      await expect.poll(() => fontRequests).toBeGreaterThan(0);
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const anchoredId = (await readingRow())!;
      const before = (await rowBox(anchoredId))!;

      await page.evaluate(() => window.transcriptLayout.reopen());
      releaseFonts();
      await page.evaluate(async () => {
        await document.fonts.ready;
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });
      // The font's reflow reaches the anchor through ResizeObserver and a
      // window commit, which a loaded runner can deliver after these frames.
      await expect.poll(async () => {
        const after = (await rowBox(anchoredId))!;
        const drift = after.top - before.top;
        return {
          shrank: after.height < before.height,
          drift: Math.abs(drift) <= WHOLE_PIXEL_SNAP ? "within one pixel snap" : drift,
        };
      }).toEqual({ shrank: true, drift: "within one pixel snap" });
    } finally {
      releaseFonts();
    }
  });
}

test("keeps Find counts and native highlights equal to rendered text through streamed Markdown edits", async ({ page }) => {
  await open(page);
  await page.evaluate(() => {
    window.transcriptLayout.renderEntries(Array.from({ length: 50 }, (_, i) => ({
      id: String(i), type: "message", role: "user", text: i === 2 ? "**offscreen** aba" : "history",
    })));
    window.transcriptLayout.editReply("**bold** aba");
    window.transcriptLayout.find(true);
  });
  const input = page.getByRole("textbox", { name: "Find in thread" });
  const status = page.locator(".thread-find__count");
  const preview = page.locator('[data-entry-id="search-preview"] .thread-markdown');
  async function check(query: string) {
    const expected = await page.evaluate(q => window.transcriptLayout.renderedFindOracle(q), query);
    await expect.poll(async () => page.evaluate(({ query, total }) => {
      const pattern = new RegExp(query, "giu");
      const root = document.querySelector(".transcript-panel")!;
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      const oracle = [];
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        for (const hit of (node.nodeValue ?? "").matchAll(pattern)) {
          oracle.push({ node, start: hit.index, end: hit.index + hit[0].length });
        }
      }
      const actual = Array.from(CSS.highlights.get("thread-find") ?? []);
      return {
        count: document.querySelector(".thread-find__count")?.textContent?.split(" of ").at(-1),
        expected: total ? String(total) : "No matches",
        exact: actual.length === oracle.length && oracle.every(hit => actual.some(range =>
          range.startContainer === hit.node && range.endContainer === hit.node
          && range.startOffset === hit.start && range.endOffset === hit.end)),
      };
    }, { query, total: expected.length }).then(result => result.exact && result.count === result.expected)).toBe(true);
  }
  await input.fill("aba");
  await check("aba");
  await expect(status).toHaveText("1 of 2");
  const ordered = await page.evaluate(() => window.transcriptLayout.renderedFindOracle("aba"));
  const activeEntry = () => page.evaluate(() => Array.from(CSS.highlights.get("thread-find-active") ?? [])[0]
    ?.startContainer.parentElement?.closest("[data-entry-id]")?.getAttribute("data-entry-id"));
  await expect.poll(activeEntry).toBe(ordered[0]);
  await page.getByRole("button", { name: "Next match" }).click();
  await expect(status).toHaveText("2 of 2");
  await expect.poll(activeEntry).toBe(ordered[1]);
  for (const edit of [
    { text: "baba", visible: "abababa" },
    { text: "earlier replacement **aba** and ab", replace: true, visible: "and ab" },
    { text: "a", visible: "and aba" },
    { text: "[aba][aba] then aba", replace: true, visible: "[aba][aba]" },
    { text: "\n\n[aba]: /target", visible: "then aba" },
  ]) {
    await page.evaluate(edit => window.transcriptLayout.editReply(edit.text, edit.replace), edit);
    await expect(preview).toContainText(edit.visible);
    if (edit.text.includes("/target")) await expect(preview.locator("a")).toHaveText("aba");
    await check("aba");
  }
  await page.evaluate(() => window.transcriptLayout.editReply("**b**", true));
  await expect(preview).toHaveText("b");
  await input.fill("https");
  for (const [delta, visible] of [["(", "b("], ["https", "b(https"], ["://example.com)", "b(https://example.com)"]] as const) {
    await page.evaluate(delta => window.transcriptLayout.editReply(delta), delta);
    await expect(preview).toHaveText(visible);
    await check("https");
  }
  await expect(preview.getByRole("link")).toHaveText("https://example.com");
  await page.evaluate(() => window.transcriptLayout.editReply("> First &amp; second\n> match ab", true));
  await expect(preview).toContainText("First & second");
  await input.fill("aba");
  for (const [delta, visible] of [["a", "match aba"], ["\n\n- ab", "ab"], ["a", "aba"]] as const) {
    await page.evaluate(delta => window.transcriptLayout.editReply(delta), delta);
    await expect(preview).toHaveText(new RegExp(visible + "\\s*$"));
    await check("aba");
  }
  await page.evaluate(() => window.transcriptLayout.editReply("KkKkK", true));
  await expect(preview).toHaveText("KkKkK");
  await input.fill("kk");
  await check("kk");
  await input.fill("offscreen");
  await page.getByRole("button", { name: "Close find" }).click();
  await expect.poll(() => page.evaluate(() => CSS.highlights.has("thread-find"))).toBe(false);
  await page.evaluate(() => window.transcriptLayout.find(true));
  await input.fill("kk");
  await check("kk");
});

test("keeps scroll position completely still while scrolled up in a windowed active thread as entries append", async ({ page }) => {
  await open(page);
  await page.evaluate(() => {
    const completedTurn = { id: "turn-1", status: "completed" as const, startedAt: 1_000, completedAt: 931_000, durationMs: 930_000 };
    const activeTurn = { id: "turn-2", status: "in_progress" as const, startedAt: Date.now() - 60_000 };
    const entries: AppServerThreadEntry[] = [
      ...Array.from({ length: 10 }, (_, i) => ({
        type: "message" as const,
        id: `earlier-${i}`,
        role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
        text: `Earlier turn message ${i}\n\n${"Paragraph context for earlier turn. ".repeat(6)}`,
        turn: { id: `turn-earlier-${Math.floor(i / 2)}`, status: "completed" as const },
      })),
      {
        type: "message" as const,
        id: "prompt-main",
        role: "user" as const,
        text: "Fix Codex thread/closed unknown notification warning.\n\nThis task's steps are a to-do card on this thread with the key \"plan\".",
        turn: completedTurn,
      },
      ...Array.from({ length: 119 }, (_, i) => ({
        type: "activity" as const,
        id: `tool-${i}`,
        summary: `Inspected file ${i}`,
        status: "completed" as const,
        details: [{ id: `detail-${i}`, kind: "read" as const, label: `Read file ${i}` }],
        turn: completedTurn,
      })),
      {
        type: "message" as const,
        id: "audit-answer",
        role: "assistant" as const,
        phase: "final" as const,
        text: Array.from({ length: 14 }, (_, i) => `### Section ${i + 1}\n\nDetailed audit finding ${i + 1} with code references and analysis.`).join("\n\n"),
        turn: completedTurn,
      },
      ...Array.from({ length: 30 }, (_, i) => ({
        type: "message" as const,
        id: `active-msg-${i}`,
        role: "assistant" as const,
        text: `Follow-up note ${i}\n\n${"Additional streamed context. ".repeat(4)}`,
        turn: activeTurn,
      })),
    ];
    window.transcriptLayout.renderEntries(entries, {
      height: 460,
      activeTurnId: activeTurn.id,
      activeTurnStartedAt: activeTurn.startedAt,
      pendingStatusText: "Working",
      useWindow: true,
    });
  });

  const list = page.locator(".transcript-list__items");
  await expect(list.locator('[data-entry-id="active-msg-29"]')).toBeInViewport();

  // Scroll up to read the audit-answer message (past the default window boundary).
  await list.evaluate(async (scroller) => {
    scroller.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -120 }));
    scroller.scrollTop = 0;
    scroller.dispatchEvent(new Event("scroll"));
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });

  // Scroll until audit-answer is visible in the viewport.
  await expect.poll(async () => {
    return list.evaluate((scroller) => {
      const target = scroller.querySelector<HTMLElement>('[data-entry-id="audit-answer"]');
      if (target) return true;
      scroller.scrollTop = 0;
      scroller.dispatchEvent(new Event("scroll"));
      return false;
    });
  }).toBe(true);

  const baseline = await list.evaluate(async (scroller) => {
    const target = scroller.querySelector<HTMLElement>('[data-entry-id="audit-answer"]')!;
    scroller.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -40 }));
    scroller.scrollTop += target.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 40;
    scroller.dispatchEvent(new Event("scroll"));
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const rect = target.getBoundingClientRect();
    return {
      top: rect.top - scroller.getBoundingClientRect().top,
      scrollTop: scroller.scrollTop,
    };
  });

  // Append 25 new messages and tool updates at the bottom while scrolled up.
  for (let i = 0; i < 25; i++) {
    const after = await page.evaluate(async (idx) => {
      window.transcriptLayout.appendEntry({
        type: "message",
        id: `live-append-${idx}`,
        role: "assistant",
        text: `Live appended message ${idx}\n\n${"Active work output line. ".repeat(8)}`,
        turn: { id: "turn-2", status: "in_progress" },
      });
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const scroller = document.querySelector<HTMLElement>(".transcript-list__items")!;
      const target = scroller.querySelector<HTMLElement>('[data-entry-id="audit-answer"]');
      return {
        mounted: Boolean(target),
        top: target ? target.getBoundingClientRect().top - scroller.getBoundingClientRect().top : null,
        scrollTop: scroller.scrollTop,
      };
    }, i);
    expect(after.mounted, `append ${i}: audit-answer must remain mounted`).toBe(true);
    expect(Math.abs((after.top ?? 9999) - baseline.top), `append ${i}: visual position shifted`).toBeLessThan(1);
    expect(Math.abs(after.scrollTop - baseline.scrollTop), `append ${i}: scrollTop moved`).toBeLessThan(1);
  }
});

test("keeps scroll position still when crossing the virtualization threshold (24 -> 25 rows) while scrolled up", async ({ page }) => {
  await open(page);
  await page.evaluate(() => {
    const entries: AppServerThreadEntry[] = Array.from({ length: 24 }, (_, i) => ({
      type: "message",
      id: `row-${i}`,
      role: i % 2 === 0 ? "user" : "assistant",
      text: `Row ${i}\n\n${"Tall variable content to diverge from estimated stride. ".repeat((i % 5) * 8 + 2)}`,
    }));
    window.transcriptLayout.renderEntries(entries, { height: 420, pendingStatusText: "Working" });
  });

  const list = page.locator(".transcript-list__items");
  const baseline = await list.evaluate(async (scroller) => {
    const target = scroller.querySelector<HTMLElement>('[data-entry-id="row-3"]')!;
    const box = target.firstElementChild ?? target;
    scroller.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -100 }));
    scroller.scrollTop += box.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 36;
    scroller.dispatchEvent(new Event("scroll"));
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    return {
      top: box.getBoundingClientRect().top - scroller.getBoundingClientRect().top,
      scrollTop: scroller.scrollTop,
    };
  });
  expect(baseline.top).toBeGreaterThanOrEqual(0);
  expect(baseline.top).toBeLessThan(200);

  // Cross 24 -> 25 (enables virtualization) and keep appending through 32.
  for (let i = 24; i < 32; i++) {
    const after = await page.evaluate(async (idx) => {
      window.transcriptLayout.appendEntry({
        type: "message",
        id: `row-${idx}`,
        role: "assistant",
        text: `Appended row ${idx}\n\n${"More streamed text. ".repeat(12)}`,
      });
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const scroller = document.querySelector<HTMLElement>(".transcript-list__items")!;
      const target = scroller.querySelector<HTMLElement>('[data-entry-id="row-3"]');
      const box = target ? (target.firstElementChild ?? target) : null;
      return {
        mounted: Boolean(target),
        top: box ? box.getBoundingClientRect().top - scroller.getBoundingClientRect().top : null,
        scrollTop: scroller.scrollTop,
      };
    }, i);
    expect(after.mounted, `append ${i}: row-3 must stay mounted`).toBe(true);
    expect(Math.abs((after.top ?? 9999) - baseline.top), `append ${i}: row-3 shifted on screen`).toBeLessThan(1);
    expect(Math.abs(after.scrollTop - baseline.scrollTop), `append ${i}: scrollTop shifted`).toBeLessThan(1);
  }
});

test("keeps scroll position still in a virtualized transcript during bottom appends and streaming edits", async ({ page }) => {
  await open(page);
  await page.evaluate(() => {
    const entries: AppServerThreadEntry[] = Array.from({ length: 80 }, (_, i) => ({
      type: "message",
      id: `vrow-${i}`,
      role: i % 2 === 0 ? "user" : "assistant",
      text: `Message ${i}\n\n${"Variable height markdown paragraph content. ".repeat((i % 7) * 6 + 1)}`,
    }));
    window.transcriptLayout.renderEntries(entries, { height: 420, pendingStatusText: "Working" });
  });

  const list = page.locator(".transcript-list__items");
  await expect(list.locator('[data-entry-id="vrow-79"]')).toBeInViewport();

  // Scroll up to the middle (unmeasured rows above).
  await list.evaluate(async (scroller) => {
    scroller.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -120 }));
    scroller.scrollTop = scroller.scrollHeight * 0.4;
    scroller.dispatchEvent(new Event("scroll"));
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });

  const baseline = await list.evaluate((scroller) => {
    const scrollerTop = scroller.getBoundingClientRect().top;
    const rows = [...scroller.querySelectorAll<HTMLElement>("[data-entry-id]")];
    const visible = rows.find((r) => {
      const box = r.getBoundingClientRect();
      return box.bottom > scrollerTop + 20 && box.top < scrollerTop + scroller.clientHeight - 20;
    })!;
    return {
      entryId: visible.dataset.entryId!,
      top: visible.getBoundingClientRect().top - scrollerTop,
      scrollTop: scroller.scrollTop,
    };
  });

  for (let i = 0; i < 15; i++) {
    const after = await page.evaluate(async ({ idx, entryId }) => {
      window.transcriptLayout.editReply(`\n\nChunk ${idx} with several lines of markdown output.\n- bullet ${idx}`);
      if (idx % 3 === 2) {
        window.transcriptLayout.appendEntry({
          type: "message",
          id: `vrow-live-${idx}`,
          role: "assistant",
          text: `Live reply ${idx}\n\n${"More text ".repeat(20)}`,
        });
      }
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const scroller = document.querySelector<HTMLElement>(".transcript-list__items")!;
      const target = scroller.querySelector<HTMLElement>(`[data-entry-id="${entryId}"]`);
      return {
        mounted: Boolean(target),
        top: target ? target.getBoundingClientRect().top - scroller.getBoundingClientRect().top : null,
        scrollTop: scroller.scrollTop,
      };
    }, { idx: i, entryId: baseline.entryId });
    expect(after.mounted, `step ${i}: ${baseline.entryId} must remain mounted`).toBe(true);
    expect(Math.abs((after.top ?? 9999) - baseline.top), `step ${i}: visual top moved`).toBeLessThan(1);
    expect(Math.abs(after.scrollTop - baseline.scrollTop), `step ${i}: scrollTop moved`).toBeLessThan(1);
  }
});

test("stays scrolled up on overlay-scrollbar drag or focused-child PageUp during concurrent appends", async ({ page }) => {
  await open(page);
  for (const method of ["overlayScrollbar", "focusedChildPageUp"] as const) {
    await page.evaluate(() => {
      const entries: AppServerThreadEntry[] = Array.from({ length: 40 }, (_, i) =>
        i === 38
          ? {
              type: "activity",
              id: "focusable-activity",
              summary: "Ran check",
              status: "completed",
              details: [{ id: "d-1", kind: "read", label: "Read file" }],
            }
          : {
              type: "message",
              id: `drag-${i}`,
              role: i % 2 === 0 ? "user" : "assistant",
              text: `Message ${i}\n\n${"Content line ".repeat(10)}`,
            },
      );
      window.transcriptLayout.renderEntries(entries, { height: 400, pendingStatusText: "Working" });
    });

    const list = page.locator(".transcript-list__items");
    await expect(list.locator('[data-entry-id="drag-39"]')).toBeInViewport();

    const settled = await list.evaluate(async (scroller, mode) => {
      const rect = scroller.getBoundingClientRect();
      const scrollTopBeforeAppend = scroller.scrollTop;
      if (mode === "overlayScrollbar") {
        scroller.dispatchEvent(new PointerEvent("pointerdown", {
          bubbles: true,
          clientX: rect.right - 6,
          clientY: rect.top + 80,
        }));
      } else {
        const button = scroller.querySelector<HTMLElement>('[data-entry-id="focusable-activity"] button')!;
        button.focus();
        button.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "PageUp" }));
      }
      // Concurrent append grows scrollHeight right after the gesture starts.
      // Without bottom-glue detachment, appendEntry snaps scrollTop forward.
      window.transcriptLayout.appendEntry({
        type: "message",
        id: `concurrent-${mode}`,
        role: "assistant",
        text: "Concurrent streamed reply\n\n".repeat(12),
      });
      const scrollTopAfterAppend = scroller.scrollTop;
      // Grow a trailing element in the DOM without running a React commit so
      // syncScrollState also sees `resized === true` on the subsequent scroll.
      const appended = scroller.querySelector<HTMLElement>(`[data-entry-id="concurrent-${mode}"]`);
      if (appended) appended.style.minHeight = "480px";
      const targetTop = Math.floor((scroller.scrollHeight - scroller.clientHeight) * 0.35);
      scroller.scrollTop = targetTop;
      scroller.dispatchEvent(new Event("scroll"));
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return {
        scrollTopBeforeAppend,
        scrollTopAfterAppend,
        scrollTop: scroller.scrollTop,
        maxScroll: scroller.scrollHeight - scroller.clientHeight,
      };
    }, method);

    expect(
      settled.scrollTopAfterAppend,
      `${method}: appendEntry must not snap scrollTop forward after gesture detached glue`,
    ).toBeLessThanOrEqual(settled.scrollTopBeforeAppend + 1);
    expect(settled.scrollTop, `${method} must stay scrolled up`).toBeLessThan(settled.maxScroll - 100);
  }
});

// Message actions sit in a row UNDER each message, as in bb, t3code and
// Claude: at the bubble's end edge under a message you typed, at the start
// edge under an answer. The row never covers another entry, and while you
// read a long answer whose end is out of view, its Copy stays in view and
// clickable. Before this, your controls floated to the left of the bubble
// and an answer's Copy hung below its last line, off screen. A hidden row
// pins nowhere, so it never takes the pointer over the text.
for (const useWindow of [false, true]) {
  test(`message actions sit under each message and stay reachable on a long answer${useWindow ? " (windowed)" : ""}`, async ({ page }) => {
    await open(page);
    await page.evaluate((useWindow) => {
      const turn = { id: "turn-actions", status: "completed" as const, startedAt: 1_000, completedAt: 9_000 };
      const longAnswer = Array.from(
        { length: 40 },
        (_, index) => `Paragraph ${index + 1} of the summary, long enough to wrap across the transcript column at this width.`,
      ).join("\n\n");
      window.transcriptLayout.renderEntries([
        { type: "message", id: "ask", role: "user", text: "Summarize the delivery loop changes.", turn, createdAt: 1_000 },
        { type: "message", id: "long-answer", role: "assistant", phase: "final", text: longAnswer, turn, createdAt: 8_000 },
        {
          type: "message",
          id: "follow-up",
          role: "user",
          text: "Now check the reconciliation path and the cancellation path, and tell me which one owns the worktree cleanup.",
          createdAt: 9_500,
        },
        { type: "message", id: "short-answer", role: "assistant", phase: "final", text: "The reconciliation path owns it.", createdAt: 9_800 },
      ], { height: 560, useWindow });
    }, useWindow);
    const scroller = page.locator(".transcript-list__items");

    // Every article on screen, by entry id, so a row can be checked against
    // all the others.
    const geometry = (id: string) => page.evaluate((id) => {
      const box = (element: Element | null | undefined) => {
        if (!element) return undefined;
        const rect = element.getBoundingClientRect();
        return { top: rect.top, right: rect.right, bottom: rect.bottom, left: rect.left };
      };
      const articles = [...document.querySelectorAll(`[data-entry-id="${id}"] article.transcript-message`)];
      const last = articles.at(-1);
      const row = last?.querySelector(":scope > .transcript-message__controls, :scope > .transcript-message__answer-actions");
      const copy = row?.querySelector<HTMLElement>("[aria-label='Copy message']");
      const copyBox = box(copy);
      const hit = copyBox
        ? document.elementFromPoint((copyBox.left + copyBox.right) / 2, (copyBox.top + copyBox.bottom) / 2)
        : null;
      const others = [...document.querySelectorAll("article.transcript-message")]
        .filter((article) => !articles.includes(article))
        .map((article) => box(article)!);
      return {
        message: box(last),
        text: box(last?.querySelector(".transcript-message__text")),
        row: box(row),
        rowZ: row ? Number(getComputedStyle(row).zIndex) || 0 : 0,
        fadeZ: Number(getComputedStyle(document.querySelector(".transcript-list__fade--bottom")!).zIndex),
        copyHit: Boolean(copy && hit && copy.contains(hit)),
        others,
        scroller: box(document.querySelector(".transcript-list__items")),
      };
    }, id);
    const overlaps = (a: { top: number; right: number; bottom: number; left: number }, b: typeof a) =>
      Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5
      && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5;

    // Your messages: under the bubble, at its end edge, covering nothing.
    for (const id of ["ask", "follow-up"]) {
      const bubble = page.locator(`[data-entry-id="${id}"] article.transcript-message--user`);
      await bubble.scrollIntoViewIfNeeded();
      await bubble.hover();
      const g = await geometry(id);
      expect(g.row, `${id}: has an action row`).toBeDefined();
      expect(g.row!.top, `${id}: row sits under the bubble`).toBeGreaterThanOrEqual(g.message!.bottom);
      expect(Math.abs(g.row!.right - g.message!.right), `${id}: row ends at the bubble's end edge`).toBeLessThanOrEqual(1);
      expect(g.row!.left, `${id}: row stays within the bubble's width`).toBeGreaterThanOrEqual(g.message!.left);
      expect(g.copyHit, `${id}: Copy is clickable`).toBe(true);
      for (const other of g.others) {
        expect(overlaps(g.row!, other), `${id}: row covers another message`).toBe(false);
      }
    }

    // A long answer read from its middle: Copy is in view and clickable.
    await scroller.evaluate((element) => {
      const answer = element.querySelector<HTMLElement>('[data-entry-id="long-answer"] article')!;
      element.scrollTop += answer.getBoundingClientRect().top - element.getBoundingClientRect().top - 40;
    });
    // Hidden, the row pins nowhere: the text where it would pin, at the
    // bottom-left of the view, stays the pointer's.
    await page.mouse.move(1_500, 1_500);
    const underHiddenRow = await scroller.evaluate((element) => {
      const box = element.getBoundingClientRect();
      // 14px into the rows, past the scroller's left padding, which grows
      // to make room for the turn outline in a narrow pane.
      const padding = Number.parseFloat(getComputedStyle(element).paddingLeft);
      const hit = document.elementFromPoint(box.left + padding + 14, box.bottom - 14);
      return {
        inRow: Boolean(hit?.closest(".transcript-message__answer-actions")),
        inAnswer: Boolean(hit?.closest('[data-entry-id="long-answer"]')),
      };
    });
    expect(underHiddenRow, "a hidden row leaves the text under it to the pointer").toEqual({ inRow: false, inAnswer: true });
    const answer = page.locator('[data-entry-id="long-answer"] article.transcript-message--assistant').last();
    await answer.hover({ position: { x: 200, y: 200 } });
    await expect(answer.locator(".transcript-message__answer-actions")).toHaveCSS("opacity", "1");
    const reading = await geometry("long-answer");
    expect(reading.message!.bottom, "the answer runs past the view").toBeGreaterThan(reading.scroller!.bottom);
    expect(reading.row!.top, "Copy is in view").toBeGreaterThanOrEqual(reading.scroller!.top);
    expect(reading.row!.bottom, "Copy is in view").toBeLessThanOrEqual(reading.scroller!.bottom);
    expect(reading.rowZ, "Copy rides above the bottom fade").toBeGreaterThan(reading.fadeZ);
    expect(reading.copyHit, "Copy is clickable over the answer").toBe(true);

    // Each answer, read to its end: the row sits under its text, at the
    // start edge, covering no other message.
    for (const id of ["long-answer", "short-answer"]) {
      const last = page.locator(`[data-entry-id="${id}"] article.transcript-message--assistant`).last();
      await last.evaluate((element) => element.scrollIntoView({ block: "end" }));
      await scroller.evaluate((element) => { element.scrollTop += 40; });
      // Point at its last line, so the hover does not scroll the answer.
      const lastBox = (await last.boundingBox())!;
      await last.hover({ position: { x: 20, y: lastBox.height - 34 } });
      const g = await geometry(id);
      expect(g.row!.top, `${id}: row sits under the text`).toBeGreaterThanOrEqual(g.text!.bottom);
      expect(Math.abs(g.row!.left - g.text!.left), `${id}: row starts at the text's edge`).toBeLessThanOrEqual(1);
      expect(g.copyHit, `${id}: Copy is clickable`).toBe(true);
      for (const other of g.others) {
        expect(overlaps(g.row!, other), `${id}: row covers another message`).toBe(false);
      }
    }
  });
}

// An answer split around a wide table keeps its Copy under its last segment,
// and hovering any segment shows it.
for (const useWindow of [false, true]) {
  test(`a split answer's Copy shows from any segment${useWindow ? " (windowed)" : ""}`, async ({ page }) => {
    await open(page);
    await page.evaluate((useWindow) => {
      const turn = { id: "turn-split", status: "completed" as const, startedAt: 1_000, completedAt: 9_000 };
      const intro = Array.from(
        { length: 24 },
        (_, index) => `Finding ${index + 1}: the harness setup differs by platform and by sign-in method.`,
      ).join("\n\n");
      const table = [
        "| Harness | Executable | Install | First run |",
        "|---|---|---|---|",
        "| Alpha | `alpha` | Shell installer | Browser sign-in |",
        "| Beta | `beta` | Package manager | API key |",
      ].join("\n");
      window.transcriptLayout.renderEntries([
        { type: "message", id: "ask", role: "user", text: "Compare the harnesses.", turn, createdAt: 1_000 },
        {
          type: "message",
          id: "split-answer",
          role: "assistant",
          phase: "final",
          text: `${intro}\n\n${table}\n\nKeep the matrix scrollable.`,
          turn,
          createdAt: 8_000,
        },
      ], { height: 560, useWindow });
    }, useWindow);
    const scroller = page.locator(".transcript-list__items");
    const segments = page.locator('[data-entry-id="split-answer"] article.transcript-message');
    await expect(segments).toHaveCount(3);
    const row = segments.last().locator(":scope > .transcript-message__answer-actions");
    await expect(segments.first().locator(".transcript-message__answer-actions")).toHaveCount(0);

    // Read the intro from its top: hovering it shows the Copy under the
    // last segment.
    await scroller.evaluate((element) => {
      const answer = element.querySelector<HTMLElement>('[data-entry-id="split-answer"] article')!;
      element.scrollTop += answer.getBoundingClientRect().top - element.getBoundingClientRect().top - 40;
    });
    await page.mouse.move(1_500, 1_500);
    await expect(row).toHaveCSS("opacity", "0");
    await segments.first().hover({ position: { x: 200, y: 60 } });
    await expect(row).toHaveCSS("opacity", "1");
    await segments.last().evaluate((element) => element.scrollIntoView({ block: "end" }));
    await segments.last().hover({ position: { x: 20, y: 4 } });
    const copy = row.getByRole("button", { name: "Copy message" });
    const box = (await copy.boundingBox())!;
    const hit = await page.evaluate(({ x, y }) => {
      const element = document.elementFromPoint(x, y);
      return element?.closest("[aria-label='Copy message']") !== null;
    }, { x: box.x + box.width / 2, y: box.y + box.height / 2 });
    expect(hit, "Copy under the last segment is clickable").toBe(true);
  });
}

// Shrunk from the action-row model search. A message split around a wide
// table draws one article per segment and its row sits under the last one;
// hovering any segment must show it. Both failed before useSegmentReveal:
// the row keyed on its own article's hover, and your rewind and copy sat
// under the first segment.
const SPLIT_TABLE = [
  "| Harness | Executable | Install | First run |",
  "|---|---|---|---|",
  "| Alpha | `alpha` | Shell installer | Browser sign-in |",
].join("\n");

for (const useWindow of [false, true]) {
  test(`a split commentary in an open work group shows its Copy from its first segment${useWindow ? " (windowed)" : ""}`, async ({ page }) => {
    await open(page);
    await page.evaluate(({ useWindow, table }) => {
      const turn = { id: "turn-work", status: "completed" as const, startedAt: 1_000, completedAt: 9_000 };
      window.transcriptLayout.renderEntries([
        { type: "message", id: "ask", role: "user", text: "Check the harnesses.", turn, createdAt: 1_000 },
        { type: "message", id: "note", role: "assistant", phase: "commentary", text: `Comparing them.\n\n${table}\n\nAlpha needs a browser.`, turn, createdAt: 2_000 },
        { type: "activity", id: "check", turn, summary: "Ran the check", status: "completed", details: [] },
        { type: "message", id: "done", role: "assistant", phase: "final", text: "Done.", turn, createdAt: 3_000 },
      ], { height: 560, useWindow });
    }, { useWindow, table: SPLIT_TABLE });
    await page.locator(".transcript-work-phase-group__toggle[aria-expanded='false']").click();
    const segments = page.locator(".transcript-work-phase-group article.transcript-message");
    await expect(segments).toHaveCount(3);
    const row = segments.last().locator(":scope > .transcript-message__answer-actions");
    await page.mouse.move(1_500, 1_500);
    await expect(row).toHaveCSS("opacity", "0");
    await segments.first().hover({ position: { x: 30, y: 8 } });
    await expect(row).toHaveCSS("opacity", "1");
    // Only this message's row: the final answer after the group stays hidden.
    await expect(page.locator('[data-entry-id="done"] .transcript-message__answer-actions')).toHaveCSS("opacity", "0");
  });

  test(`your message split around a wide table keeps rewind and copy under its last segment${useWindow ? " (windowed)" : ""}`, async ({ page }) => {
    await open(page);
    await page.evaluate(({ useWindow, table }) => {
      window.transcriptLayout.renderEntries([
        { type: "message", id: "paste", role: "user", text: `Here is the matrix.\n\n${table}\n\nWhich one should we pick?`, createdAt: 1_000 },
        { type: "message", id: "reply", role: "assistant", phase: "final", text: "Alpha.", createdAt: 2_000 },
      ], { height: 560, useWindow });
    }, { useWindow, table: SPLIT_TABLE });
    const segments = page.locator('[data-entry-id="paste"] article.transcript-message');
    await expect(segments).toHaveCount(3);
    await expect(segments.first().locator(".transcript-message__controls")).toHaveCount(0);
    const copy = segments.last().locator(":scope > .transcript-message__controls [aria-label='Copy message']");
    await expect(copy).toHaveCount(1);
    const bubble = (await segments.last().boundingBox())!;
    const copyBox = (await copy.boundingBox())!;
    expect(copyBox.y, "Copy sits under the last segment").toBeGreaterThanOrEqual(bubble.y + bubble.height);
    await page.mouse.move(1_500, 1_500);
    await expect(copy).toHaveCSS("opacity", "0");
    await segments.first().hover({ position: { x: 30, y: 8 } });
    await expect(copy).toHaveCSS("opacity", "1");
  });
}

// Your side's time sits in the row under the bubble, first, with rewind and
// copy, and the whole row shows only on hover, as an answer's row does.
// Before, the time was tucked into the bubble's last line and always shown.
for (const useWindow of [false, true]) {
  test(`your row shows its time, rewind and copy together on hover${useWindow ? " (windowed)" : ""}`, async ({ page }) => {
    await open(page);
    const image = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"/>').toString("base64")}`;
    await page.evaluate(({ useWindow, table, image }) => {
      window.transcriptLayout.renderEntries([
        { type: "message", id: "typed", role: "user", text: "Ship it once CI is green.", createdAt: 1_000_000 },
        { type: "message", id: "reply", role: "assistant", phase: "final", text: "Will do.", createdAt: 1_060_000 },
        {
          type: "message",
          id: "shot",
          role: "user",
          text: `Here is the matrix.\n\n${table}\n\nWhich one?`,
          parts: [
            { type: "text", text: `Here is the matrix.\n\n${table}\n\nWhich one?` },
            { type: "image", url: image, alt: "Matrix screenshot" },
          ],
          createdAt: 1_120_000,
        },
      ], { height: 700, useWindow });
    }, { useWindow, table: SPLIT_TABLE, image });

    // A message you typed: no time in the bubble; the row leads with it.
    const bubble = page.locator('[data-entry-id="typed"] article.transcript-message--user');
    const row = bubble.locator(":scope > .transcript-message__controls");
    await expect(bubble.locator(".transcript-message__text time")).toHaveCount(0);
    await expect(row.locator(":scope > *").first()).toHaveJSProperty("tagName", "TIME");
    await page.mouse.move(1_500, 1_500);
    await expect(row.locator("time")).toHaveCSS("opacity", "0");
    await expect(row.getByRole("button", { name: "Copy message" })).toHaveCSS("opacity", "0");
    await bubble.hover();
    await expect(row.locator("time")).toHaveCSS("opacity", "1");
    await expect(row.getByRole("button", { name: "Copy message" })).toHaveCSS("opacity", "1");
    const bubbleBox = (await bubble.boundingBox())!;
    const timeBox = (await row.locator("time").boundingBox())!;
    expect(timeBox.y, "the time sits under the bubble").toBeGreaterThanOrEqual(bubbleBox.y + bubbleBox.height);

    // Images above a text split around a wide table: the row sits under the
    // last text segment, and hovering the first shows it.
    const segments = page.locator('[data-entry-id="shot"] article.transcript-message');
    await expect(segments).toHaveCount(3);
    await expect(segments.first().locator(".transcript-message__controls")).toHaveCount(0);
    const lastRow = segments.last().locator(":scope > .transcript-message__controls");
    await expect(lastRow.locator("time")).toHaveCount(1);
    await page.mouse.move(1_500, 1_500);
    await segments.first().scrollIntoViewIfNeeded();
    await segments.first().hover({ position: { x: 30, y: 8 } });
    await expect(lastRow.locator("time")).toHaveCSS("opacity", "1");
    await expect(lastRow.getByRole("button", { name: "Copy message" })).toHaveCSS("opacity", "1");
  });
}

// Your prompt, then the open "Working" group of the turn it started. The
// group's header is sticky and carries an opaque surface; at rest that
// surface reached 4px up and painted over the foot of your row's buttons
// (and their focus ring), which hang to the very top of the next entry.
async function largestPixelDifference(page: Page, left: Buffer, right: Buffer): Promise<number> {
  return page.evaluate(async (sources) => {
    const pixels = await Promise.all(sources.map(async (source) => {
      const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${source}`)).blob());
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const context = canvas.getContext("2d")!;
      context.drawImage(bitmap, 0, 0);
      return context.getImageData(0, 0, bitmap.width, bitmap.height).data;
    }));
    let largest = 0;
    for (let index = 0; index < pixels[0]!.length; index += 1) {
      largest = Math.max(largest, Math.abs(pixels[0]![index]! - pixels[1]![index]!));
    }
    return largest;
  }, [left.toString("base64"), right.toString("base64")]);
}

// The buttons ease their colors in over 120ms; read them once that ends.
async function settled(button: Locator) {
  await expect.poll(() => button.evaluate((element) => element.getAnimations().length)).toBe(0);
}

async function renderPromptBeforeWork(page: Page, useWindow: boolean) {
  await page.evaluate((useWindow) => {
    const turn = { id: "turn-live", status: "in_progress" as const, startedAt: 1_000 };
    window.transcriptLayout.renderEntries([
      { type: "message", id: "ask", role: "user", text: "Make a PR", turn, createdAt: 1_000 },
      { type: "message", id: "note", role: "assistant", phase: "commentary", text: "I'll verify the branch first.", turn, createdAt: 2_000 },
      { type: "activity", id: "cmds", turn, summary: "Ran 3 commands", status: "completed", details: [] },
    ], {
      height: 560,
      activeTurnId: "turn-live",
      activeTurnStartedAt: 1_000,
      rewind: { messageIds: ["ask"], disabledReason: "Wait for the active turn to finish before rewinding" },
      useWindow,
    });
  }, useWindow);
  await expect(page.locator(".transcript-work-phase-group[data-expanded='true']")).toHaveCount(1);
  return page.locator('[data-entry-id="ask"] article.transcript-message--user');
}

for (const useWindow of [false, true]) {
  test(`nothing in the next entry paints over your row's buttons${useWindow ? " (windowed)" : ""}`, async ({ page }) => {
    await open(page);
    const bubble = await renderPromptBeforeWork(page, useWindow);
    const row = bubble.locator(":scope > .transcript-message__controls");
    const next = page.locator(".transcript-work-phase-group");
    // The oracle: the row's pixels are the same with the next entry hidden.
    // `visibility` keeps layout, so only what the entry paints can differ.
    const unchangedWithoutNext = async (button: Locator, state: string) => {
      await settled(button);
      const box = (await button.boundingBox())!;
      // The button's own box, where its frame and (inset) focus ring draw;
      // past it, the next entry's own top edge is fair game.
      const clip = { x: box.x, y: box.y, width: box.width, height: box.height };
      const shown = await page.screenshot({ clip, animations: "disabled" });
      await next.evaluate((element) => { element.style.visibility = "hidden"; });
      const hidden = await page.screenshot({ clip, animations: "disabled" });
      await next.evaluate((element) => { element.style.visibility = ""; });
      // Rasterizing the SVG icon twice can differ by a level or two; a
      // surface painted over the frame or ring differs by tens.
      expect(await largestPixelDifference(page, shown, hidden), `${state}: the next entry paints over it`)
        .toBeLessThanOrEqual(4);
    };
    const copy = row.getByRole("button", { name: "Copy message" });
    const rewind = row.locator(".transcript-rewind-button");
    await bubble.hover();
    await copy.hover();
    await expect(copy).toHaveCSS("opacity", "1");
    await unchangedWithoutNext(copy, "hovered Copy");
    await rewind.hover();
    await unchangedWithoutNext(rewind, "hovered Rewind");
    await page.mouse.move(1_500, 1_500);
    await copy.focus();
    await expect(copy).toHaveAttribute("data-focus-origin", "keyboard");
    await unchangedWithoutNext(copy, "focused Copy");
    // The ring itself stays above the next entry, which paints over it.
    const ringReach = await copy.evaluate((element) => {
      const style = getComputedStyle(element);
      return parseFloat(style.outlineOffset) + parseFloat(style.outlineWidth);
    });
    const copyBox = (await copy.boundingBox())!;
    const nextTop = (await next.boundingBox())!.y;
    expect(copyBox.y + copyBox.height + ringReach, "the focus ring ends above the next entry").toBeLessThanOrEqual(nextTop + 0.5);
  });
}

// The same reach from an open activity row's pinned header, the other
// sticky surface that can follow your prompt directly.
test("an open activity under your prompt does not paint over your row's Copy", async ({ page }) => {
  await open(page);
  await page.evaluate(() => {
    window.transcriptLayout.renderEntries([
      { type: "message", id: "ask", role: "user", text: "Check the build", createdAt: 1_000 },
      {
        type: "activity",
        id: "build",
        summary: "Ran the build",
        status: "completed",
        details: [{ kind: "command", id: "build-command", label: "pnpm build" }],
      },
    ], { height: 560, rewind: { messageIds: ["ask"] } });
  });
  const activity = page.locator('[data-entry-id="build"] .transcript-activity').first();
  await activity.locator(".transcript-activity__toggle").first().click();
  await expect(activity).toHaveAttribute("data-expanded", "true");
  const bubble = page.locator('[data-entry-id="ask"] article.transcript-message--user');
  const copy = bubble.locator(":scope > .transcript-message__controls").getByRole("button", { name: "Copy message" });
  const activityBox = (await activity.boundingBox())!;
  await bubble.hover();
  await copy.hover();
  await settled(copy);
  const box = (await copy.boundingBox())!;
  expect(activityBox.y - (box.y + box.height), "the activity starts right under the row").toBeLessThan(4);
  const clip = { x: box.x, y: box.y, width: box.width, height: box.height };
  const shown = await page.screenshot({ clip, animations: "disabled" });
  await activity.evaluate((element) => { element.style.visibility = "hidden"; });
  const hidden = await page.screenshot({ clip, animations: "disabled" });
  expect(await largestPixelDifference(page, shown, hidden), "the activity paints over Copy").toBeLessThanOrEqual(4);
});

// Rewind waits for the running turn. It stays a ghost beside Copy at rest,
// and the pointer still finds it, so its reason (the title) has somewhere to
// come from; the accent is Copy's, for a control that will act. Before, it
// sat framed at rest and nothing changed under the pointer.
test("an unavailable rewind is a ghost at rest and answers the pointer without the accent", async ({ page }) => {
  await open(page);
  const bubble = await renderPromptBeforeWork(page, false);
  const row = bubble.locator(":scope > .transcript-message__controls");
  const copy = row.getByRole("button", { name: "Copy message" });
  const rewind = row.locator(".transcript-rewind-button");
  await expect(rewind).toHaveAttribute("aria-disabled", "true");
  await expect(rewind).toHaveAttribute("title", "Wait for the active turn to finish before rewinding");
  const look = (locator: Locator) => locator.evaluate((element) => {
    const style = getComputedStyle(element);
    return { border: style.borderTopColor, background: style.backgroundColor, color: style.color };
  });
  await bubble.hover();
  await settled(copy);
  await settled(rewind);
  const copyAtRest = await look(copy);
  const rewindAtRest = await look(rewind);
  expect(rewindAtRest.border, "frameless like Copy").toBe(copyAtRest.border);
  expect(rewindAtRest.background, "frameless like Copy").toBe(copyAtRest.background);
  expect(rewindAtRest.color, "dimmer than an available control").not.toBe(copyAtRest.color);

  await rewind.hover();
  await settled(rewind);
  const rewindHovered = await look(rewind);
  expect(rewindHovered.border, "a frame under the pointer").not.toBe(rewindAtRest.border);
  await copy.hover();
  await settled(copy);
  const copyHovered = await look(copy);
  expect(rewindHovered.border, "not Copy's accent").not.toBe(copyHovered.border);
  expect(rewindHovered.color, "not Copy's accent").not.toBe(copyHovered.color);
});

test("fills a bounded history gap only on demand and keeps both actions reachable", async ({ page }) => {
  await open(page);
  const earlier = page.getByRole("button", { name: "Load earlier" });
  for (const [width, theme] of [[650, "dark"], [1440, "light"]] as const) {
    await page.setViewportSize({ width, height: 720 });
    await page.evaluate(async theme => {
      window.transcriptLayout.renderEntries([
        { type: "message", role: "assistant", text: "Answer", id: "one" },
      ], { gap: true, theme });
      document.querySelector<HTMLElement>(".transcript-panel")!.style.width = theme === "dark" ? "296px" : "750px";
      await document.fonts.ready;
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    }, theme);
    expect(await page.evaluate(() => window.transcriptLayout.reads())).toEqual([]);
    await page.getByRole("list").focus();
    await page.keyboard.press("Tab");
    await expect(earlier).toBeFocused();
    const { hits, overflow, focus } = await page.evaluate(() => window.transcriptLayout.controls());
    expect(hits.checked).toBe(2);
    expect(overflow.checkedControls).toBeGreaterThan(0);
    expect([...hits.violations, ...overflow.violations, ...focus]).toEqual([]);
    const audit = await runAxeAudit(page, ".transcript-list__gaps");
    expect(audit.violations.map(rule => rule.id)).toEqual([]);
  }
  await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "Load details" }).click();
  expect(await page.evaluate(() => window.transcriptLayout.reads())).toEqual(["older", "details"]);

  // A single upward wheel bump at the top edge arms the hairline without fetching,
  // and a second bump after a short pause loads the earlier page.
  const list = page.getByRole("list");
  await list.dispatchEvent("wheel", { deltaY: -40 });
  await expect(page.getByRole("button", { name: "Scroll up again to load earlier" })).toBeVisible();
  expect(await page.evaluate(() => window.transcriptLayout.reads())).toEqual(["older", "details"]);
  await page.waitForTimeout(220);
  await list.dispatchEvent("wheel", { deltaY: -40 });
  expect(await page.evaluate(() => window.transcriptLayout.reads())).toEqual(["older", "details", "older"]);
});
