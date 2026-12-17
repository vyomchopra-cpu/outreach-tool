/**
 * Whether a Senders row may send right now — the one definition.
 *
 * "Is this sender live" used to be re-derived in five places (scheduling, test
 * send, launch approval, the senders list, the gateway handlers) and they
 * disagreed: scheduleForSender_ never looked at sends_expire_at, so a campaign
 * could be scheduled against a delegation that had already lapsed, and the
 * agent would then refuse every job. Pure — no Store access — so the admin
 * console, the gateway and the tests all run the same function.
 */
function senderState_(row, now) {
  const at = now || new Date();
  if (!row) {
    return { exists: false, active: false, expired: false, canSend: false, stale: true,
             daysLeft: null, permanent: false, expiresAt: null, reason: 'no Senders row (sender has not onboarded)',
             allowed: false, agentStatus: 'revoked' };
  }
  const expiresAt = row.sends_expire_at ? new Date(row.sends_expire_at) : null;
  const expired = !!expiresAt && expiresAt <= at;
  const active = row.status === 'active';
  // Whoever is allowed to take part at all (shared/Config.gs). A row for anyone else — a test account left over from before the
  // outside test access was closed — can never send, however active it still looks in the Sheet.
  const allowed = isAllowedAgentUser_(row.email);
  const lastBeat = row.last_heartbeat ? new Date(row.last_heartbeat) : null;
  const staleMs = GOVERNANCE.agentStaleMinutes * 60 * 1000;

  let reason = '';
  if (!allowed) reason = 'not a ' + REPLY_TO_DOMAIN + ' account';
  else if (!active) reason = 'status is ' + row.status;
  else if (expired) reason = 'the window they granted ended ' + expiresAt.toISOString().slice(0, 10);

  return {
    exists: true,
    active: active,
    expired: expired,
    allowed: allowed,
    // What the sending app is told on each heartbeat. 'expired' and 'revoked' are derived, never stored: a lapsing window or a closed
    // door must reach the agent the moment it applies, not on whatever cadence something rewrites a status column.
    agentStatus: !allowed ? 'revoked' : (expired ? 'expired' : row.status),
    canSend: active && !expired && allowed,
    stale: !lastBeat || (at - lastBeat) > staleMs,
    expiresAt: expiresAt,
    permanent: !expiresAt,
    daysLeft: (!expired && expiresAt) ? Math.ceil((expiresAt - at) / 86400000) : null,
    reason: reason,
  };
}
