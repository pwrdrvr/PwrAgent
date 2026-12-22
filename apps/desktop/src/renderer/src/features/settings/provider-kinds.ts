import {
  DECISION_PROVIDER_IDS,
  decisionLocalEndpointProblem,
  resolveDecisionModelSettings,
  type DecisionModelListing,
  type DecisionProviderId,
} from "@pwragent/shared/decision-models";
import { normalizeEmbeddingEndpoint } from "@pwragent/shared/embeddings";
import {
  type DesktopSettingsSecretState,
  type DesktopSettingsSnapshot,
} from "@pwragent/shared/contracts/settings";
import { resolveActiveDictationProvider } from "../../../../shared/audio-transcription";

// The providers' routes, names and on/off state live here rather than in
// their panes, so the nav and the jump palette's Settings results can list
// them without loading the panes.

export const DECISION_PROVIDER_FOCUS: Record<DecisionProviderId, string> = {
  local: "decision-local",
  jev: "decision-jev",
};

export const DECISION_PROVIDER_NAMES: Record<DecisionProviderId, string> = {
  local: "Local decision model",
  jev: "TypeSafe Jev",
};

const UNSET_SECRET: DesktopSettingsSecretState = { configured: false, source: "unset", writable: false };

export function decisionSecrets(snapshot: DesktopSettingsSnapshot) {
  return snapshot.models.decisionSecrets ?? { localApiKey: UNSET_SECRET, jevApiKey: UNSET_SECRET };
}

export const OPENAI_DECISIONS_FOCUS = "openai-decisions";

export function openAIDecisionsKeyState(snapshot: DesktopSettingsSnapshot): DesktopSettingsSecretState {
  return snapshot.models.openaiDecisions?.apiKey ?? UNSET_SECRET;
}

/** Whether agents may run decisions on OpenAI. On unless turned off. */
export function openAIDecisionsEnabled(snapshot: DesktopSettingsSnapshot): boolean {
  return snapshot.models.openaiDecisions?.enabled !== false;
}

export const AUDIO_TRANSCRIPTION_FOCUS = "audio-transcription";

export const EMBEDDINGS_FOCUS = "embeddings";

/** The Embeddings nav row: off, a hosted provider without a key, a stored
 *  address the client refuses, or no dot. Valid settings say nothing about
 *  whether a server answers, so only a hosted provider with a key is green. */
function embeddingsNav(snapshot: DesktopSettingsSnapshot): {
  keyReady: boolean;
  nav: ModelServiceEntry["nav"];
} {
  const settings = snapshot.models.embeddings;
  const provider = settings?.provider ?? "off";
  if (provider === "off") return { keyReady: true, nav: OFF_NAV };
  if (settings?.managedLocal === true) return { keyReady: true, nav: { chip: "Managed" } };
  const endpointProblem = normalizeEmbeddingEndpoint(provider, settings?.endpoint)
    ? undefined
    : "invalid";
  if (provider === "local") {
    return { keyReady: true, nav: endpointProblem ? { dot: "bad", chip: "invalid" } : {} };
  }
  const keyReady = snapshot.models.embeddingsKeyPresent === true;
  return { keyReady, nav: navState(keyReady, endpointProblem) };
}

/**
 * The kinds of AI provider, in the order the Settings nav and the AI
 * Providers page list them. Both group their rows under these headings, so
 * the providers that are not agent harnesses can be found without scrolling
 * the AI Providers page to its end.
 */
export type ProviderKind = "harness" | "local" | "direct-api" | "credentials";

export type ProviderKindEntry = {
  kind: ProviderKind;
  label: string;
  description: string;
};

export const THIRD_PARTY_MODELS = {
  label: "Third-party models",
  description: "OpenAI-compatible endpoints for Codex and OpenCode",
  name: "Model providers",
  focus: "model-providers",
};

export const PROVIDER_KINDS: ReadonlyArray<ProviderKindEntry> = [
  {
    kind: "harness",
    label: "Harnesses",
    description: "Agent programs that run threads",
  },
  {
    kind: "local",
    label: "On this computer",
    description: "A model server on loopback; nothing leaves this computer",
  },
  {
    kind: "direct-api",
    label: "Direct API",
    description: "Hosted APIs called with your key",
  },
  {
    kind: "credentials",
    label: "Credentials",
    description: "Named provider API keys shared across features",
  },
];

/** A kind's heading, for the nav and the AI Providers page alike. */
export function providerKindLabel(kind: ProviderKind): string {
  return PROVIDER_KINDS.find((entry) => entry.kind === kind)?.label ?? kind;
}

/** The local decision model must listen on loopback (see
 *  `decisionLocalEndpointProblem`); Jev is a hosted API. A new decision
 *  provider fails typecheck here until it is given a kind. */
const DECISION_PROVIDER_KIND: Record<
  DecisionProviderId,
  Exclude<ProviderKind, "harness" | "credentials">
> = {
  local: "local",
  jev: "direct-api",
};

/** A provider that is not an agent harness: it has its own AI Providers
 *  screen under `focus`, but runs no threads. */
export type ModelServiceEntry = {
  focus: string;
  name: string;
  kind: Exclude<ProviderKind, "harness">;
  /** False only when the provider needs an API key and has none. */
  keyReady: boolean;
  /** What a nav row shows without opening the screen. The dot is
   *  `aria-hidden`, so every state but "ok" also carries a chip word. No
   *  dot means not known yet: a local server not asked yet. */
  nav: { dot?: "ok" | "off" | "bad"; chip?: string };
  decisionProvider?: DecisionProviderId;
};

