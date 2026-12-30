#!/usr/bin/env node
// Measure every iPhone workflow in a real browser: touch targets, overflow,
// larger text, a narrow phone and an open keyboard. jsdom has no layout.
//
//   node scripts/ios-workflow-geometry.mjs [--webkit] [--source <dir with client.ts and Web/>] [--out <dir>]
//
// The page is the real one. Only the computers are made up. `--source`
// measures an older page, to compare.
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildPage, openPage, playwright } from "./ios-page.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const option = (name, fallback) => { const at = process.argv.indexOf(name); return resolve(at < 0 ? fallback : process.argv[at + 1]); };
const out = option("--out", join(root, ".local/ios-workflow-geometry")), source = option("--source", join(root, "apps/ios"));
mkdirSync(out, { recursive: true });

/** Everything on the screen that is up which a thumb would miss, or which does not fit. */
function measure() {
  const problems = [];
  const visible = node => { const box = node.getBoundingClientRect(); return box.width && box.height && getComputedStyle(node).visibility !== "hidden" ? box : undefined; };
  const dialog = [...document.querySelectorAll("dialog[open]")].at(-1);
  const root = dialog ?? document.getElementById(document.body.classList.contains("has-detail") ? "detail" : "base");
  /** Where a thumb reaches this control. Its ::after can reach past its box, and starts inside its border. */
  const reach = node => {
    const box = node.getBoundingClientRect(), after = getComputedStyle(node, "::after");
    const past = side => after.content !== "none" && after.position === "absolute"
      ? Math.max(0, (-parseFloat(after[side]) || 0) - (parseFloat(getComputedStyle(node)[`border-${side}-width`]) || 0)) : 0;
    return { left: box.left - past("left"), right: box.right + past("right"), top: box.top - past("top"), bottom: box.bottom + past("bottom") };
  };
  // A link in a sentence is as high as its line allows: 24px, and never over
  // another control. One of 44px would push the lines of text apart.
  const inText = node => node.matches(".message-body :is(.thread-ref, .forge-chip)");
  for (const node of root.querySelectorAll("button, select, summary, label.inbox-option, textarea, input:not([type=radio], [type=checkbox])")) {
    const box = visible(node);
    // While every computer is connected, the status is for VoiceOver only.
    if (!box || node.id === "status") continue;
    const name = (node.getAttribute("aria-label") || node.innerText || node.id || node.className).replace(/\s+/g, " ").slice(0, 40);
    const after = getComputedStyle(node, "::after"), extra = after.position === "absolute" ? Math.max(0, -parseFloat(after.top) || 0) * 2 : 0;
    const own = inText(node) && reach(node), least = own ? 24 : 43.5, height = own ? own.bottom - own.top : box.height + extra;
    if (height < least) problems.push(`"${name}" is ${Math.round(height)}px high`);
    if (box.width < least) problems.push(`"${name}" is ${Math.round(box.width)}px wide`);
    if (own) {
      for (const other of node.closest("article").querySelectorAll("button, summary, a[href]")) {
        if (other === node || !visible(other)) continue;
        const next = reach(other);
        if (Math.min(own.right, next.right) - Math.max(own.left, next.left) > .5
          && Math.min(own.bottom, next.bottom) - Math.max(own.top, next.top) > .5) problems.push(`"${name}" is over "${other.innerText.slice(0, 40)}"`);
      }
    }
    const words = document.createTreeWalker(node, NodeFilter.SHOW_TEXT), range = document.createRange();
    while (words.nextNode()) {
      // A long reference may break. A short word on a control may not.
      for (const { 0: word, index } of words.currentNode.data.matchAll(/[\p{L}’]{2,14}/gu)) {
        range.setStart(words.currentNode, index);
        range.setEnd(words.currentNode, index + word.length);
        if (new Set([...range.getClientRects()].map(({ top }) => Math.round(top))).size > 1) problems.push(`"${name}" breaks inside "${word}"`);
      }
    }
    const scroller = parent => !parent || parent === root ? undefined : /auto|scroll/.test(getComputedStyle(parent).overflowX) && parent.scrollWidth > parent.clientWidth ? parent : scroller(parent.parentElement);
    if ((box.left < -.5 || box.right > innerWidth + .5) && !scroller(node.parentElement)) problems.push(`"${name}" is off the screen`);
  }
  for (const part of ["#main", "#detail-main", "#detail-todos", "dialog[open]"]) {
    const node = document.querySelector(part);
    if (node && visible(node) && node.scrollWidth > node.clientWidth + 1) problems.push(`${part} scrolls sideways`);
  }
  // The conversation keeps room beside what its thread asks for.
  const page = document.getElementById("detail-main"), strip = document.getElementById("detail-todos");
  if (root.id === "detail" && visible(strip) && document.querySelector(".thread-todos[aria-expanded=false]")) {
    if (page.clientHeight < innerHeight * .4) problems.push(`the conversation has ${page.clientHeight}px of ${innerHeight}`);
  }
  return problems;
}

