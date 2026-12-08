/** Turn error class for a wait that expired; the session may still produce a final, so these turns are revivable. */
export const SESSION_WAIT_TIMEOUT_ERROR_CLASS = 'session_wait_timeout';

export function isSessionWaitTimeout(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /^Timed out waiting for (?:accepted Direct Chat )?session .+(?: to produce a final response\.|: native Codex session was not captured; terminal output was rejected\.)$/u.test(message);
}
