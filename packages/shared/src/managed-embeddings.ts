export type ManagedEmbeddingStatus = {
  model: { name: string; bytes: number; context: number };
  runtime: { name: string; bytes: number };
  selected: boolean;
  phase: "idle" | "downloading" | "starting" | "activating" | "cancelling" | "ready" | "failed";
  downloadedBytes: number;
  error?: string;
};

export type ManagedEmbeddingAction = "status" | "enable" | "cancel";
