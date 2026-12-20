import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createSetupProposalService } from "@pwragent/owner-core/setup-proposal-service";
import { SetupProposalStore } from "@pwragent/sqlite-storage/setup-proposal-store";
import { StateDb } from "@pwragent/sqlite-storage/state-db";
import { launchElectronApp } from "./fixtures/electron-app";
import { expect, test } from "./fixtures/electron-test";
import { stateDbPathForHomeRoot } from "./fixtures/readme-state-seeding";

const fixturePath = fileURLToPath(new URL("./fixtures/smoke/replay.fixture.json", import.meta.url));
const capture = process.env.PWRAGENT_FACTORY_OWNER_CAPTURE_DIR;

test("review one grouped setup request and decline it in the origin without creating an Agent", async () => {
  const app = await launchElectronApp({
    fixturePath,
    env: { PWRAGENT_GH_ENABLED: "false", PWRAGENT_GLAB_ENABLED: "false" },
    async preLaunchHook(root) {
      const instanceId = "pwr_" + randomUUID();
      const machineId = "mach_" + randomUUID();
      const db = StateDb.open(stateDbPathForHomeRoot(root));
      try {
        db.setMeta("federation_instance_id", instanceId);
        await writeFile(path.join(root, ".pwragent", "machine-id"), machineId);
        const forbidden = (): never => { throw new Error("No application in the denial fixture."); };
        const service = createSetupProposalService({
          store: new SetupProposalStore(db), now: Date.now, alive: () => true, owner: () => ({ instanceId, machineId }),
          candidate: async () => null, origin: () => ({ title: "Replay smoke thread" }),
          inspect: forbidden, create: forbidden, apply: forbidden, resume: forbidden,
          plan: async projectKey => ({
            instanceId, projectKey, head: "a".repeat(40), revision: "fixture", repositoryKey: "github.com/example/fixture",
            requiredGrants: ["pr_late", "open_ready_pr", "route_jev"],
            changes: [
              { grant: "pr_late", setting: "workflowId", before: "pr-early", after: "pr-late" },
              { grant: "open_ready_pr", setting: "openPrAuthority", before: "ask", after: "auto_ready" },
              { grant: "route_jev", setting: "decisionModel", before: null, after: "jev-latest" },
            ],
            info: [{ setting: "Merge", value: "Observe only" }],
            prerequisites: [{ grant: "route_jev", reason: "Jev account unavailable" }],
          }),
        });
        await service.requester.request({ backend: "codex", threadId: "thread-smoke", turnId: "setup" }, "directory:/fixture");
      } finally {
        db.close();
      }
    },
  });
  try {
    await expect(app.window.getByText("The replay harness is live.")).toBeVisible();
    const card = app.window.getByRole("article", { name: "Setup proposal" });
    await expect(card).toContainText("Jev account unavailable");
    await card.getByRole("button", { name: "Review each" }).click();
    await expect(card.getByRole("checkbox", { name: "route_jev" })).toBeDisabled();
    await card.getByRole("checkbox", { name: "open_ready_pr" }).uncheck();
    await expect(card.getByRole("button", { name: "Approve", exact: true })).toBeEnabled();
    if (capture) await card.screenshot({ path: path.join(capture, "proposal.png") });
    await card.getByLabel("Reason for denial").fill("Keep current settings");
    await card.getByRole("button", { name: "Deny" }).click();
    await expect(card).toHaveAttribute("data-status", "denied");
    await expect(card).toContainText("Keep current settings");
    await expect(card.getByRole("button", { name: "Approve" })).toHaveCount(0);
    if (capture) await card.screenshot({ path: path.join(capture, "denied.png") });
  } finally {
    await app.close();
  }
});