/** A provider the operator turned off, whatever its key or address. */
const OFF_NAV: ModelServiceEntry["nav"] = { dot: "off", chip: "off" };

function navState(
  keyReady: boolean,
  endpointProblem: string | undefined,
): ModelServiceEntry["nav"] {
  if (!keyReady) return { dot: "off", chip: "no key" };
  // A hand-edited config can hold an address the client refuses.
  if (endpointProblem) return { dot: "bad", chip: "invalid" };
  return { dot: "ok" };
}

/**
 * The local decision model is green only once a server answered at its
 * address, as a harness is green only once it is installed. Valid settings
 * say nothing about whether anything is running there. A server that lists
 * models but not the chosen one is flagged, as the Model field flags it.
 */
function localServerNav(
  listing: DecisionModelListing | undefined,
  model: string,
): ModelServiceEntry["nav"] {
  if (!listing) return {};
  if (listing.ok) {
    return listing.models.length > 0 && !listing.models.some((listed) => listed.id === model)
      ? { dot: "bad", chip: "no model" }
      : { dot: "ok" };
  }
  return listing.unreachable
    ? { dot: "off", chip: "offline" }
    : { dot: "bad", chip: "error" };
}

/** The Audio transcription nav row: green when dictation has an engine, as
 *  the composer microphone decides it. Apple Speech runs on this Mac with no
 *  key, so its row says "local" rather than asking for one. */
function audioTranscriptionNav(
  snapshot: DesktopSettingsSnapshot,
  keyReady: boolean,
): ModelServiceEntry["nav"] {
  const enabled = snapshot.models.audioTranscriptionEnabled?.value;
  if (enabled === false) return OFF_NAV;
  const provider = snapshot.models.audioTranscriptionProvider?.value ?? "auto";
  const appleAvailability = snapshot.models.audioTranscriptionAppleStatus?.availability;
  const active = resolveActiveDictationProvider({
    enabled,
    provider,
    appleAvailability,
    hasOpenAiKey: keyReady,
  });
  if (active === "apple") return { dot: "ok", chip: "local" };
  if (active === "openai") return { dot: "ok" };
  if (provider !== "openai" && appleAvailability === "assets-missing") {
    return { dot: "off", chip: "no model" };
  }
  return { dot: "off", chip: provider === "apple" ? "not ready" : "no key" };
}

/** Every non-harness provider, in display order. The nav and the AI
 *  Providers page both read this list, so one cannot gain a row the other
 *  lacks. `localDecisionListing` is the local server's latest model-list
 *  read, undefined until it has been asked. */
export function modelServiceEntries(
  snapshot: DesktopSettingsSnapshot,
  localDecisionListing?: DecisionModelListing,
): ModelServiceEntry[] {
  const decision = resolveDecisionModelSettings(snapshot.models.decisionModels);
  const localEndpointProblem = decisionLocalEndpointProblem(decision.localEndpoint);
  const decisions = DECISION_PROVIDER_IDS.map((provider): ModelServiceEntry => {
    const keyReady =
      provider === "local" || decisionSecrets(snapshot).jevApiKey.configured;
    const settingsNav = navState(keyReady, provider === "local" ? localEndpointProblem : undefined);
    return {
      focus: DECISION_PROVIDER_FOCUS[provider],
      name: DECISION_PROVIDER_NAMES[provider],
      kind: DECISION_PROVIDER_KIND[provider],
      keyReady,
      nav: !decision.enabled[provider] ? OFF_NAV
        : provider === "local" && settingsNav.dot === "ok" ? localServerNav(localDecisionListing, decision.localModel)
          : settingsNav,
      decisionProvider: provider,
    };
  });
  const openAIKeyReady = openAIDecisionsKeyState(snapshot).configured;
  const transcriptionKeyReady = Boolean(snapshot.models.audioTranscriptionApiKey?.configured);
  const services: ModelServiceEntry[] = [
    ...decisions,
    {
      focus: OPENAI_DECISIONS_FOCUS,
      name: "OpenAI Decisions",
      kind: "direct-api",
      keyReady: openAIKeyReady,
      nav: openAIDecisionsEnabled(snapshot)
        ? navState(openAIKeyReady, undefined)
        : OFF_NAV,
    },
    {
      focus: AUDIO_TRANSCRIPTION_FOCUS,
      name: "Audio transcription",
      kind: "direct-api",
      keyReady: transcriptionKeyReady,
      nav: audioTranscriptionNav(snapshot, transcriptionKeyReady),
    },
    {
      focus: EMBEDDINGS_FOCUS,
      name: "Embeddings",
      kind: "direct-api",
      ...embeddingsNav(snapshot),
    },
  ];
  // Stable sort into kind order, so a group's rows stay contiguous.
  const rank = (kind: ProviderKind) =>
    PROVIDER_KINDS.findIndex((entry) => entry.kind === kind);
  return services.sort((a, b) => rank(a.kind) - rank(b.kind));
}

/** The non-harness kinds that have providers, each with its rows, in
 *  display order. */
export function modelServicesByKind(
  snapshot: DesktopSettingsSnapshot,
): Array<{ kind: ProviderKindEntry; services: ModelServiceEntry[] }> {
  const services = modelServiceEntries(snapshot);
  return PROVIDER_KINDS.map((kind) => ({
    kind,
    services: services.filter((service) => service.kind === kind.kind),
  })).filter((group) => group.services.length > 0);
}
