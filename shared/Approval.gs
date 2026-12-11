/**
 * Who has agreed to this campaign going out under their name.
 *
 * One answer per sender in the campaign's pool — never "somebody approved". The
 * old gate was a single exec_approved_at on the campaign, so once a campaign had
 * several senders, ONE of them approving cleared the gate for all the others (and
 * hid the campaign from their review queue). Each person's consent is theirs.
 *
 * Pure: takes the rows it needs and returns a verdict, so the admin console, the
 * gateway and the tests all run the same function. Loading the rows is
 * approvalInputsFor_ (admin/Store.gs).
 *
 * A sender counts as approved when they can send right now (active, inside the
 * window they granted) AND one of:
 *   - they recorded an explicit approval of THIS campaign;
 *   - they hold a standing "blanket" approval (they were never going to be shown
 *     a queue — blanket is their decision for everything in the window);
 *   - a campaign from before per-sender approvals has exec_approved_at and either
 *     has one sender, or the named approver is this sender.
 * An explicit rejection always wins, and a sender who cannot send is "unavailable"
 * whatever else is true — approving does not revive an expired window.
 */
function approvalStateFromData_(campaign, data, now) {
  const at = now || new Date();
  const pool = String(campaign.sender_pool || '').split(',').filter(Boolean);
  if (pool.length === 0) {
    return { ok: false, perSender: [], pending: [], reason: 'no sender assigned', via: '', approvedBy: '' };
  }
  const senders = {};
  (data.senders || []).forEach(function (s) { senders[s.email] = s; });
  const blanket = {};
  // A campaign written by a self-serve member says approval_policy = 'each': a standing "blanket" yes was given to
  // an operator the sender trusts, not to whoever has a login, so it does not cover this campaign.
  if (String(campaign.approval_policy || '') !== 'each') {
    (data.delegations || []).forEach(function (d) {
      if (d.status === 'approved' && d.approval_mode === 'blanket') blanket[d.delegator_email] = true;
    });
  }
  const decisions = {};
  (data.approvals || []).forEach(function (a) {
    if (a.campaign_id === campaign.id) decisions[a.sender_email] = a; // the latest row wins
  });
  const legacyApprover = campaign.exec_approved_at ? String(campaign.exec_approved_by || '').toLowerCase() : '';

  const perSender = pool.map(function (email) {
    const st = senderState_(senders[email], at);
    const decision = decisions[email];
    const out = { email: email, state: 'waiting', via: '', detail: '' };
    if (decision && decision.decision === 'rejected') { out.state = 'rejected'; return out; }
    if (!st.canSend) { out.state = 'unavailable'; out.detail = st.reason; return out; }
    if (decision && decision.decision === 'approved') { out.state = 'approved'; out.via = 'explicit'; return out; }
    if (blanket[email]) { out.state = 'approved'; out.via = 'blanket'; return out; }
    if (legacyApprover && (pool.length === 1 || legacyApprover === email.toLowerCase())) {
      out.state = 'approved'; out.via = 'legacy'; return out;
    }
    return out;
  });

  const pending = perSender.filter(function (p) { return p.state !== 'approved'; });
  const ok = pending.length === 0;
  const viaSet = {};
  perSender.forEach(function (p) { if (p.via) viaSet[p.via] = true; });
  return {
    ok: ok,
    perSender: perSender,
    pending: pending.map(function (p) { return p.email; }),
    reason: ok ? '' : 'waiting on ' + pending.map(function (p) {
      return p.email + (p.state === 'unavailable' ? ' (' + p.detail + ')' : p.state === 'rejected' ? ' (rejected)' : '');
    }).join(', '),
    via: ok && Object.keys(viaSet).length === 1 ? Object.keys(viaSet)[0] : (ok ? 'mixed' : ''),
    approvedBy: perSender.filter(function (p) { return p.state === 'approved'; })
      .map(function (p) { return p.email; }).join(', '),
  };
}
