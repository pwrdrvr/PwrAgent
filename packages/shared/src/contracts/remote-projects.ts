export const REMOTE_PROJECT_MANAGEMENT_CAPABILITY = "remote_project_management_v1";
export const REMOTE_PROJECT_CLONE_CANCELLED_MESSAGE = "Cloning was cancelled.";

export type RemoteProjectLocation = {
  root: string;
  segments: string[];
};

export type RemoteProjectRequests = {
  listRoots: { action: "listRoots" };
  browse: { action: "browse"; location: RemoteProjectLocation; filter?: string };
  register: { action: "register"; location: RemoteProjectLocation };
  clone: { action: "clone"; root: string; url: string; branch?: string; folderName?: string; requestId: string };
  cancelClone: { action: "cancelClone"; requestId: string };
};

export type RemoteProjectAction = keyof RemoteProjectRequests;
export type RemoteProjectRequest = RemoteProjectRequests[RemoteProjectAction];

export type RegisteredRemoteProject = {
  directoryKey: string;
  directoryPath: string;
  directoryLabel: string;
};

export type RemoteProjectResults = {
  listRoots: { action: "listRoots"; roots: string[] };
  browse: { action: "browse"; folders: string[]; truncated: boolean };
  register: { action: "register"; project: RegisteredRemoteProject };
  clone: { action: "clone"; project: RegisteredRemoteProject };
  cancelClone: { action: "cancelClone"; requested: boolean };
};

export type RemoteProjectResult = RemoteProjectResults[RemoteProjectAction];

export type InvokeRemoteProject = (instanceId: string, request: RemoteProjectRequest) => Promise<RemoteProjectResult>;
