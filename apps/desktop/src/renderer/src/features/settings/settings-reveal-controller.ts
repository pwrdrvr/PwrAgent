import type { SettingsRevealTarget } from "./settings-search";

/**
 * The life of one Settings search reveal, with no React in it, so a test can
 * drive it on a virtual clock.
 *
 * A result issues a request. The field it names reveals itself when it
 * renders. If it has not rendered by `fallbackMs` (a pane that loads its
 * rows), the request also lets the field's card reveal meanwhile; the field
 * still takes over if it renders before `expiryMs`. A newer request replaces
 * an older one at once, and nothing reveals for a replaced or expired request.
 */

/** A search result for the open page to bring into view. */
export type SettingsRevealRequest = SettingsRevealTarget & {
  id: number;
  /** The field has not rendered in time: its card may reveal meanwhile. */
  sectionFallback?: boolean;
};

/** Field and card each reveal a request at most once. */
export type SettingsRevealClaim = `${number}:${"field" | "section"}`;

export type SettingsRevealTimers = {
  setTimeout: (run: () => void, ms: number) => number;
  clearTimeout: (handle: number) => void;
};

export const SETTINGS_REVEAL_FALLBACK_MS = 1_200;
export const SETTINGS_REVEAL_EXPIRY_MS = 5_000;

export class SettingsRevealController {
  private request: SettingsRevealRequest | undefined;
  private nextId = 1;
  private readonly claims = new Set<SettingsRevealClaim>();
  private readonly timers: number[] = [];

  constructor(
    private readonly clock: SettingsRevealTimers,
    private readonly onChange: (request: SettingsRevealRequest | undefined) => void,
    private readonly fallbackMs = SETTINGS_REVEAL_FALLBACK_MS,
    private readonly expiryMs = SETTINGS_REVEAL_EXPIRY_MS,
  ) {}

  current(): SettingsRevealRequest | undefined {
    return this.request;
  }

  issue(target: SettingsRevealTarget): SettingsRevealRequest {
    this.clearTimers();
    // A claim belongs to one request; the older ones can never be asked again.
    this.claims.clear();
    const request: SettingsRevealRequest = { ...target, id: this.nextId++ };
    this.set(request);
    if (request.kind === "field" && request.sectionSlug !== undefined) {
      this.timers.push(this.clock.setTimeout(() => {
        if (this.request?.id !== request.id || this.claims.has(`${request.id}:field`)) return;
        this.set({ ...this.request, sectionFallback: true });
      }, this.fallbackMs));
    }
    this.timers.push(this.clock.setTimeout(() => {
      if (this.request?.id !== request.id) return;
      this.clearTimers();
      this.set(undefined);
    }, this.expiryMs));
    return request;
  }

  /**
   * True once per claim, and only for the live request: a field or card that
   * renders after its request was replaced or expired reveals nothing.
   */
  claim(key: SettingsRevealClaim): boolean {
    if (this.request === undefined || !key.startsWith(`${this.request.id}:`) || this.claims.has(key)) {
      return false;
    }
    this.claims.add(key);
    return true;
  }

  dispose(): void {
    this.clearTimers();
  }

  private set(request: SettingsRevealRequest | undefined): void {
    this.request = request;
    this.onChange(request);
  }

  private clearTimers(): void {
    for (const handle of this.timers.splice(0)) this.clock.clearTimeout(handle);
  }
}

/** Whether a field labelled `label`, in a card slugged `slug`, answers `request`. */
export function settingsFieldRevealMatches(
  request: SettingsRevealRequest | undefined,
  label: string,
  slug: string | undefined,
): boolean {
  return request !== undefined
    && request.kind === "field"
    && request.label === label
    && (request.sectionSlug === undefined || request.sectionSlug === slug);
}

/**
 * Whether a card answers `request`: its own result, or, once the request falls
 * back, the card a field that has not rendered belongs in. A group is found
 * by its title, a card by its slug.
 */
export function settingsSectionRevealMatches(
  request: SettingsRevealRequest | undefined,
  card: { slug?: string; title: string; group: boolean },
): boolean {
  if (request === undefined) return false;
  if (request.kind === "field") {
    return request.sectionFallback === true
      && !card.group
      && request.sectionSlug !== undefined
      && request.sectionSlug === card.slug;
  }
  return card.group
    ? request.group === true && request.label === card.title
    : request.group !== true
      && (request.sectionSlug !== undefined ? request.sectionSlug === card.slug : request.label === card.title);
}
