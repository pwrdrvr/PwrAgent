import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { FederationInstanceChipModel } from "../src/renderer/src/features/federation-activity/FederationInstanceChips";
import { FederationStarMapPreview } from "../src/renderer/src/features/federation-activity/FederationStarMapPreview";
import "../src/renderer/src/styles/app.css";

/** A box as the oracle reads it. */
export type SkyRect = { left: number; right: number; top: number; bottom: number; width: number };

export type SkyBodyMeasure = {
  label: string;
  planet: SkyRect;
  name: SkyRect;
  /** Each part of the name: host, profile, or the "+N more" text. */
  parts: Array<{ kind: string; rect: SkyRect; clipped: boolean }>;
};

export type SkyMeasure = { sky: SkyRect; sun: SkyRect; caption: SkyRect; bodies: SkyBodyMeasure[]; card: SkyRect; chips: SkyRect[];
  badges: Array<{ label: string; rect: SkyRect; clipped: boolean }> };

declare global {
  interface Window {
    renderSky: (chips: FederationInstanceChipModel[]) => SkyMeasure;
    skyReady: boolean;
  }
}

const rect = (element: Element): SkyRect => {
  const { left, right, top, bottom, width } = element.getBoundingClientRect();
  return { left, right, top, bottom, width };
};

const root = createRoot(document.getElementById("root")!);

// The popover is min(420px, 100vw - 32px) wide and the main window is never
// narrower than 960px, so 420px is the only width the sky is drawn at.
window.renderSky = (chips) => {
  flushSync(() => root.render(
    <div className="messaging-status-popover" style={{ position: "static", width: 420, padding: 16 }}>
      <FederationStarMapPreview chips={chips} localLabel="Studio-MBP-M5-Max-Workstation / dev" onOpenAllMachines={() => {}} onOpen={() => {}} onOpenInstance={() => {}} />
    </div>));
  return {
    sky: rect(document.querySelector(".federation-sky")!),
    sun: rect(document.querySelector(".federation-sky__sun")!),
    caption: rect(document.querySelector(".federation-sky__caption")!),
    card: rect(document.querySelector(".federation-sky-card")!),
    chips: [...document.querySelectorAll(".federation-sky__chip")].map(rect),
    badges: [...document.querySelectorAll(".federation-sky__chip .federation-route")].map((badge) => {
      const label = badge.querySelector(".federation-route__label")!;
      return { label: label.textContent ?? "", rect: rect(badge), clipped: label.scrollWidth > label.clientWidth + 1 };
    }),
    bodies: [...document.querySelectorAll(".federation-sky__body")].map((body) => {
      const name = body.querySelector(".federation-sky__name")!;
      const parts = name.children.length ? [...name.children] : [name];
      return {
        label: body.getAttribute("aria-label") ?? "",
        planet: rect(body.querySelector(".federation-sky__planet")!),
        name: rect(name),
        parts: parts.map((part) => ({
          kind: part.className,
          rect: rect(part),
          clipped: part.scrollWidth > part.clientWidth + 1,
        })),
      };
    }),
  };
};
void document.fonts.ready.then(() => { window.skyReady = true; });
