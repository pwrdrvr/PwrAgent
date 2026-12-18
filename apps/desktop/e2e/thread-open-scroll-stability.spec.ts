import path from "node:path";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { expect, test, type Locator, type Page } from "./fixtures/electron-test";
import { launchElectronApp } from "./fixtures/electron-app";

const specDir = path.dirname(fileURLToPath(import.meta.url));
const STABILITY_SAMPLE_COUNT = 8;
const STABILITY_SAMPLE_INTERVAL_MS = 125;

test("restores a native Claude transcript after switching threads", async () => {
  const fixturePath = path.resolve(specDir, "fixtures/long-thread-scroll-stability/replay.fixture.json");
  const fixture = JSON.parse(await readFile(fixturePath, "utf8"));
  const threadId = "11111111-1111-4111-8111-111111111111";
  const companionId = "22222222-2222-4222-8222-222222222222";
  const entries = fixture.steps.find((step: { id: string }) => step.id === "thread-read-1").result.entries;
  const app = await launchElectronApp({
    fixturePath,
    windowSize: { width: 1280, height: 720 },
    preLaunchHook: async (homeRoot) => {
      const root = path.join(homeRoot, ".pwragent/profiles/default/state/claude");
      await mkdir(root, { recursive: true });
      for (const [id, title, history] of [
        [threadId, "Claude scroll restoration", entries.slice(-16)],
        [companionId, "Claude companion", entries.slice(-4)],
      ] as const) {
        await writeFile(path.join(root, `${id}.json`), JSON.stringify({
          cwd: homeRoot,
          thread: { id, title, titleSource: "explicit", source: "claude", updatedAt: Date.now(), linkedDirectories: [] },
        }));
        await writeFile(path.join(root, `${id}.jsonl`), history.map((entry: unknown) => JSON.stringify(entry)).join("\n") + "\n");
      }
    },
  });
  try {
    const list = app.window.locator(".transcript-list__items");
    const openThread = async (title: string) => {
      await app.window.getByRole("button", { name: new RegExp(title) }).first().click();
      await expect(app.window.getByRole("heading", { level: 2, name: title, exact: true })).toBeVisible();
      await expect(list.getByText("Long thread message 180: final transcript marker.")).toBeVisible();
    };
    await openThread("Claude scroll restoration");
    await expect.poll(() => distanceFromTranscriptBottom(list)).toBeLessThanOrEqual(1);
    // A Claude read returns the newest page. Scrolling to the top loads the
    // rest, so the viewport saved below is in the whole transcript and not
    // inside the load-older zone, where the prepended page would move it.
    await setTranscriptScrollTop(list, 0);
    await expect(list.locator('[data-entry-id="long-message-165"]')).toBeAttached();
    const metrics = await readScrollMetrics(list);
    expect(metrics.maxScrollTop).toBeGreaterThan(400);
    const saved = await setTranscriptScrollTop(list, metrics.maxScrollTop - 250);
    for (const companion of ["Claude companion", "Short companion thread"]) {
      await app.window.getByRole("button", { name: new RegExp(companion) }).first().click();
      await expect(app.window.getByRole("heading", { level: 2, name: companion, exact: true })).toBeVisible();
      await openThread("Claude scroll restoration");
      const samples = await collectScrollSamples(list);
      expectStableSeries(samples, "native Claude near-bottom viewport restore");
      expect(Math.max(...samples.map((top) => Math.abs(top - saved.scrollTop)))).toBeLessThanOrEqual(4);
    }
    await app.window.getByRole("button", { name: /Claude companion/ }).first().click();
    await app.window.getByRole("button", { name: /Claude scroll restoration/ }).first().click();
    const rapidSamples = await collectScrollSamples(list);
    expect(Math.max(...rapidSamples.map((top) => Math.abs(top - saved.scrollTop)))).toBeLessThanOrEqual(4);
  } finally {
    await app.close();
  }
});

async function collectScrollSamples(locator: Locator, bottom = false) {
  const values: number[] = [];

  for (let index = 0; index < STABILITY_SAMPLE_COUNT; index += 1) {
    values.push(
      await locator.evaluate((element, measureBottom) => Math.round(measureBottom
        ? Math.max(element.scrollHeight - element.clientHeight - element.scrollTop, 0)
        : element.scrollTop), bottom)
    );

    if (index < STABILITY_SAMPLE_COUNT - 1) {
      await locator.page().waitForTimeout(STABILITY_SAMPLE_INTERVAL_MS);
    }
  }

  return values;
}