const lens = name => page => page.locator(`[data-tab=${name}]`).click();
const thread = text => page => page.locator("#main .thread", { hasText: text }).first().click();
const item = text => async page => { await lens("Inbox")(page); await page.locator(".inbox-row", { hasText: text }).first().click(); };
const screens = {
  async threads(page) {
    // This fixture uses CONNECT 16. A healthy dashboard without a
    // catalog must still give the first row the top of the screen.
    await page.locator("#status.live").waitFor({ state: "attached" });
    return page.evaluate(() => {
      const top = document.querySelector("#main .thread").getBoundingClientRect().top;
      if (document.querySelector("#status.has-catalog") || top < 0 || top > 5) return "Legacy first row at " + top;
    });
  },
  attention: lens("Attention"), inbox: lens("Inbox"), reviews: lens("Reviews"),
  projects: page => page.locator("#projects").click(),
  filters: page => page.locator("#options").click(),
  search: page => page.locator("#search").click(),
  // The narrowest phone starts a thread from Projects.
  async "new-thread"(page) {
    if (await page.locator("#new-thread").isVisible()) return page.locator("#new-thread").click();
    await page.locator("#projects").click();
    await page.locator("#drawer-new-thread").click();
  },
  thread: thread("redesign"), running: thread("retry storm"), "thread-behind-gateway": thread("Mini"),
  async "thread-to-dos"(page) { await thread("redesign")(page); await page.locator(".thread-todos").click(); },
  async approval(page) { await item("run a command")(page); await page.locator(".inbox-more summary").click(); },
  questions: item("region"),
  async review(page) { await lens("Reviews")(page); await page.locator(".review").first().click(); },
  async merge(page) {
    await lens("Attention")(page);
    const button = page.locator(".todo-card .primary", { hasText: "Squash" }).first(), box = await button.boundingBox();
    // Two quick taps in one place ask. They do not also answer.
    await page.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2);
    await page.waitForTimeout(300);
    if (await page.evaluate(() => globalThis.fleet.machines.some(({ commands }) => commands.length))) return "two taps in one place merged without an answer";
  },
};
/** What is wrong with the line at the bottom. It lies over the screen, so `measure` does not see it. */
const line = page => page.evaluate(() => {
  const toast = document.getElementById("toast"), box = toast?.getBoundingClientRect(), found = [];
  if (!box) return "there is no line at the bottom";
  const bar = toast.querySelector("i")?.getBoundingClientRect();
  if (box.left < 0 || box.right > innerWidth || box.top < 0 || box.bottom > innerHeight) found.push("the line leaves the screen");
  const under = document.querySelector(document.body.classList.contains("has-detail") ? "#detail > footer" : "#dock")?.getBoundingClientRect();
  if (under?.height && box.bottom > under.top) found.push("the line covers the controls");
  for (const words of toast.querySelectorAll("span, p, small")) if (words.scrollHeight > words.clientHeight + 1) found.push("the words are cut");
  for (const button of toast.querySelectorAll("button")) {
    const { width, height, right } = button.getBoundingClientRect();
    if (width < 43.5 || height < 43.5 || right > box.right) found.push("its button is hard to reach");
  }
  if (bar && (Math.abs(bar.bottom - box.bottom) > 1.5 || bar.width > box.width)) found.push("the bar is not on its lower edge");
  return found.join(", ") || undefined;
});
/** Dismiss the first card in the list. */
const dismiss = async (page, title) => {
  // A tap on an iPhone does not focus a button. A click in Chromium does.
  await page.locator(".todo-card", { hasText: title }).first().getByRole("button", { name: "Dismiss" }).evaluate(node => node.click());
  await page.locator("#toast", { hasText: title }).waitFor();
};
Object.assign(screens, {
  async undo(page) {
    await page.locator("[data-tab=Attention]").click();
    await dismiss(page, "Merge the checkout fix");
    const left = () => page.evaluate(() => document.querySelector("#toast > i").getBoundingClientRect().width);
    const first = await left();
    await page.waitForTimeout(600);
    const next = await left();
    if (!(next < first)) return "the bar does not move";
    const words = await page.locator("#toast span").boundingBox();
    await page.touchscreen.tap(words.x + 5, words.y + words.height / 2);
    await page.waitForTimeout(100);
    if (await page.locator("#toast.held").count()) return "a finger that is gone still holds the line";
    // As VoiceOver does when it reads the line.
    await page.evaluate(() => document.querySelector("#toast button").focus());
    await page.waitForTimeout(100);
    const held = await left();
    await page.waitForTimeout(600);
    if (Math.abs(await left() - held) > .5) return "the bar moves while it is read";
    return line(page);
  },
  async "undo-two"(page) {
    await page.locator("[data-tab=Attention]").click();
    await dismiss(page, "Merge the checkout fix");
    await dismiss(page, "Start the follow-up");
    return line(page);
  },
  async "undo-thread"(page) {
    await page.locator("[data-tab=Attention]").click();
    await dismiss(page, "Merge the checkout fix");
    await page.locator("[data-tab=Threads]").click();
    await page.locator("#main .thread").first().click();
    await page.waitForTimeout(500);
    return line(page);
  },
  async "undo-refused"(page) {
    await page.locator("[data-tab=Attention]").click();
    await dismiss(page, "Merge the checkout fix");
    await page.evaluate(() => {
      for (const { dismissed } of globalThis.fleet.machines) if (dismissed) dismissed[0].todo.refusal = "This pull request is already merged and cannot be reopened as a merge to-do.";
    });
    await page.locator("#toast button").click();
    await page.locator("#toast.warn").waitFor();
    return line(page);
  },
  async "undo-lost"(page) {
    await page.locator("[data-tab=Attention]").click();
    await dismiss(page, "Merge the checkout fix");
    await page.evaluate(() => {
      for (const machine of globalThis.fleet.machines) machine.fail = { "todo.resolve": { after: new Error("Connection lost") } };
    });
    await page.locator("#toast button").click();
    await page.locator("#toast.warn").waitFor();
    return line(page);
  },
});
const sizes = { iphone: [390, 844, 1], small: [320, 568, 1], "large-text": [390, 844, 1.6], keyboard: [390, 510, 1] };

