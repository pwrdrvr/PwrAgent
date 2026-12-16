import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { MessagingSurfacePicker } from "../src/renderer/src/components/MessagingSurfacePicker";
import { SettingsSheet } from "../src/renderer/src/features/settings/SettingsSheet";
import "../src/renderer/src/styles/app.css";

// The Messaging Routes surface picker inside the Settings sheet: a non-modal
// popover portalled to <body> over a modal with a focus trap. Enough rows to
// overflow the panel's list, so Chromium's own scroller Tab stop is in play.
// `?theme=light` switches the theme; `?manual=0` leaves out manual entry.

const params = new URLSearchParams(window.location.search);
if (params.get("theme") === "light") document.documentElement.setAttribute("data-theme", "light");
document.documentElement.setAttribute("data-platform", "darwin");
const allowManual = params.get("manual") !== "0";

const places = ["Orchard", "Meadow", "Greenhouse", "Seed vault", "Compost", "Harvest"];
const options = Array.from({ length: 36 }, (_, index) => ({
  value: `surface-${index}`,
  label: `${places[index % places.length]} ${Math.floor(index / places.length) + 1}`,
  context: index % 2 === 0 ? "Orchard Collective" : "Field Notes",
  kind: index % 9 === 0 ? ("dm" as const) : ("channel" as const),
  detail: `C0${String(100000 + index * 7919)}`,
  seen: `Sep ${(index % 28) + 1}`,
}));

function Fixture() {
  const layerRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(true);
  const [value, setValue] = useState("");
  if (!open) return <p data-testid="sheet-closed">Settings closed</p>;
  return (
    <SettingsSheet layerRef={layerRef} onClose={() => setOpen(false)}>
      <section className="settings-screen" aria-label="Settings">
        <div className="settings-content">
          <button type="button">Before</button>
          <div className="messaging-route-editor__surface">
            <span>Surface</span>
            <MessagingSurfacePicker
              fieldLabel="Surface"
              value={value}
              options={options}
              filterConversations
              allowManual={allowManual}
              onChange={setValue}
            />
          </div>
          <button type="button">After</button>
        </div>
      </section>
    </SettingsSheet>
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);
