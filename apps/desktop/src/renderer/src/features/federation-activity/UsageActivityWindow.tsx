import { useEffect, useState } from "react";
import { parseUsageLimitProvider } from "@pwragent/shared/contracts/usage-activity";
import { useDesktopApi } from "../../lib/desktop-api";
import { BrandLockup } from "../chrome/BrandLockup";
import { WindowControls } from "../chrome/WindowControls";
import { UsageActivity } from "./UsageActivity";

/** The provider a surface opened the window on: `#usage-activity?provider=anthropic`. */
function hashProvider(): string | undefined {
  const query = window.location.hash.split("?")[1];
  return query ? parseUsageLimitProvider(new URLSearchParams(query).get("provider")) : undefined;
}

export function UsageActivityWindow() {
  const [savings, setSavings] = useState(false);
  const desktopApi = useDesktopApi();
  useEffect(() => { document.title = "Usage Activity"; }, []);
  return <div className="messaging-activity-window"><section aria-label="Usage activity" className="activity-screen">
    <header className="activity-titlebar">
      <BrandLockup variant="activity-titlebar" />
      <div className="activity-titlebar__breadcrumb"><span className="activity-titlebar__eyebrow">Usage</span>
        <span aria-hidden="true" className="activity-titlebar__separator">›</span>
        <span className="activity-titlebar__current">{savings ? "Savings" : "Limits and spend"}</span></div>
      <div className="activity-titlebar__spacer" />
      <WindowControls />
    </header>
    <div className="activity-content usage-activity-content"><UsageActivity onLensChange={setSavings} desktopApi={desktopApi} initialProvider={hashProvider()} /></div>
  </section></div>;
}
