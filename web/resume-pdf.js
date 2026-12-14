/* findmeajob: turn plain resume text into a clean one-page resume layout (centered name, ruled section
 * headings, bold role lines with dates on the right, bullets) and print it to PDF in the browser.
 * The PDF has real, selectable text, so applicant tracking systems can read it. Nothing leaves the browser. */
window.FMJResumePDF = (() => {
  'use strict';
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const MON = '(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?|Spring|Summer|Fall|Winter)\\.?';
  const ONE = `(?:(?:Expected|Exp\\.|Anticipated)\\s+)?(?:${MON}\\s+)?(?:19|20)\\d{2}`;
  const DATE_AT_END = new RegExp(`\\s+(${ONE}(?:\\s*[–—-]+\\s*(?:${ONE}|Present|Current|Now))?)\\s*$`, 'i');
  const DATE_ONLY = new RegExp(`^(${ONE}(?:\\s*[–—-]+\\s*(?:${ONE}|Present|Current|Now))?)$`, 'i');
  const GPA_ONLY = /^((?:Cumulative\s+|Overall\s+|Major\s+)?GPA:?\s*[\d.]+(?:\s*\/\s*[\d.]+)?)$/i;
  const BULLET = /^\s*[●•▪◦·∙‣○■□➢►\-*–]\s+/;
  const isHeading = (l) => l.length <= 40 && /[A-Z]/.test(l) && l === l.toUpperCase() && /^[A-Z][A-Z &/,+-]*$/.test(l.trim());

  /** Plain text -> blocks: { name, contact, sections: [{ title, items: [...] }] } */
  function parse(text) {
    const lines = String(text || '').replace(/\r/g, '').split('\n').map((l) => l.replace(/\s+$/, '').replace(/^\s+/, '')).filter((l) => l.trim());
    const out = { name: '', contact: [], sections: [] };
    let i = 0;
    if (lines[0] && !isHeading(lines[0])) out.name = lines[i++].trim();
    while (i < lines.length && !isHeading(lines[i]) && out.contact.length < 3) out.contact.push(lines[i++].trim());
    let sec = null, last = null;
    const push = (item) => { if (!sec) { sec = { title: '', items: [] }; out.sections.push(sec); } sec.items.push(item); last = item; };
    for (; i < lines.length; i++) {
      const l = lines[i].trim();
      if (isHeading(l)) { sec = { title: l, items: [] }; out.sections.push(sec); last = null; continue; }
      // Some PDF text puts the right-aligned date or GPA on its own line: join it to the line before.
      if (last && last.type === 'line' && DATE_ONLY.test(l)) { Object.assign(last, { type: 'entry', left: last.text, date: l.replace(/\s*[–—-]+\s*/, ' – ') }); continue; }
      if (last && last.type === 'line' && GPA_ONLY.test(l)) { Object.assign(last, { type: 'sub', left: last.text, right: l }); continue; }
      if (BULLET.test(l)) { push({ type: 'bullet', text: l.replace(BULLET, '') }); continue; }
      const d = DATE_AT_END.exec(l);
      if (d && d.index > 0) { push({ type: 'entry', left: l.slice(0, d.index).trim(), date: d[1].replace(/\s*[–—-]+\s*/, ' – ') }); continue; }
      // A line that wraps a bullet (PDF text often breaks long bullets across lines).
      if (last && last.type === 'bullet' && !/[:|]/.test(l.slice(0, 40)) && (/^[a-z(,&]/.test(l) || !/[.!?]$/.test(last.text))) { last.text += ' ' + l; continue; }
      const g = /\s+((?:Cumulative\s+|Overall\s+|Major\s+)?GPA:?\s*[\d.]+(?:\s*\/\s*[\d.]+)?)\s*$/i.exec(l);
      if (g && g.index > 0) { push({ type: 'sub', left: l.slice(0, g.index).trim(), right: g[1] }); continue; }
      const kv = /^([A-Z][A-Za-z &/+-]{1,40}):\s+(.+)$/.exec(l);
      if (kv) { push({ type: 'kv', key: kv[1], value: kv[2] }); continue; }
      push({ type: 'line', text: l });
    }
    return out;
  }

  // "Role, Org | stack" -> bold "Role, Org |", then the stack (italic, except under Experience).
  const entryLeft = (s, italic) => {
    const k = s.indexOf(' | ');
    if (k < 0) return `<b>${esc(s)}</b>`;
    const rest = esc(s.slice(k + 3));
    return `<b>${esc(s.slice(0, k))} |</b> ${italic ? `<i>${rest}</i>` : rest}`;
  };
  const contactPart = (x) => /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(x) ? `<a href="mailto:${esc(x)}">${esc(x)}</a>` : esc(x);
  const contactLine = (s) => s.split(/\s*\|\s*/).map(contactPart).join(' | ');

  function html(text, title = 'Resume') {
    const r = parse(text);
    let body = '';
    if (r.name) body += `<h1>${esc(r.name)}</h1>`;
    for (const c of r.contact) body += `<p class="contact">${contactLine(c)}</p>`;
    for (const s of r.sections) {
      if (s.title) body += `<h2>${esc(s.title)}</h2>`;
      let open = false;
      for (const it of s.items) {
        if (it.type === 'bullet') { if (!open) { body += '<ul>'; open = true; } body += `<li>${esc(it.text)}</li>`; continue; }
        if (open) { body += '</ul>'; open = false; }
        if (it.type === 'entry') body += `<div class="entry"><span>${entryLeft(it.left, !/experience/i.test(s.title))}</span><b class="date">${esc(it.date)}</b></div>`;
        else if (it.type === 'sub') body += `<div class="entry sub"><i>${esc(it.left)}</i><span class="date">${esc(it.right)}</span></div>`;
        else if (it.type === 'kv') body += /coursework/i.test(it.key) ? `<p class="kv"><i>${esc(it.key)}: ${esc(it.value)}</i></p>` : `<p class="kv"><b>${esc(it.key)}:</b> ${esc(it.value)}</p>`;
        else body += `<p>${esc(it.text)}</p>`;
      }
      if (open) body += '</ul>';
    }
    const font = (f, w, st) => `@font-face { font-family: "Caladea"; src: url("${new URL(`vendor/fonts/caladea-${f}.woff2`, location.href).href}") format("woff2"); font-weight: ${w}; font-style: ${st}; }`;
    return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${esc(title)}</title><style>
      ${font('regular', 400, 'normal')} ${font('bold', 700, 'normal')} ${font('italic', 400, 'italic')} ${font('bolditalic', 700, 'italic')}
      @page { size: letter; margin: 0; }
      :root { --fs: 10pt; }
      html { background: #e9e9e6; }
      body { margin: 0; color: #000; font-size: var(--fs); line-height: 1.2; font-family: Caladea, Cambria, Georgia, "Times New Roman", serif; }
      .page { box-sizing: border-box; width: 8.5in; min-height: 11in; margin: 16px auto; padding: 0.28in 0.4in 0.35in; background: #fff; box-shadow: 0 1px 6px rgba(0,0,0,.15); }
      @media print { html { background: #fff; } .page { margin: 0; box-shadow: none; width: auto; min-height: 0; } }
      h1 { font-size: calc(var(--fs) * 2); font-weight: 700; text-align: center; margin: 0 0 1pt; line-height: 1.15; }
      .contact { text-align: center; margin: 0; }
      .contact a { color: #1155cc; text-decoration: underline; }
      h2 { font-size: calc(var(--fs) * 1.1); font-weight: 700; text-transform: uppercase; margin: 7pt 0 5pt; padding-bottom: 1pt; border-bottom: 0.75pt solid #000; break-after: avoid; }
      .entry { display: flex; justify-content: space-between; gap: 12pt; margin: 3pt 0 0; break-after: avoid; }
      h2 + .entry { margin-top: 0; }
      .entry > :first-child { flex: 1; min-width: 0; }
      .entry .date { white-space: nowrap; }
      .entry.sub { margin-top: 0; }
      .entry.sub i { font-style: normal; }
      p { margin: 0; }
      ul { margin: 0; padding-left: 18pt; list-style: none; }
      li { position: relative; break-inside: avoid; }
      li::before { content: "\\25CF"; position: absolute; left: -13pt; font-family: "DejaVu Sans", "Arial Unicode MS", "Segoe UI Symbol", sans-serif; font-size: calc(var(--fs) * .8); top: 0.5pt; }
    </style></head><body><div class="page"><div class="content">${body}</div></div><script>
      // Shrink the text a little (down to 9pt) so the resume fits on one page, like a hand-tuned template.
      (function () {
        var c = document.querySelector('.content'), fs = 10, max = Math.floor((11 - 0.63) * 96) - 4;  // 11in page minus top/bottom padding
        function fit() { while (c.offsetHeight > max && fs > 9) { fs -= 0.25; document.documentElement.style.setProperty('--fs', fs + 'pt'); } }
        if (document.fonts && document.fonts.ready) document.fonts.ready.then(fit); fit();
      })();
    <\/script></body></html>`;
  }

  return { parse, html };
})();