const url = await buildPage(join(out, "page"), join(root, "scripts/ios-workflow-scene.mjs"), source);
const browser = await playwright[process.argv.includes("--webkit") ? "webkit" : "chromium"].launch();
const jobs = Object.entries(sizes).flatMap(([size, dimensions]) => Object.entries(screens).map(([name, go]) => [size, dimensions, name, go]));
const total = jobs.length, problems = [];
await Promise.all(Array.from({ length: 6 }, async () => {
  for (let job = jobs.shift(); job; job = jobs.shift()) {
    const [size, [width, height, text], name, go] = job;
    const page = await openPage(browser, url, name === "merge" ? "plain" : "scene", { width, height });
    const add = problem => problems.push(`${size} ${name}: ${problem}`);
    try {
      await page.locator("#main .thread").first().waitFor();
      if (text !== 1) await page.evaluate(scale => { document.documentElement.style.fontSize = 17 * scale + "px"; }, text);
      const wrong = await go(page);
      if (wrong) add(wrong);
      await page.waitForTimeout(450);
      (await page.evaluate(measure)).forEach(add);
      page.errors.forEach(add);
    } catch (error) {
      add(error.message.split("\n")[0]);
    }
    await page.screenshot({ path: join(out, `${size}-${name}.png`) });
    await page.close();
  }
}));
await browser.close();
if (problems.length) {
  console.error([...new Set(problems)].sort().join("\n"));
  process.exit(1);
}
console.log(`${total} screens hold. Screenshots: ${out}`);
