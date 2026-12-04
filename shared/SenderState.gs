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
             daysLeft: null, permanent: false, expiresAt: null, reason: 'no Senders row (sender has not onboarded)' };
  }
  const expiresAt = row.sends_expire_at ? new Date(row.sends_expire_at) : null;
  const expired = !!expiresAt && expiresAt <= at;
  const active = row.status === 'active';
  const lastBeat = row.last_heartbeat ? new Date(row.last_heartbeat) : null;
  const staleMs = GOVERNANCE.agentStaleMinutes * 60 * 1000;

  let reason = '';
  if (!active) reason = 'status is ' + row.status;
  else if (expired) reason = 'the window they granted ended ' + expiresAt.toISOString().slice(0, 10);

  return {
    exists: true,
    active: active,
    expired: expired,
    canSend: active && !expired,
    stale: !lastBeat || (at - lastBeat) > staleMs,
    expiresAt: expiresAt,
    permanent: !expiresAt,
    daysLeft: (!expired && expiresAt) ? Math.ceil((expiresAt - at) / 86400000) : null,
    reason: reason,
  };
}
