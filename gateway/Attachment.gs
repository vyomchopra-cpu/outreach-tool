/**
 * Reading a campaign's attached file back out of the Sheet, for the sender's app (see shared/Attachment.gs).
 * Lives in the gateway because it is the only project that hands the file out.
 */

/**
 * The whole file as base64, pieces put back in order, or null if the campaign has none.
 * Throws if a piece is missing or the size is off: half a file is never sent.
 */
function readAttachment_(campaign) {
  const meta = attachmentMeta_(campaign);
  if (!meta) return null;
  const campaignId = campaign.id;
  const parts = readRows_('Attachments', function (a) { return a.campaign_id === campaignId; })
    .sort(function (a, b) { return Number(a.seq) - Number(b.seq); });
  if (!parts.length) throw new Error('The attachment "' + meta.name + '" is missing');
  let base64 = '';
  parts.forEach(function (p, i) {
    if (Number(p.seq) !== i) throw new Error('The attachment is incomplete (piece ' + i + ' is missing)');
    base64 += String(p.chunk).slice(ATTACHMENT_CELL_PREFIX.length);
  });
  if (base64ByteLength_(base64) !== meta.sizeBytes) throw new Error('The attachment is incomplete (its size does not match)');
  return { name: meta.name, mimeType: meta.mimeType, sizeBytes: meta.sizeBytes, base64: base64 };
}
