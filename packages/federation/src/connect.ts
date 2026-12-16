export interface ConnectLink {
  account: string;
  host: string;
}

export type HostAction = "start" | "grants" | "unlink";

export function hostProof(link: ConnectLink, action: HostAction, at: number, port?: number) {
  return new TextEncoder().encode(JSON.stringify(["PwrAgent Connect v3", link.account, link.host, action, at, port ?? null]));
}

export const connectKey = /^[A-Za-z0-9_-]{43}$/;
export const accountId = /^[a-f0-9]{64}$/;
export const hostId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
