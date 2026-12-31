import type { LaunchPicks } from "./launch";
import type { Tab } from "./dashboard-state";

/**
 * What a person chose in Settings. Every one of these changes what the app
 * does. Do not add one before the app acts on it.
 */
export type Preferences = {
  /** The lens the app opens on, or where it was left. */
  opens: "last" | Exclude<Tab, "Settings">;
  /** Where a new thread starts. The name is kept to show while it is away. */
  computer?: { id: string; name: string };
  /** Direct pairing for the next call. Automatic when absent. */
  voiceComputer?: { id: string; name: string };
  /** What a new thread's model, level and speed open on. */
  model: "computer" | "recent";
  /** What a new thread's access opens on. Full Access is chosen in the sheet, never by default here. */
  access: "computer" | "default" | "auto";
  /** Where a reply goes first while its thread works. */
  delivery: "steer" | "queue";
  /** What Return does in a message. */
  enter: "line" | "send";
  text: "system" | "small" | "large" | "largest";
  /** Where a web link opens. Swift reads this one from the saved text. */
  links: "browser" | "app";
  /** Whether a spoken answer can approve a request. Off means that approvals need a tap. */
  voiceApproval: "voice" | "tap";
  /** Only for explicit requests to start new threads from Mobile Voice. */
  voiceLaunch: "ask" | "always";
};

const choices = {
  opens: ["last", "Threads", "Attention", "Inbox", "Reviews"],
  model: ["computer", "recent"],
  access: ["computer", "default", "auto"],
  delivery: ["steer", "queue"],
  enter: ["line", "send"],
  text: ["system", "small", "large", "largest"],
  links: ["browser", "app"],
  voiceApproval: ["voice", "tap"],
  voiceLaunch: ["ask", "always"],
} as const satisfies { [Key in Exclude<keyof Preferences, "computer" | "voiceComputer">]: readonly Preferences[Key][] };

/** What the app did before it had Settings, so an update changes nothing. */
export const defaultPreferences: Preferences = {
  opens: "last", model: "computer", access: "computer", delivery: "steer", enter: "line", text: "system", links: "browser",
  voiceApproval: "voice",
  voiceLaunch: "ask",
};

/** Read saved preferences. Another build can have written them, so each value that does not fit is its default. */
export function readPreferences(saved: unknown): Preferences {
  let value: unknown;
  try { value = typeof saved === "string" ? JSON.parse(saved) : undefined; } catch { /* Nothing readable is nothing chosen. */ }
  const given = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const result: Record<string, unknown> = { ...defaultPreferences };
  for (const [key, allowed] of Object.entries(choices)) {
    if ((allowed as readonly unknown[]).includes(given[key])) result[key] = given[key];
  }
  const computer = given.computer as Preferences["computer"] | null | undefined;
  if (computer && typeof computer === "object" && typeof computer.id === "string" && computer.id.length <= 128
    && typeof computer.name === "string") result.computer = { id: computer.id, name: computer.name.slice(0, 128) };
  const voice = given.voiceComputer as Preferences["voiceComputer"];
  if (voice && typeof voice.id === "string" && voice.id.trim() && voice.id.length <= 128 && typeof voice.name === "string") {
    result.voiceComputer = { id: voice.id, name: voice.name.slice(0, 128) };
  }
  return result as Preferences;
}

/** An explicit choice is binding even when offline. Automatic prefers live
 * voice, then other live pairings, then offline. Equal reach keeps order. */
export function callComputer<T extends { id: string; connected: boolean; voice: boolean; carries: number }>(
  paired: readonly T[], chosen?: string,
): T | undefined {
  if (chosen !== undefined) return paired.find(item => item.id === chosen);
  let best: T | undefined, rank = -1;
  for (const item of paired) {
    const priority = !item.connected ? 0 : item.voice ? 2 : 1;
    if (!best || priority > rank || priority === rank && item.carries > best.carries) {
      best = item;
      rank = priority;
    }
  }
  return best;
}

const textScale: Record<Preferences["text"], number> = { system: 1, small: .88, large: 1.15, largest: 1.32 };

/**
 * Size the page's text beside the iPhone's own setting, never in place of it.
 * Lists and transcripts are in rem, so the root carries it. Call it again when
 * the person comes back, as they can have changed the size in iOS meanwhile.
 */
export function applyTextSize(choice: Preferences["text"]) {
  const root = document.documentElement;
  root.style.fontSize = "";
  if (choice === "system") return;
  const system = parseFloat(getComputedStyle(root).fontSize) || 17;
  root.style.fontSize = Math.round(system * textScale[choice] * 100) / 100 + "px";
}

/** The picks a new thread opens with, before the person changes any. */
export function openingPicks(preferences: Preferences, offered: readonly string[] | undefined): LaunchPicks {
  const { access } = preferences;
  // A provider without that access keeps what the computer opens on.
  return access !== "computer" && offered?.includes(access) ? { access } : {};
}

let approval = defaultPreferences.voiceApproval;

/** Whether a voice session may approve a request that the person answers aloud. */
export function voiceApprovals() {
  return approval === "voice";
}

/** Holds the preferences of this run. A change applies at once and is then saved. */
export class PreferenceStore {
  current: Preferences;

  constructor(saved: unknown, private readonly write: (json: string) => Promise<unknown>,
    private readonly voiceApprovalChanged?: () => void) {
    this.current = readPreferences(saved);
    approval = this.current.voiceApproval;
  }

  async set(change: Partial<Preferences>) {
    this.current = { ...this.current, ...change };
    approval = this.current.voiceApproval;
    if ("voiceApproval" in change) this.voiceApprovalChanged?.();
    if ("text" in change) applyTextSize(this.current.text);
    await this.write(JSON.stringify(this.current));
  }
}
