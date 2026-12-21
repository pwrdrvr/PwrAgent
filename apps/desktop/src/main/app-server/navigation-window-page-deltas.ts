import { createHash, randomUUID } from "node:crypto";
import { NAVIGATION_QUERY_MAX_RESULT_BYTES, type NavigationQueryPage } from "@pwragent/shared/contracts/navigation";
import { NAVIGATION_WINDOW_PROJECT_PROOF_LIMIT, sharedNavigationThreadKeyBytes } from "@pwragent/shared/navigation-metadata-dependencies";
import {
  NAVIGATION_REMOTE_OWNER_MAX_BYTES,
  navigationQueryPageBudgetBytes,
  navigationRemoteOwnerBytes,
} from "@pwragent/shared/navigation-remote-owner";
import { navigationMetadataHash, navigationPageFingerprints, navigationPageSlots, type PageFingerprints } from "../navigation-page-slots";

type Baseline = PageFingerprints & { scope: string; token: string; metadataHash?: string };

/** Row baselines retain fingerprints. The bounded proof dictionary can resend a lost definition. */
export class NavigationWindowPageDeltas {
  private readonly baselines = new Map<string, Baseline>();
  private readonly projectProofTokens = new WeakMap<readonly string[], string>();
  private readonly projectProofs = new Map<string, readonly string[]>();

  encode(consumer: string, base: string, page: NavigationQueryPage,
    project?: { sender: number; view: string }): NavigationQueryPage {
    // The codec has already admitted this immutable page. A window patch
    // would require a fresh JSON budget and a second baseline protocol.
    if (page.remoteOwner?.codecBytes !== undefined) return page;
    return this.encodeRows(consumer, base, project ? this.encodeProjectProof(project, page) : page);
  }

  private encodeProjectProof({ sender, view }: { sender: number; view: string }, page: NavigationQueryPage): NavigationQueryPage {
    const { metadataDependencies, ...rows } = page;
    if (!metadataDependencies || page.remoteOwner || page.coverage.state !== "complete") return page;
    const { threadKeys, ...remainder } = metadataDependencies;
    if (!threadKeys.length || sharedNavigationThreadKeyBytes(threadKeys) === undefined) return page;
    let token = this.projectProofTokens.get(threadKeys);
    if (!token) {
      token = randomUUID();
      this.projectProofTokens.set(threadKeys, token);
    }
    const key = JSON.stringify([sender, view, token]);
    const known = this.projectProofs.delete(key);
    const result = known ? { ...rows, windowProjectProof: { token, remainder } }
      : { ...page, windowProjectProof: { token } };
    if (navigationQueryPageBudgetBytes(result) > NAVIGATION_QUERY_MAX_RESULT_BYTES) return page;
    this.projectProofs.set(key, threadKeys);
    if (this.projectProofs.size > NAVIGATION_WINDOW_PROJECT_PROOF_LIMIT) this.projectProofs.delete(this.projectProofs.keys().next().value!);
    return result;
  }

  readProjectProof(sender: number, view: string, token: string): readonly string[] | undefined {
    return this.projectProofs.get(JSON.stringify([sender, view, token]));
  }

  private encodeRows(consumer: string, base: string, page: NavigationQueryPage): NavigationQueryPage {
    if (page.unchanged || page.rangeUnchanged) return page;
    const directories = Boolean(page.directories?.length && !page.entries.length);
    const collection = directories ? page.directories! : page.entries;
    // A peer patch has already been expanded. Each renderer has its own
    // baseline, including when a filtered directory has no visible rows.
    const metadataHash = page.remoteOwner && !page.modelGroups ? navigationMetadataHash(page) : undefined;
    if (!collection.length && !metadataHash) return page;
    // Filled rows share the viewer's owner label, capabilities and disclosure
    // preferences. A change to that block invalidates every filled row.
    const scope = createHash("sha256").update(JSON.stringify([page.ownerEpoch, page.queryKey, page.remoteOwner, directories])).digest("base64url");
    const prior = this.baselines.get(consumer);
    const fingerprints = navigationPageFingerprints(page);
    const token = randomUUID();
    let result: NavigationQueryPage = { ...page, windowPagePatch: { token } };
    if (base && prior?.scope === scope && prior.token === base) {
      const { slots, orderKeys } = navigationPageSlots(prior, fingerprints);
      const reuseMetadata = metadataHash && prior.metadataHash === metadataHash;
      if (reuseMetadata || slots.some((slot) => slot >= 0)) {
        const changed = (_: unknown, position: number) => slots[position] === -1;
        result = { ...page, ...(directories ? { directories: page.directories!.filter(changed) } : { entries: page.entries.filter(changed) }),
          windowPagePatch: { token, base, slots, ...(directories ? { directories: true } : {}),
            ...(Object.keys(orderKeys).length ? { orderKeys } : {}) } };
        if (reuseMetadata) {
          result.windowPagePatch!.metadataUnchanged = true;
          delete result.metadataDependencies;
        }
      }
    }
    if (page.remoteOwner) result.windowPagePatch!.ownerContentBytes = navigationQueryPageBudgetBytes(page);
    const resultOwnerBytes = result.remoteOwner
      ? (() => {
          const { remoteOwner: _owner, ...content } = result;
          return Buffer.byteLength(JSON.stringify(content), "utf8");
        })()
      : navigationQueryPageBudgetBytes(result);
    if (resultOwnerBytes > NAVIGATION_QUERY_MAX_RESULT_BYTES
      || navigationRemoteOwnerBytes(result) > NAVIGATION_REMOTE_OWNER_MAX_BYTES) return page;
    this.baselines.delete(consumer);
    if (this.baselines.size >= 128) this.baselines.delete(this.baselines.keys().next().value!);
    this.baselines.set(consumer, { token, scope, metadataHash, ...fingerprints });
    return result;
  }
}
