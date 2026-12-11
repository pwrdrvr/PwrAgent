import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { ComposerDictationFeedback } from "../src/renderer/src/features/composer/ComposerDictationFeedback";
import type { BandMeasurement, BandScenario } from "./composer-band-oracles";
import "../src/renderer/src/styles/app.css";

const root = createRoot(document.getElementById("root")!);
const noLevel = () => () => {};
const noHeldActions = { canAddToDraft: true, onAddToDraft: () => {}, onDiscard: () => {} };

declare global {
  interface Window {
    measureComposerBand?: (scenario: BandScenario) => Promise<BandMeasurement>;
  }
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
}

function transcript(lines: number): string | undefined {
  if (lines === 0) return undefined;
  return Array.from({ length: lines }, (_, index) => `Spoken line ${index + 1}`).join("\n");
}

async function measureComposerBand({ band, rows, scroll }: BandScenario): Promise<BandMeasurement> {
  document.documentElement.dataset.theme = "dark";
  document.documentElement.dataset.density = "comfortable";
  const content = rows.map((row, index) => row.kind === "block"
    ? <div key={index} style={{ height: `${row.height}px` }} />
    : (
      <ComposerDictationFeedback
        key={index}
        phase={row.phase}
        provider="openai"
        text={transcript(row.lines)}
        error={row.error}
        onLevel={noLevel}
        held={row.held ? { text: transcript(row.held)!, ...noHeldActions } : undefined}
      />
    ));
  flushSync(() => {
    root.render(band === "composer"
      ? (
        <form className="composer" style={{ width: "720px" }}>
          <div className="composer__pending-controls">
            <div className="composer__band" data-band>{content}</div>
          </div>
        </form>
      )
      // The card band's cap is a share of the card body's height.
      : (
        <div style={{ width: "400px", height: "600px", display: "flex", flexDirection: "column" }}>
          <div className="star-map-chat-card__band" data-band>{content}</div>
        </div>
      ));
  });
  await nextFrame();
  const element = document.querySelector<HTMLElement>("[data-band]")!;
  element.scrollTop = Math.round((element.scrollHeight - element.clientHeight) * scroll);
  // A scroll-state query answers from the frame after the scroll, and the
  // fades then ease to their new opacity.
  await nextFrame();
  await Promise.all(document.getAnimations().map((animation) => animation.finished));

  const style = getComputedStyle(element);
  const box = element.getBoundingClientRect();
  const visibleTop = box.top + element.clientTop;
  const children = [...element.children] as HTMLElement[];
  const first = children[0].getBoundingClientRect();
  const last = children[children.length - 1].getBoundingClientRect();
  return {
    rowsExtent: last.bottom - first.top,
    padding: Number.parseFloat(style.paddingTop) + Number.parseFloat(style.paddingBottom),
    // Fractional, unlike clientHeight.
    innerHeight: box.height - Number.parseFloat(style.borderTopWidth) - Number.parseFloat(style.borderBottomWidth),
    clientHeight: element.clientHeight,
    scrollHeight: element.scrollHeight,
    scrollTop: element.scrollTop,
    clippedRows: children
      .map((child, index) => ({ index, rect: child.getBoundingClientRect() }))
      .filter(({ rect }) => rect.top < visibleTop - 0.5
        || rect.bottom > visibleTop + element.clientHeight + 0.5)
      .map(({ index }) => index),
    topFade: Number(getComputedStyle(element, "::before").opacity),
    bottomFade: Number(getComputedStyle(element, "::after").opacity),
    previews: [...element.querySelectorAll<HTMLElement>(".composer__dictation-preview")].map((preview) => ({
      lines: preview.textContent?.split("\n").length ?? 0,
      lineHeight: Number.parseFloat(getComputedStyle(preview).lineHeight),
      clientHeight: preview.clientHeight,
      scrollHeight: preview.scrollHeight,
      scrollTop: preview.scrollTop,
    })),
  };
}

window.measureComposerBand = measureComposerBand;
