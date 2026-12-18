/**
 * Starting rows for common provider setups, and one-line hints for the
 * variables they use. A preset only adds rows; the operator still chooses
 * vault keys and fills in values. Model IDs are shown as examples, never
 * added on their own.
 */

export type ProviderEnvPresetRow = {
  name: string;
  /** A starting value; empty asks the operator to fill it in. */
  value?: string;
  /** The row takes a vault key. */
  secret?: boolean;
};

export type ProviderEnvPreset = {
  id: string;
  label: string;
  rows: readonly ProviderEnvPresetRow[];
  exampleModels?: readonly string[];
};

const HTTPS_PROXY_PRESET: ProviderEnvPreset = {
  id: "proxy",
  label: "HTTPS proxy",
  rows: [
    { name: "HTTPS_PROXY", value: "" },
    { name: "NO_PROXY", value: "localhost,127.0.0.1" },
  ],
};

const CLAUDE_PRESETS: readonly ProviderEnvPreset[] = [
  {
    id: "bedrock",
    label: "Amazon Bedrock",
    rows: [
      { name: "CLAUDE_CODE_USE_BEDROCK", value: "1" },
      { name: "AWS_REGION", value: "us-east-1" },
      { name: "AWS_BEARER_TOKEN_BEDROCK", secret: true },
    ],
    exampleModels: ["us.anthropic.claude-opus-4-1-20250805-v1:0", "us.anthropic.claude-sonnet-4-5-20250929-v1:0"],
  },
  {
    id: "vertex",
    label: "Google Vertex AI",
    rows: [
      { name: "CLAUDE_CODE_USE_VERTEX", value: "1" },
      { name: "CLOUD_ML_REGION", value: "us-east5" },
      { name: "ANTHROPIC_VERTEX_PROJECT_ID", value: "" },
    ],
    exampleModels: ["claude-opus-4-1@20250805", "claude-sonnet-4-5@20250929"],
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    rows: [
      { name: "ANTHROPIC_BASE_URL", value: "https://openrouter.ai/api" },
      { name: "ANTHROPIC_AUTH_TOKEN", secret: true },
      { name: "ANTHROPIC_API_KEY", value: "" },
    ],
    exampleModels: ["anthropic/claude-sonnet-4.5", "anthropic/claude-opus-4.1"],
  },
  {
    id: "gateway",
    label: "Company gateway",
    rows: [
      { name: "ANTHROPIC_BASE_URL", value: "" },
      { name: "ANTHROPIC_AUTH_TOKEN", secret: true },
    ],
  },
  HTTPS_PROXY_PRESET,
];

const GEMINI_PRESETS: readonly ProviderEnvPreset[] = [
  {
    id: "vertex",
    label: "Vertex AI",
    rows: [
      { name: "GOOGLE_GENAI_USE_VERTEXAI", value: "true" },
      { name: "GOOGLE_CLOUD_PROJECT", value: "" },
      { name: "GOOGLE_CLOUD_LOCATION", value: "us-central1" },
    ],
  },
  {
    id: "gemini-api-key",
    label: "Gemini API key",
    rows: [{ name: "GEMINI_API_KEY", secret: true }],
  },
  HTTPS_PROXY_PRESET,
];

const OPENAI_COMPATIBLE_PRESETS: readonly ProviderEnvPreset[] = [
  {
    id: "openai-compatible",
    label: "OpenAI-compatible",
    rows: [
      { name: "OPENAI_BASE_URL", value: "" },
      { name: "OPENAI_API_KEY", secret: true },
      { name: "OPENAI_MODEL", value: "" },
    ],
  },
  HTTPS_PROXY_PRESET,
];

export function providerEnvPresets(backendId: string): readonly ProviderEnvPreset[] {
  if (backendId === "claude") return CLAUDE_PRESETS;
  if (backendId === "acp:gemini") return GEMINI_PRESETS;
  if (backendId === "acp:qwen") return OPENAI_COMPATIBLE_PRESETS;
  return [HTTPS_PROXY_PRESET];
}

const HINTS: Readonly<Record<string, string>> = {
  CLAUDE_CODE_USE_BEDROCK: "Claude Code sends requests to Amazon Bedrock.",
  AWS_REGION: "Bedrock region. Model IDs with a us. prefix need a US region.",
  AWS_BEARER_TOKEN_BEDROCK: "Bedrock API key. Or set AWS_PROFILE to use an AWS CLI profile instead.",
  AWS_PROFILE: "An AWS CLI profile name. PwrAgent never reads ~/.aws.",
  CLAUDE_CODE_USE_VERTEX: "Claude Code sends requests to Vertex AI.",
  CLOUD_ML_REGION: "Vertex region, such as us-east5 or global.",
  ANTHROPIC_VERTEX_PROJECT_ID: "Your Google Cloud project.",
  GOOGLE_APPLICATION_CREDENTIALS: "Path to a service account file. Leave unset to use gcloud's sign-in.",
  ANTHROPIC_BASE_URL: "Requests go here instead of api.anthropic.com.",
  ANTHROPIC_AUTH_TOKEN: "Sent as Authorization: Bearer to the base URL.",
  ANTHROPIC_API_KEY: "Leave empty for OpenRouter, which reads only the bearer token.",
  NODE_EXTRA_CA_CERTS: "Path to your company's CA certificate, for a gateway with a private certificate.",
  HTTPS_PROXY: "Proxy for outbound requests. Put a proxy password in the vault.",
  NO_PROXY: "Hosts that skip the proxy.",
  GOOGLE_GENAI_USE_VERTEXAI: "Gemini CLI sends requests to Vertex AI.",
  GOOGLE_CLOUD_PROJECT: "Your Google Cloud project.",
  GOOGLE_CLOUD_LOCATION: "Vertex region, such as us-central1.",
  GEMINI_API_KEY: "A Gemini API key from Google AI Studio.",
  OPENAI_BASE_URL: "An OpenAI-compatible endpoint, ending in /v1.",
  OPENAI_API_KEY: "The endpoint's API key.",
  OPENAI_MODEL: "The model the agent uses by default.",
};

export function providerEnvHint(name: string): string | undefined {
  return HINTS[name.trim().toUpperCase()];
}
