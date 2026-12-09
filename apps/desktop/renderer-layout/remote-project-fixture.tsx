import { useState } from "react";
import { createRoot } from "react-dom/client";
import type { InvokeRemoteProject } from "@pwragent/shared/contracts/remote-projects";
import "../src/renderer/src/styles/fonts.css";
import "../src/renderer/src/styles/app.css";
import { NewThreadButton } from "../src/renderer/src/features/chrome/NewThreadButton";
import { RemoteProjectDialog } from "../src/renderer/src/features/federation/RemoteProjectDialog";
import { checkInteractiveHitTests, checkNoHorizontalOverflow } from "./ui-invariants";

const params = new URLSearchParams(location.search);
document.documentElement.dataset.theme = params.get("theme") ?? "dark";
const rootPath = "/home/outpost/workspace";
const target = { instanceId: "fixture-linux", label: "Build box / studio", availability: "available" } as const;
let firstCloneId: string | undefined;
const cancelledClone = Promise.withResolvers<void>();
const invoke: InvokeRemoteProject = async (_instanceId, request) => {
  switch (request.action) {
    case "listRoots": return { action: request.action, roots: params.has("one-root") ? [rootPath] : [rootPath, "/srv/team"] };
    case "browse": {
      if (request.location.segments[0] === "restricted") throw new Error("The folder is unavailable.");
      const folders = request.location.segments.length ? [] : ["docs", "orbit-web", "restricted"];
      return { action: request.action, folders: folders.filter((folder) => !request.filter || folder.includes(request.filter)),
        truncated: params.has("wide") && request.location.segments.length === 0 };
    }
    case "clone":
      if (params.has("cancel-retry")) {
        if (!firstCloneId) {
          firstCloneId = request.requestId;
          await cancelledClone.promise;
          throw new Error(params.get("cancel-retry") === "lost-ack" ? "handler_failed: Cloning was cancelled." : "Viewer disconnected");
        }
        if (firstCloneId === request.requestId) throw new Error("handler_failed: Cloning was cancelled.");
      }
      if (request.url.includes("/private")) throw new Error("The repository could not be accessed. Check Git credentials on the owning instance.");
      return { action: request.action, project: { directoryKey: `directory:${rootPath}/orbit-web`, directoryPath: `${rootPath}/orbit-web`, directoryLabel: "orbit-web" } };
    case "cancelClone":
      if (request.requestId !== firstCloneId) return { action: request.action, requested: false };
      cancelledClone.resolve();
      if (params.get("cancel-retry") === "lost-ack") throw new Error("Cancellation reply lost");
      return { action: request.action, requested: true };
    case "register": {
      const name = request.location.segments.at(-1) ?? "workspace";
      const directoryPath = [request.location.root, ...request.location.segments].join("/");
      return { action: request.action, project: { directoryKey: `directory:${directoryPath}`, directoryPath, directoryLabel: name } };
    }
  }
};

function Fixture() {
  const [opener, setOpener] = useState<{ current: HTMLElement | null }>();
  const [started, setStarted] = useState("");
  const [suggestions, setSuggestions] = useState(true);
  return <main style={{ background: "var(--bg-sidebar)", minHeight: "100vh", padding: "24px 256px" }}>
    <NewThreadButton directoryLabel="orbit-web" remoteTargets={[target]} onCreateThread={() => {}}
      onAddProjectDirectory={() => {}} onCreateThreadWithoutDirectory={() => {}} onCreateThreadOnTarget={() => {}}
      remoteProjectActions={params.has("before") ? undefined : {
        targets: [target], open: (_target, trigger) => setOpener({ current: trigger }),
      }} />
    {opener ? <RemoteProjectDialog instanceId={target.instanceId} machine={target.label} returnFocus={opener}
      invoke={invoke} onClose={() => setOpener(undefined)} onStartChat={(project) => {
        setStarted(project.directoryKey);
        setOpener(undefined);
      }} /> : null}
    <output>{started}</output>
    {params.has("external-focus") ? <>
      <input aria-label="Compose message" onKeyDown={(event) => {
        if (event.key === "Escape" && !event.defaultPrevented) setSuggestions(false);
      }} />
      {suggestions ? <p>Composer suggestions</p> : null}
    </> : null}
  </main>;
}

Object.assign(window, {
  checkRemoteProjectGeometry() {
    const dialog = document.querySelector(".remote-project")!;
    return {
      overflow: checkNoHorizontalOverflow(dialog, { surface: "Add a remote project" }),
      hitTests: checkInteractiveHitTests(dialog, {
        surface: "Add a remote project", selector: "button, input:not([type=radio])", clipElement: dialog,
      }),
    };
  },
});
createRoot(document.getElementById("root")!).render(<Fixture />);
