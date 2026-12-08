/**
 * Last GitHub Enterprise hosts discovered from `gh auth status --json hosts`
 * during this Settings session.
 *
 * Settings → Plugins & MCPs reads this cache to annotate its GitHub Enterprise
 * suggestion row without spawning `gh` just to render the list.
 */

let cachedEnterpriseHosts: readonly string[] | undefined;

export function readCachedGithubEnterpriseHosts(): readonly string[] | undefined {
  return cachedEnterpriseHosts;
}

export function writeCachedGithubEnterpriseHosts(hosts: readonly string[]): void {
  cachedEnterpriseHosts = [...hosts];
}

export function resetCachedGithubEnterpriseHosts(): void {
  cachedEnterpriseHosts = undefined;
}
