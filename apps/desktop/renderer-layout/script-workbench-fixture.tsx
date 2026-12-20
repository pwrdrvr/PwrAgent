import { createRoot } from "react-dom/client";
import type { ScriptSummary, ScriptWorkbenchApi } from "@pwragent/shared/script-workbench";
import type { DesktopApi } from "../src/renderer/src/lib/desktop-api";
import "../src/renderer/src/styles/fonts.css";
import "../src/renderer/src/styles/app.css";
import ScriptWorkbench from "../src/renderer/src/features/scripts/ScriptWorkbench";
import { checkNoHorizontalOverflow, checkInteractiveHitTests } from "./ui-invariants";

const item: ScriptSummary = {
  name: "Triage PR labels", slug: "triage-pr-labels", version: 9, scope: "agent", sourceHash: "a".repeat(64),
  revision: "b".repeat(64), description: "Read the pull request and classify labels.", timeoutMs: 5000,
  inputSchema: {}, capabilities: { tools: ["get_forge_status"] },
};
const rows = Array.from({ length: 1200 }, (_, i) => ({ ...item, slug: "check-" + String(i).padStart(4, "0") }));
const api: ScriptWorkbenchApi = async request => {
  switch (request.op) {
    case "list": {
      const offset = request.after ? rows.findIndex(row => row.slug === request.after) + 1 : 0;
      const items = rows.slice(offset, offset + 100);
      return { op: "list", items, next: items.at(-1)?.slug };
    }
    case "get": return {
      op: "get", item, head: 11, quarantined: false,
      source: "export default async function(ctx) {\n  return ctx.tools.get_forge_status(ctx.input)\n}",
    };
    case "access": return { op: "access", access: {
      mode: "default", canShare: false, operations: ["script_get", "script_run", "script_sdk"],
    } };
    case "sdk": return { op: "sdk", definitions: "", access: {
      mode: "default", canShare: false, tools: ["get_forge_status"], connectors: [], operations: ["script_run"],
    } };
    default: throw Error("Unexpected request");
  }
};
const actor = { backend: "codex", threadId: "author" } as const;
createRoot(document.getElementById("root")!).render(<ScriptWorkbench desktopApi={{} as DesktopApi}
  pin={{ actor, scriptId: item.slug, digest: item.revision, version: 9, scope: item.scope }} api={api} close={() => {}} />);

Object.assign(window, { inspectScripts: () => {
  const root = document.querySelector(".sw")!;
  const surface = "Scripts";
  return [
    ...checkNoHorizontalOverflow(root, { surface, allowHorizontalScrollSelector: "textarea" }).violations,
    ...checkInteractiveHitTests(root, { surface, selector: ".sw-bar button, .sw-tabs button" }).violations,
  ];
} });
