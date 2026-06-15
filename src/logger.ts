/**
 * Minimal local logger that replaces `debugLogger` from `@google/gemini-cli-core`.
 * Gated by the CODEX_BRIDGE_DEBUG env var so normal runs stay quiet.
 */
const DEBUG = process.env['CODEX_BRIDGE_DEBUG'] === '1';

export const debugLogger = {
  log(message: string): void {
    if (DEBUG) console.error(`[debug] ${message}`);
  },
  error(message: string): void {
    console.error(message);
  },
};