async function distanceFromTranscriptBottom(locator: Locator) {
  return await locator.evaluate((element) => {
    const maxScrollTop = Math.max(element.scrollHeight - element.clientHeight, 0);
    return Math.round(maxScrollTop - element.scrollTop);
  });
}

async function readScrollMetrics(locator: Locator) {
  return await locator.evaluate((element) => ({
    distanceFromBottom: Math.round(
      Math.max(element.scrollHeight - element.clientHeight - element.scrollTop, 0)
    ),
    maxScrollTop: Math.round(
      Math.max(element.scrollHeight - element.clientHeight, 0)
    ),
    scrollTop: Math.round(element.scrollTop),
  }));
}

async function setTranscriptScrollTop(locator: Locator, targetScrollTop: number) {
  return await locator.evaluate((element, target) => {
    const rect = element.getBoundingClientRect();
    element.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        clientX: rect.right - 2,
        clientY: rect.top + 24,
      })
    );
    element.scrollTop = target;
    element.dispatchEvent(new Event("scroll", { bubbles: true }));

    return {
      distanceFromBottom: Math.round(
        Math.max(element.scrollHeight - element.clientHeight - element.scrollTop, 0)
      ),
      scrollTop: Math.round(element.scrollTop),
    };
  }, targetScrollTop);
}

async function selectCompanionThread(page: Page, transcript: Locator) {
  await page
    .getByRole("button", { name: /Short companion thread/i })
    .first()
    .click();
  await expect(
    page.getByRole("heading", {
      level: 2,
      name: "Short companion thread"
    })
  ).toBeVisible();
  await expect(
    transcript.getByText(
      "Short companion thread message 20: top viewport marker."
    )
  ).toBeVisible();
  await expect(
    transcript.getByText("Long thread message 180: final transcript marker.")
  ).toHaveCount(0);
}

async function selectLongThread(page: Page, transcript: Locator, savedEntryId: string) {
  await page
    .getByRole("button", { name: /Long scroll stability thread/i })
    .first()
    .click();
  await expect(
    page.getByRole("heading", {
      level: 2,
      name: "Long scroll stability thread"
    })
  ).toBeVisible();
  await expect(
    transcript.locator(`[data-entry-id="${savedEntryId}"]`)
  ).toBeInViewport();
  await expect(
    transcript.getByText(
      "Short companion thread message 20: top viewport marker."
    )
  ).toHaveCount(0);
}

function expectStableSeries(values: number[], label: string) {
  const min = Math.min(...values);
  const max = Math.max(...values);
  expect(
    max - min,
    `${label} drifted across samples: ${values.join(", ")}`
  ).toBeLessThanOrEqual(4);
}

