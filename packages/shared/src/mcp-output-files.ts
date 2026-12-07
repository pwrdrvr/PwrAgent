import type { AppServerResourceOwner, AppServerThreadOutputFile } from "./contracts/normalized-app-server";
import { isLegacyPwrSnapMediaUrl, isPwrSnapResourceUri } from "./transcript-image-sources";

declare const URL: { canParse(input: string): boolean };

function nonempty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

/** Links from one result share an owner. Keep the first description of each URI. */
export function resourceOutputFiles(owner: AppServerResourceOwner, links: unknown[]): AppServerThreadOutputFile[] {
  const files: AppServerThreadOutputFile[] = [];
  const seen = new Set<string>();
  for (const value of links) {
    if (!value || typeof value !== "object") continue;
    const link = value as Record<string, unknown>;
    const name = nonempty(link.name);
    const uri = nonempty(link.uri);
    if (!name || !uri || seen.has(uri) || !URL.canParse(uri)) continue;
    seen.add(uri);
    const title = nonempty(link.title);
    const mimeType = nonempty(link.mimeType);
    files.push({ kind: "resource", ...owner, uri, name, ...(title ? { title } : {}), ...(mimeType ? { mimeType } : {}) });
  }
  return files;
}

/** Only the call identifies the owner. Text, arguments and result metadata are not provenance. */
export function codexMcpOutputFiles(item: Record<string, unknown>): AppServerThreadOutputFile[] {
  const server = nonempty(item.server);
  if (!server || item.status !== "completed" || item.error || !item.result || typeof item.result !== "object") return [];
  const result = item.result as Record<string, unknown>;
  if (result.isError === true || !Array.isArray(result.content)) return [];
  const links = result.content.filter((block) => block?.type === "resource_link"
    && !(typeof block.mimeType === "string" && block.mimeType.toLowerCase().startsWith("image/")
      && typeof block.uri === "string" && (isPwrSnapResourceUri(block.uri) || isLegacyPwrSnapMediaUrl(block.uri))));
  const environmentId = nonempty(item.environmentId);
  return resourceOutputFiles({ server, ...(environmentId ? { environmentId } : {}) }, links);
}
