import { requireWritableCatalog, type GhStack, type GhStackBranch, type GhStackCatalog } from "./catalog";
import { isOid, StackGit } from "./git";
import { replayStep } from "./replay";
import type { CatalogStore, StackOperation, StackPlan } from "./types";

export function stackRoot(stack: GhStack): string | undefined {
  return stack.branches[0]?.branch;
}

async function collectTips(git: StackGit, branches: GhStackBranch[]) {
  const entries = await Promise.all(branches.map(async ({ branch }) => [branch, await git.tip(branch)] as const));
  return Object.fromEntries(entries);
}

function requireTip(tips: StackPlan["expectedTips"], branch: string): string {
  const tip = tips[branch];
  if (!tip) throw new Error(`Local branch ${branch} is missing`);
  return tip;
}

async function restack(git: StackGit, plan: StackPlan, stack: GhStack, first: number, end = stack.branches.length) {
  const tips = plan.expectedTips;
  const parentAt = (index: number) => stack.branches[index - 1] ?? stack.trunk;
  for (let index = first; index < end; index += 1) {
    const layer = stack.branches[index];
    const parent = parentAt(index);
    const oldTip = requireTip(tips, layer.branch);
    const newBase = plan.moves.find(move => move.branch === parent.branch)?.next ?? requireTip(tips, parent.branch);
    const resolution = plan.operation.conflictResolution?.branch === layer.branch ? plan.operation.conflictResolution : undefined;
    if (resolution) {
      if (oldTip === resolution.previousTip || !await git.ancestor(resolution.base, oldTip)) {
        throw new Error(`Resolve ${layer.branch} on the requested base before continuing`);
      }
      // A preview replay can regenerate the same parent tree with new commit
      // IDs. Keep the owner's resolved range and replay it onto the new IDs.
      if (newBase !== resolution.base &&
        (await git.run(["diff", "--quiet", "--no-ext-diff", resolution.base, newBase, "--"])).exitCode !== 0) {
        throw new Error(`The parent tree of ${layer.branch} changed after conflict routing`);
      }
    }
    const oldBase = resolution?.base ?? (layer.base || (await git.output(["merge-base", newBase, oldTip])).trim());
    if (!isOid(oldBase)) throw new Error(`Cannot find the base of ${layer.branch}`);
    if (oldBase === newBase && await git.ancestor(oldBase, oldTip)) {
      layer.head = oldTip;
      layer.base = newBase;
      continue;
    }
    const prefix = structuredClone(plan.after);
    const step = await replayStep(git, { branch: layer.branch, parent: parent.branch, oldBase, newBase, oldTip });
    plan.steps.push(step);
    if (step.conflict) {
      if (plan.operation.kind === "restack" && plan.moves.length) plan.cleanPrefix = prefix;
      return;
    }
    if (!step.newTip) throw new Error(`Missing replay output for ${layer.branch}`);
    if (step.newTip !== oldTip) plan.moves.push({ branch: layer.branch, old: oldTip, next: step.newTip });
    layer.head = step.newTip;
    layer.base = newBase;
  }
}

async function sync(git: StackGit, plan: StackPlan, stack: GhStack, operation: Extract<StackOperation, { kind: "sync" }>) {
  const index = stack.branches.findIndex(({ branch }) => branch === operation.branch);
  const parent = stack.branches[index - 1];
  const child = stack.branches[index];
  const { onto, merged } = operation;
  if (!child || !parent || (parent.pullRequest && parent.pullRequest.number !== merged.number)
    || ![onto, merged.head, merged.commit].every(isOid) || !await git.ancestor(merged.commit, onto)) {
    throw new Error("The merged parent and its integration into trunk could not be verified");
  }
  const oldTip = requireTip(plan.expectedTips, child.branch);
  let anchor: string | undefined;
  // The child may already have been moved to an earlier trunk. In that case
  // the stale catalog base can include the parent's whole patch series (#586).
  const common = (await git.run(["merge-base", onto, oldTip])).stdout.trim();
  for (const candidate of [child.base, stack.trunk.head, common]) {
    if (candidate && isOid(candidate) && await git.ancestor(merged.commit, candidate)
      && await git.ancestor(candidate, onto) && await git.ancestor(candidate, oldTip)
      && (!anchor || await git.ancestor(anchor, candidate))) anchor = candidate;
  }
  if (!anchor && await git.ancestor(merged.head, oldTip)) anchor = merged.head;
  if (!anchor && child.base && isOid(child.base) && await git.ancestor(child.base, oldTip)
    && await git.ancestor(child.base, merged.head)) anchor = child.base;
  const resolved = operation.conflictResolution;
  if (resolved?.branch === child.branch && resolved.base === onto && oldTip !== resolved.previousTip
    && await git.ancestor(onto, oldTip)) anchor = onto;
  if (!anchor) throw new Error(`Cannot verify the old parent boundary for ${child.branch}`);

  const step = await replayStep(git, {
    branch: child.branch, parent: stack.trunk.branch, oldBase: anchor, newBase: onto, oldTip,
  });
  plan.steps.push(step);
  if (step.conflict) return;
  if (!step.newTip) throw new Error(`Missing replay output for ${child.branch}`);
  if (step.newTip !== oldTip) plan.moves.push({ branch: child.branch, old: oldTip, next: step.newTip });
  parent.pullRequest = { ...parent.pullRequest, number: merged.number, merged: true, mergedHead: merged.head };
  stack.trunk.head = onto;
  child.base = onto;
  child.head = step.newTip;
}