test("opens a long transcript without drift and restores saved scroll positions on reselect", async () => {
  const app = await launchElectronApp({
    fixturePath: path.resolve(
      specDir,
      "fixtures/long-thread-scroll-stability/replay.fixture.json"
    ),
    windowSize: {
      width: 1280,
      height: 720,
    },
  });

  try {
    const transcript = app.window.getByRole("region", { name: "Transcript" });
    const list = app.window.locator(".transcript-list__items");

    await test.step("open the long transcript at a stable bottom position", async () => {
      await app.window
        .getByRole("button", { name: /Long scroll stability thread/i })
        .first()
        .click();
      await expect(
        app.window.getByRole("heading", {
          level: 2,
          name: "Long scroll stability thread"
        })
      ).toBeVisible();
      await expect(
        transcript.getByText("Long thread message 180: final transcript marker.")
      ).toBeVisible();

      await expect
        .poll(async () =>
          await list.evaluate(
            (element) => element.scrollHeight > element.clientHeight + 2000
          )
        )
        .toBe(true);

      const initialMetrics = await readScrollMetrics(list);
      expect(initialMetrics.maxScrollTop).toBeGreaterThan(2000);
      // The final row mounts before ResizeObserver and the scheduled bottom
      // follow finish its layout. Observe alignment before measuring drift.
      await expect
        .poll(() => distanceFromTranscriptBottom(list))
        .toBeLessThanOrEqual(1);

      // Hydrated rows can change total height after the final message mounts.
      // At the bottom the invariant is alignment, not an absolute scrollTop.
      const initialSeries = await collectScrollSamples(list, true);
      expect(Math.max(...initialSeries), `Bottom offsets: ${initialSeries.join(", ")}`).toBeLessThanOrEqual(1);
    });

    const savedTopViewport = await test.step(
      "save two distinct viewports before reselecting either thread",
      async () => {
        const currentMetrics = await readScrollMetrics(list);
        const targetScrollTop = Math.max(
          320,
          Math.floor(currentMetrics.maxScrollTop / 3)
        );
        await setTranscriptScrollTop(list, targetScrollTop);
        // Crossing the virtual window mounts and measures the new rows. Save
        // the message at the reading line once that layout has settled.
        const savedRow = await list.evaluate(async (element) => {
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          const top = element.getBoundingClientRect().top;
          const row = Array.from(element.querySelectorAll<HTMLElement>("[data-entry-id]")).find(item => {
            const rect = item.getBoundingClientRect();
            return rect.bottom >= top + 32 && rect.top < top + element.clientHeight;
          });
          if (!row?.dataset.entryId) throw new Error("No message in saved viewport");
          return { id: row.dataset.entryId, offset: row.getBoundingClientRect().top - top };
        });
        const savedMetrics = await readScrollMetrics(list);
        expect(savedMetrics.scrollTop).toBeGreaterThan(0);
        expect(savedMetrics.distanceFromBottom).toBeGreaterThan(24);

        await selectCompanionThread(app.window, transcript);
        await expect
          .poll(async () =>
            await list.evaluate(
              (element) => element.scrollHeight > element.clientHeight + 200
            )
          )
          .toBe(true);

        const topViewport = await setTranscriptScrollTop(list, 0);
        expect(topViewport.scrollTop).toBe(0);

        const topSeries = await collectScrollSamples(list);
        expectStableSeries(topSeries, "companion-thread saved top viewport");
        expect(Math.max(...topSeries)).toBeLessThanOrEqual(4);

        await selectLongThread(app.window, transcript, savedRow.id);

        const restoredSeries = await collectScrollSamples(list);
        expectStableSeries(restoredSeries, "long-thread middle viewport restore");

        const restoredOffset = await list.locator(`[data-entry-id="${savedRow.id}"]`).evaluate(row =>
          row.getBoundingClientRect().top - row.closest(".transcript-list__items")!.getBoundingClientRect().top,
        );
        expect(Math.abs(restoredOffset - savedRow.offset)).toBeLessThanOrEqual(4);
        const restoredMetrics = await readScrollMetrics(list);
        expect(restoredMetrics.scrollTop).toBeLessThan(
          restoredMetrics.maxScrollTop - 24
        );

        return topViewport;
      }
    );

    await test.step("restore the companion thread at an exact scrollTop of zero", async () => {
      await selectCompanionThread(app.window, transcript);

      const restoredSeries = await collectScrollSamples(list);
      expectStableSeries(restoredSeries, "companion-thread top viewport restore");
      expect(Math.max(...restoredSeries)).toBeLessThanOrEqual(4);

      const restoredMetrics = await readScrollMetrics(list);
      expect(restoredMetrics.maxScrollTop).toBeGreaterThan(200);
      expect(restoredMetrics.scrollTop).toBeLessThanOrEqual(4);
      expect(
        Math.abs(
          restoredMetrics.distanceFromBottom - savedTopViewport.distanceFromBottom
        )
      ).toBeLessThanOrEqual(4);
    });
  } finally {
    await app.close();
  }
});

