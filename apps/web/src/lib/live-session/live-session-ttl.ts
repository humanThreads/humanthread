/**
 * One place for the LiveSession lifetime so every writer agrees.
 *
 * A page interaction deliberately has no business timeout, so an Attempt can
 * stay waiting far longer than one TTL. The Worker renews the session on each
 * heartbeat, which keeps the member's link usable for exactly as long as an
 * execution target is actually alive.
 */
export const LIVE_SESSION_TTL_MS = 30 * 60 * 1_000;

export function liveSessionExpiresAt(now: Date, ttlMs: number = LIVE_SESSION_TTL_MS): Date {
  return new Date(now.getTime() + ttlMs);
}
