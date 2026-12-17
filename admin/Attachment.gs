/**
 * Saving a campaign's attachment (see shared/Attachment.gs for where it lives and why).
 * `att` is what the Send screen hands over: { name, base64 }. The type and the size are worked out here.
 */

/** '' if `att` may be attached, otherwise why not. Used before anything is created, so a refusal leaves nothing behind. */
function attachmentInputProblem_(att) {
  if (!att) return '';
  const base64 = String(att.base64 || '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(base64) || base64.length % 4 !== 0) return 'The attachment did not upload properly — choose the file again.';
  return attachmentProblem_(att.name, base64ByteLength_(base64));
}

function saveAttachment_(campaignId, att, actor) {
  const problem = attachmentInputProblem_(att);
  if (problem) throw new Error(problem);
  ensureTab_('Attachments');
  const base64 = String(att.base64);
  const name = attachmentCleanName_(att.name);
  const size = base64ByteLength_(base64);
  const rows = [];
  for (let i = 0, seq = 0; i < base64.length; i += ATTACHMENT_CHUNK_CHARS, seq++) {
    rows.push({ id: campaignId + '-a' + seq, campaign_id: campaignId, name: name, mime_type: attachmentMimeType_(name), size_bytes: size,
      seq: seq, chunk: ATTACHMENT_CELL_PREFIX + base64.slice(i, i + ATTACHMENT_CHUNK_CHARS), uploaded_by: actor, uploaded_at: new Date() });
  }
  appendRows_('Attachments', rows);
  updateRow_('Campaigns', campaignId, { attachment_name: name, attachment_bytes: size });
  logEvent_(actor, 'config_change', { campaignId: campaignId, detail: { action: 'attach_file', name: name, bytes: size } });
  return { name: name, sizeBytes: size };
}