test("keeps a bottom-pinned long transcript glued when a reply image preview resizes the composer", async () => {
  const app = await launchElectronApp({
    fixturePath: path.resolve(
      specDir,
      "fixtures/long-thread-scroll-stability/replay.fixture.json"
    ),
    windowSize: {
      width: 1280,
      height: 720,
    }
  });

  try {
    await app.window
      .getByRole("button", { name: /Long scroll stability thread/i })
      .first()
      .click();

    await expect(
      app.window.getByRole("heading", {
        level: 2,
        name: "Long scroll stability thread"
      })
    ).toBeVisible();

    const transcript = app.window.getByRole("region", { name: "Transcript" });
    const list = app.window.locator(".transcript-list__items");
    const jumpToLatest = app.window.getByRole("button", {
      name: "Jump to latest message",
    });

    await expect(
      transcript.getByText("Long thread message 180: final transcript marker.")
    ).toBeVisible();

    await expect
      .poll(async () =>
        await list.evaluate((element) =>
          Math.round(Math.max(element.scrollHeight - element.clientHeight, 0))
        )
      )
      .toBeGreaterThan(2000);

    await expect
      .poll(async () => await distanceFromTranscriptBottom(list))
      .toBeLessThanOrEqual(4);
    await expect(jumpToLatest).toHaveCount(0);

    await app.window
      .getByRole("textbox", { name: "Reply", exact: true })
      .fill("Here is the screenshot that explains it.");
    await app.window.evaluate(async () => {
      const textarea = document.querySelector<HTMLTextAreaElement>("#thread-composer");
      if (!textarea) {
        throw new Error("Reply textarea not found");
      }

      const canvas = document.createElement("canvas");
      canvas.width = 900;
      canvas.height = 500;
      const context = canvas.getContext("2d");
      if (!context) {
        throw new Error("Canvas context not available");
      }
      context.fillStyle = "#1f6f78";
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.fillStyle = "#ffffff";
      context.font = "48px sans-serif";
      context.fillText("composer resize regression", 64, 120);

      const blob = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob((value) => {
          if (!value) {
            reject(new Error("Could not create pasted image blob"));
            return;
          }
          resolve(value);
        }, "image/png");
      });
      const file = new File([blob], "bottom-glue-regression.png", {
        type: "image/png",
      });
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(file);
      textarea.dispatchEvent(
        new ClipboardEvent("paste", {
          bubbles: true,
          cancelable: true,
          clipboardData: dataTransfer,
        })
      );
    });

    await expect(app.window.getByAltText("bottom-glue-regression.png")).toBeVisible();

    await expect
      .poll(async () => await distanceFromTranscriptBottom(list))
      .toBeLessThanOrEqual(4);
    await expect(jumpToLatest).toHaveCount(0);
  } finally {
    await app.close();
  }
});

