import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import * as admission from "../factory/factory-admission-runtime";
import * as autopilot from "../factory/factory-autopilot-runtime";
import * as branchReview from "../factory/factory-branch-review-runtime";
import * as deliveryLoop from "../factory/factory-delivery-loop-runtime";
import * as inventory from "../factory/factory-inventory-scheduler";
import * as operator from "../factory/factory-operator-commands";
import * as scaling from "../factory/factory-scaling-runtime";
import * as standingWake from "../factory/factory-standing-wake";
import * as worktrees from "../factory/factory-worktree-pool-owner";
import { localFactoryOwner } from "../factory/factory-local-authority";
import { getOwnerHostServices } from "../owner-host";
import { disposeOwnerServices, startOwnerServices } from "../owner-services";

let pwragentHome: string | undefined;

afterAll(async () => {
  await disposeOwnerServices("test");
  vi.unstubAllEnvs();
  if (pwragentHome) rmSync(pwragentHome, { recursive: true, force: true });
});

it("accepts tracking and resolves Factory identity on a profile with Federation off", async () => {
  pwragentHome = mkdtempSync(path.join(os.tmpdir(), "factory-profile-owner-home-"));
  vi.stubEnv("PWRAGENT_HOME", pwragentHome);
  const captureAdmission = vi.spyOn(admission, "createOwnerFactoryAdmission");
  const captureAutopilot = vi.spyOn(autopilot, "createOwnerFactoryAutopilot");
  const captureBranchReview = vi.spyOn(branchReview, "createOwnerFactoryBranchReview");
  const captureDelivery = vi.spyOn(deliveryLoop, "createFactoryDeliveryLoopRuntime");
  const captureInventory = vi.spyOn(inventory, "startFactoryInventoryScheduler");
  const captureOperator = vi.spyOn(operator, "createFactoryOperatorCommands");
  const captureScaling = vi.spyOn(scaling, "createOwnerFactoryScaling");
  const captureWake = vi.spyOn(standingWake, "createFactoryStandingWake");
  const captureWorktrees = vi.spyOn(worktrees, "wireFactoryWorktreePool");
  try {
    const services = await startOwnerServices(getOwnerHostServices(), { bootMode: "active-profile", startedAt: 0 });
    const projectKey = "directory:/factory-project";
    const save = vi.spyOn(services.service, "setFactoryProjectTracking").mockResolvedValue(undefined);
    vi.spyOn(services.settings, "isForgeEnabled").mockReturnValue(true);
    expect(services.config.read("federation").mode ?? "disabled").toBe("disabled");
    expect(services.federationLease.snapshot().leaseHeld).toBe(false);
    await expect(services.factoryAutopilot!.command({
      action: "set_project_tracking", projectKey, tracked: true,
    })).resolves.toEqual({ tracked: true });
    expect(save).toHaveBeenCalledWith(projectKey, true, expect.any(Function));
    expect(localFactoryOwner(services.federationRuntime, () => true)).toEqual({
      instanceId: expect.stringMatching(/^pwr_/),
      machineId: expect.stringMatching(/^mach_/),
    });
    // Force lazy construction without executing a scaling command.
    await expect(services.factoryScaling!({})).rejects.toThrow();
    const commands = captureOperator.mock.calls[0]![0];
    const consumers = {
      admission: captureAdmission.mock.calls[0]![0].leaseHeld,
      autopilot: captureAutopilot.mock.calls[0]![0].leaseHeld,
      branchReview: captureBranchReview.mock.calls[0]![2],
      deliveryLoop: captureDelivery.mock.calls[0]![0].leaseHeld,
      inventory: captureInventory.mock.calls[0]![0].leaseHeld,
      landing: commands.landing.leaseHeld,
      publication: commands.publication.leaseHeld,
      scaling: captureScaling.mock.calls[0]![0].leaseHeld,
      standing: commands.standing.leaseHeld,
      standingWake: captureWake.mock.calls[0]![0].leaseHeld,
      worktrees: captureWorktrees.mock.calls[0]![0].leaseHeld,
    };
    for (const federationHeld of [false, true]) {
      if (federationHeld) services.leaseManager.acquire("federation");
      for (const factoryHeld of [true, false]) {
        if (factoryHeld) services.leaseManager.acquire("factory");
        else services.leaseManager.release("factory");
        for (const [consumer, isHeld] of Object.entries(consumers)) {
          expect(isHeld(), consumer).toBe(factoryHeld);
        }
      }
    }
    await expect(services.factoryDeliveryLoop!.command({
      action: "evaluate_tick", projectKey, dryRunOverride: true,
    })).rejects.toThrow(/active owner profile lease/);
  } finally {
    vi.restoreAllMocks();
  }
});