function assertAdoptable(catalog: GhStackCatalog, stack: GhStack, repository: string) {
  if (!repository || (catalog.repository && catalog.repository.toLowerCase() !== repository.toLowerCase())) {
    throw new Error("The inferred stack belongs to a different repository");
  }
  const occupied = new Set(catalog.stacks.flatMap(existing => existing.branches.map(layer => layer.branch)));
  const names = [stack.trunk, ...stack.branches].map(layer => layer.branch);
  if (!stack.branches.length || new Set(names).size !== names.length || stack.branches.some(layer => occupied.has(layer.branch))) {
    throw new Error("The inferred chain overlaps a tracked stack or repeats a branch");
  }
}

export async function planStack(git: StackGit, store: CatalogStore, commonDir: string, operation: StackOperation): Promise<StackPlan> {
  const { catalog: before, sha256 } = await store.read(commonDir);
  requireWritableCatalog(before);
  const after = structuredClone(before);
  let stack: GhStack;
  if (operation.kind === "adopt") {
    stack = structuredClone(operation.stack);
    const extension = operation.extend;
    if (extension) {
      const index = after.stacks.findIndex((candidate) => stackRoot(candidate) === extension);
      const prior = before.stacks[index];
      if (!prior || stackRoot(stack) !== extension || stack.branches[prior.branches.length]?.branch !== operation.from
        || JSON.stringify({ ...stack, branches: stack.branches.slice(0, prior.branches.length) }) !== JSON.stringify(prior)) {
        throw new Error("The tracked stack changed before adding the upper layer");
      }
      assertAdoptable({ ...before, stacks: before.stacks.filter((_, position) => position !== index) }, stack, operation.repository);
      after.stacks[index] = stack;
    } else {
      assertAdoptable(before, stack, operation.repository);
      after.stacks.push(stack);
    }
    after.repository ||= operation.repository;
  } else {
    const match = after.stacks.find(candidate => stackRoot(candidate) === operation.root);
    if (!match) throw new Error("The stack is no longer tracked");
    stack = match;
  }
  const expectedTips = await collectTips(git, [stack.trunk, ...stack.branches]);
  const plan: StackPlan = {
    operation, expectedTips, steps: [], moves: [], worktrees: [], blocked: [], catalogHash: sha256, before, after,
  };
  if (operation.kind === "add_branch") {
    const { branch } = operation;
    await git.output(["check-ref-format", "--branch", branch]);
    if (before.stacks.some(({ trunk, branches }) => trunk.branch === branch || branches.some(layer => layer.branch === branch))) {
      throw new Error(`Branch ${branch} is already tracked in the stack catalog`);
    }
    if (await git.tip(branch) !== null) throw new Error(`Branch ${branch} already exists`);
    const top = stack.branches.at(-1) ?? stack.trunk;
    const tip = requireTip(expectedTips, top.branch);
    stack.branches.push({ branch, head: tip, base: tip });
    plan.moves.push({ branch, old: null, next: tip });
  } else if (operation.kind === "remove") {
    const index = stack.branches.findIndex(layer => layer.branch === operation.branch);
    if (index < 0) throw new Error("The branch is no longer in this stack");
    const removed = stack.branches[index];
    const child = stack.branches[index + 1];
    if (child && operation.mode === "detach" && !child.base) {
      const childTip = requireTip(expectedTips, child.branch);
      const anchors = [removed.head, expectedTips[removed.branch]];
      for (const anchor of anchors) {
        if (anchor && isOid(anchor) && await git.ancestor(anchor, childTip) &&
            (!child.base || await git.ancestor(child.base, anchor))) {
          child.base = anchor;
        }
      }
      if (!child.base) throw new Error(`Cannot determine the old parent boundary for ${child.branch}`);
    }
    stack.branches.splice(index, 1);
    if (!stack.branches.length) after.stacks.splice(after.stacks.indexOf(stack), 1);
    if (child && operation.mode === "detach") await restack(git, plan, stack, index);
    if (child && operation.mode === "forget") {
      // Preserve the forgotten patches in the child's range on a future restack.
      if (removed.base) child.base = removed.base;
      else delete child.base;
    }
  } else if (operation.kind === "sync") {
    await sync(git, plan, stack, operation);
  } else {
    const from = operation.kind === "restack" || operation.kind === "adopt" ? operation.from : undefined;
    const first = from === undefined ? 0 : stack.branches.findIndex(layer => layer.branch === from);
    if (first < 0) throw new Error("The starting branch is no longer in this stack");
    const stop = operation.kind === "restack" ? operation.stopBefore : undefined;
    const end = stop === undefined ? stack.branches.length : stack.branches.findIndex(layer => layer.branch === stop);
    if (end < first) throw new Error("The released branch no longer follows the starting layer");
    if (first === 0 && end > first) stack.trunk.head = requireTip(expectedTips, stack.trunk.branch);
    await restack(git, plan, stack, first, end);
  }
  plan.worktrees = await git.worktrees(plan.moves);
  plan.blocked = await git.dirtyOverlap(plan.worktrees);
  return plan;
}