test("jump-to-latest reaches the bottom on one click and stays pinned as content grows", async () => {
  const app = await launchElectronApp({
    fixturePath: path.resolve(
      specDir,
      "fixtures/long-thread-scroll-stability/replay.fixture.json"
    ),
    windowSize: {
      width: 1280,
      height: 720,
    },
  });

  try {
    const transcript = app.window.getByRole("region", { name: "Transcript" });
    await selectLongThread(app.window, transcript, "long-message-180");

    const list = app.window.locator(".transcript-list__items");
    const jumpToLatest = app.window.getByRole("button", {
      name: "Jump to latest message",
    });

    // Zero distance also describes an empty/loading pane. Wait for real
    // overflow before asserting that the hydrated transcript is bottom-pinned.
    await expect
      .poll(async () => (await readScrollMetrics(list)).maxScrollTop)
      .toBeGreaterThan(2000);

    await expect
      .poll(async () => await distanceFromTranscriptBottom(list))
      .toBeLessThanOrEqual(4);

    // Scroll well away from both edges so the jump-to-latest button is
    // exposed without crossing the near-top threshold that intentionally
    // starts loading an older history page.
    await list.evaluate((element) => {
      const maxScrollTop = Math.max(
        element.scrollHeight - element.clientHeight,
        0
      );
      element.scrollTop = Math.round(maxScrollTop / 2);
      element.dispatchEvent(new Event("scroll", { bubbles: true }));
    });

    await expect(jumpToLatest).toBeVisible();
    await expect
      .poll(async () => await distanceFromTranscriptBottom(list))
      .toBeGreaterThan(500);

    // A single click must take the user all the way to the bottom — not 90%,
    // then 95%, then 100% across three clicks. The window for the scroll to
    // settle is intentionally tight so smooth-scroll regressions that need
    // multiple clicks (or content growth that outraces a smooth-scroll
    // target captured at click time) fail the assertion.
    await jumpToLatest.click();

    await expect
      .poll(async () => await distanceFromTranscriptBottom(list), {
        timeout: 600,
      })
      .toBeLessThanOrEqual(4);
    await expect(jumpToLatest).toHaveCount(0);

    // A real upward navigation cancels pending bottom-follow frames. A bare
    // scrollTop assignment can be overwritten by the opening layout's frame.
    // Page Up also keeps clear of the older-history loading threshold.
    await list.press("PageUp");
    await expect
      .poll(async () => await distanceFromTranscriptBottom(list))
      .toBeGreaterThan(100);
    await expect(jumpToLatest).toBeVisible();
    await jumpToLatest.click();

    // Wait for the scroll to settle and the button to hide.
    await expect
      .poll(async () => await distanceFromTranscriptBottom(list), {
        timeout: 600,
      })
      .toBeLessThanOrEqual(4);
    await expect(jumpToLatest).toHaveCount(0);

    // Simulate content growing after we re-glued (mimics images / code
    // blocks finishing their layout after the click landed). Glue should
    // keep us pinned to the new bottom; if a stale smooth-scroll target
    // left us unglued, we'd drift away from the bottom and the button
    // would reappear.
    await list.evaluate((element) => {
      const content = element.querySelector<HTMLDivElement>(
        ".transcript-list__content"
      );
      if (!content) {
        throw new Error("transcript content not found");
      }
      const spacer = document.createElement("div");
      spacer.style.height = "1200px";
      spacer.dataset.testid = "post-jump-growth-spacer";
      content.appendChild(spacer);
    });

    await expect
      .poll(async () => await distanceFromTranscriptBottom(list), {
        timeout: 1000,
      })
      .toBeLessThanOrEqual(4);
    await expect(jumpToLatest).toHaveCount(0);

    // Assigning scrollTop does not cancel Chromium's keyboard smooth scroll:
    // the rest of a PageUp still arrives after the jump. Click while that
    // animation runs; the jump must hold the bottom once scrolling settles.
    await list.press("PageUp");
    await list.evaluate(async (element) => {
      const button = () => element.parentElement?.querySelector<HTMLButtonElement>(
        "button[aria-label='Jump to latest message']"
      );
      for (let frame = 0; !button(); frame += 1) {
        if (frame >= 120) throw new Error("PageUp never showed Jump to latest");
        await new Promise(requestAnimationFrame);
      }
      button()!.click();
      let stableFrames = 0;
      let scrollTop = element.scrollTop;
      for (let frame = 0; stableFrames < 10; frame += 1) {
        if (frame >= 240) throw new Error("Transcript scrolling never settled");
        await new Promise(requestAnimationFrame);
        stableFrames = element.scrollTop === scrollTop ? stableFrames + 1 : 0;
        scrollTop = element.scrollTop;
      }
    });
    expect(await distanceFromTranscriptBottom(list)).toBeLessThanOrEqual(1);
    await expect(jumpToLatest).toHaveCount(0);
  } finally {
    await app.close();
  }
});

test("opens at the bottom and stays glued when content grows after first paint", async () => {
  const app = await launchElectronApp({
    fixturePath: path.resolve(
      specDir,
      "fixtures/long-thread-scroll-stability/replay.fixture.json"
    ),
    windowSize: {
      width: 1280,
      height: 720,
    },
  });

  try {
    await app.window
      .getByRole("button", { name: /Long scroll stability thread/i })
      .first()
      .click();

    await expect(
      app.window.getByRole("heading", {
        level: 2,
        name: "Long scroll stability thread"
      })
    ).toBeVisible();

    const list = app.window.locator(".transcript-list__items");
    const jumpToLatest = app.window.getByRole("button", {
      name: "Jump to latest message",
    });

    await expect
      .poll(async () => await distanceFromTranscriptBottom(list))
      .toBeLessThanOrEqual(4);
    await expect(jumpToLatest).toHaveCount(0);

    // Simulate post-initial-paint layout growth (e.g. an image finishing
    // load, a code block finishing syntax highlighting). The transcript
    // should re-anchor to the new bottom — opening a thread should leave
    // the user looking at the latest message, not stranded above it.
    await list.evaluate((element) => {
      const content = element.querySelector<HTMLDivElement>(
        ".transcript-list__content"
      );
      if (!content) {
        throw new Error("transcript content not found");
      }
      const spacer = document.createElement("div");
      spacer.style.height = "1800px";
      spacer.dataset.testid = "post-open-growth-spacer";
      content.appendChild(spacer);
    });

    await expect
      .poll(async () => await distanceFromTranscriptBottom(list), {
        timeout: 1000,
      })
      .toBeLessThanOrEqual(4);
    await expect(jumpToLatest).toHaveCount(0);
  } finally {
    await app.close();
  }
});
