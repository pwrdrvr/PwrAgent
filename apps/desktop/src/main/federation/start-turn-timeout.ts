/**
 * An owner answers a turn start, or a review that is one, only once the agent
 * has launched. Claude alone
 * may spend 30s on each of three MCP steps, so the default 30s RPC deadline
 * reported sends that had landed as failed. This covers the owner's worst case.
 */
export const START_TURN_TIMEOUT_MS = 180_000;
