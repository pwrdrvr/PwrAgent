import { ipcMain } from "electron";
import type {
  ReadProjectForgeLinksRequest,
  ReadProjectForgeLinksResponse,
} from "@pwragent/shared/contracts/project-forge-links";
import { PROJECT_FORGE_LINKS_READ_CHANNEL } from "../../../shared/ipc";
import { getDesktopBackendRegistry } from "../../app-server/backend-registry";
import { getDesktopAppServerService } from "../../app-server/desktop-app-server-service";
import { readNamedForgeRemotesForDirectory } from "../../pr-status/git-remote";
import { PR_METADATA_PRIORITY } from "../../pr-status/pr-metadata-process";
import {
  createProjectForgeLinksReader,
  type ProjectForgeLinksReader,
} from "../../pr-status/project-forge-links";
import { isFederationWindowWebContents } from "../window";

let reader: ProjectForgeLinksReader | undefined;

function projectForgeLinksReader(): ProjectForgeLinksReader {
  reader ??= createProjectForgeLinksReader({
    readRemotes: (cwd, { fresh }) => readNamedForgeRemotesForDirectory(cwd, {
      fresh,
      // The operator is pointing at this project's card.
      demand: { priority: () => PR_METADATA_PRIORITY.selected },
    }),
    readRepository: (repository, signal) =>
      getDesktopAppServerService().getForgeCiClient().readRepository(repository, signal),
  });
  return reader;
}

/**
 * The card names a project by its directory key, never a path: Git runs only
 * in a checkout this instance listed. A federation window shows another
 * machine's projects, whose paths name nothing here.
 */
export function registerProjectForgeLinksIpc(): void {
  unregisterProjectForgeLinksIpc();
  ipcMain.handle(
    PROJECT_FORGE_LINKS_READ_CHANNEL,
    async (event, request: ReadProjectForgeLinksRequest): Promise<ReadProjectForgeLinksResponse> => {
      if (isFederationWindowWebContents(event?.sender)) return { status: "unavailable" };
      const key = typeof request?.directoryKey === "string" ? request.directoryKey : "";
      const path = key ? getDesktopBackendRegistry().readNavigationDirectoryPath(key) : undefined;
      if (!path) return { status: "unavailable" };
      return { status: "ready", links: await projectForgeLinksReader()(path) };
    },
  );
}

export function unregisterProjectForgeLinksIpc(): void {
  ipcMain.removeHandler(PROJECT_FORGE_LINKS_READ_CHANNEL);
}
