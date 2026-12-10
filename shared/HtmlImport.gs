/**
 * Turns an uploaded .html file into the fragment the composer expects.
 *
 * The renderer wraps whatever it is given in its own shell (render_ ->
 * wrapHtml_), so a full document pasted or uploaded as the body ends up as a
 * document inside a document, with a second <head> and <body> that mail clients
 * handle unpredictably. Emails exported from design tools are usually full
 * documents. This keeps only what belongs in the body.
 *
 * It also removes what must never ship in mail: script, frames, forms and
 * inline event handlers. Mail clients strip these anyway, but the console
 * previews the result, and campaign HTML is operator-supplied content that is
 * rendered on a page other people use — so it is cleaned on the way in, not
 * only sandboxed on the way out.
 *
 * Pure — no Store, no Session — so test/qa.mjs runs it directly.
 */
function importEmailHtml_(raw) {
  const warnings = [];
  let html = String(raw == null ? '' : raw).replace(/^﻿/, '');

  const hadStyleBlock = /<style\b/i.test(html);

  // Drop the head wholesale, then take the body's contents; with no <body>,
  // strip the document wrapper tags and keep the rest.
  html = html.replace(/<!doctype[^>]*>/gi, '').replace(/<head\b[\s\S]*?<\/head\s*>/gi, '');
  const body = html.match(/<body\b[^>]*>([\s\S]*?)<\/body\s*>/i);
  html = body ? body[1] : html.replace(/<\/?(?:html|body)\b[^>]*>/gi, '');

  // Elements removed with their contents.
  ['script', 'style', 'iframe', 'object', 'embed', 'form', 'noscript', 'title'].forEach(function (tag) {
    html = html.replace(new RegExp('<' + tag + '\\b[\\s\\S]*?<\\/' + tag + '\\s*>', 'gi'), '');
  });
  // Void / unpaired elements.
  html = html.replace(/<(?:link|meta|base|input|button)\b[^>]*>/gi, '');
  // Inline event handlers and javascript: URLs.
  html = html.replace(/\s+on[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  html = html.replace(/(href|src)\s*=\s*("|')\s*javascript:[^"']*\2/gi, '$1=$2#$2');
  html = html.trim();

  const images = (html.match(/<img\b/gi) || []).length;
  const links = (html.match(/<a\b[^>]*\bhref\s*=/gi) || []).length;
  const bytes = html.length;

  if (!html) warnings.push('Nothing was left after cleaning — the file had no body content.');
  if (hadStyleBlock) {
    warnings.push('The file used a <style> block, which was removed. Many mail clients ignore it, so anything that '
      + 'relied on CSS classes will look plain. Export with "inline CSS" from your design tool, or restyle with inline styles.');
  }
  if (/\b(?:display\s*:\s*(?:flex|grid)|position\s*:\s*(?:absolute|fixed)|float\s*:)/i.test(html)) {
    warnings.push('Uses flex, grid, float or positioning, which Outlook and some webmail clients ignore. Tables are the safe layout.');
  }
  const widths = (html.match(/\bwidth\s*[:=]\s*["']?(\d{3,4})(?:px)?/gi) || [])
    .map(function (w) { return Number(w.replace(/\D/g, '')); })
    .filter(function (n) { return n > 640; });
  if (widths.length) {
    warnings.push('A fixed width of ' + Math.max.apply(null, widths) + 'px is wider than the 600px reading column '
      + 'and will scroll sideways on a phone.');
  }
  if (images > 0) warnings.push(images + ' image(s). Preflight blocks images in first-touch email, because they cost inbox placement.');
  if (links > 1) warnings.push(links + ' links. Preflight allows one in first-touch email.');
  if (html && html.indexOf('{{unsubscribe}}') === -1) {
    warnings.push('No {{unsubscribe}} in the file — add it before sending; preflight blocks without it.');
  }
  if (bytes > 90000) warnings.push('About ' + Math.round(bytes / 1000) + ' KB — Gmail clips messages at about 102 KB.');

  return { fragment: html, warnings: warnings, stats: { bytes: bytes, images: images, links: links } };
}
