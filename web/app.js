/* findmeajob: job board + application tracker. Plain JS, no build step.
 * Feed: data/jobs.json  ->  { generated_at, jobs: [{ id, title, company, location, remote, job_type,
 *        role_category, url, date_posted, source, season?, salary?, sponsorship?, tags?, active? }] }
 * Tracker data lives in localStorage (use Backup/Restore to move it between browsers). */
(() => {
  'use strict';

  const STORE_KEY = 'findmeajob.v1';
  const FEED_URL = 'data/jobs.json';
  const STATUSES = [
    ['applied', 'Applied'], ['oa', 'Online assessment'], ['phone', 'Recruiter / phone screen'],
    ['interview', 'Interviewing'], ['final', 'Final round'], ['offer', 'Offer'],
    ['rejected', 'Rejected'], ['ghosted', 'No response'], ['withdrawn', 'Withdrawn'],
  ];
  const STATUS_LABEL = Object.fromEntries(STATUSES);
  const ACTIVE = new Set(['applied', 'oa', 'phone', 'interview', 'final']);
  const ROLE_LABEL = { swe: 'SWE', ai_ml: 'AI / ML', data: 'Data', other: 'Other' };
  const TYPE_LABEL = { internship: 'Internship', fulltime: 'Full time' };

  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const safeUrl = (u) => (/^https?:\/\//i.test(u || '') ? u : '');

  /* ---------- dates ---------- */
  const pad = (n) => String(n).padStart(2, '0');
  const todayISO = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
  const parseDay = (s) => { if (!s) return null; const [y, m, d] = s.slice(0, 10).split('-').map(Number); return new Date(y, m - 1, d); };
  const daysAgo = (s) => { const d = parseDay(s); if (!d) return Infinity; const t = parseDay(todayISO()); return Math.round((t - d) / 864e5); };
  const fmtDay = (s, opts = { month: 'short', day: 'numeric' }) => { const d = parseDay(s); return d ? d.toLocaleDateString(undefined, opts) : ''; };
  const ageLabel = (s) => { const n = daysAgo(s); if (n <= 0) return 'Today'; if (n === 1) return '1d ago'; if (n < 30) return `${n}d ago`; return fmtDay(s); };
  const groupLabel = (s) => { const n = daysAgo(s); if (n <= 0) return 'Today'; if (n === 1) return 'Yesterday'; return fmtDay(s, { weekday: 'short', month: 'short', day: 'numeric', year: parseDay(s).getFullYear() !== new Date().getFullYear() ? 'numeric' : undefined }); };

  /* ---------- storage ---------- */
  function load() {
    try { const d = JSON.parse(localStorage.getItem(STORE_KEY)); if (d && Array.isArray(d.applications)) return { hidden: [], ...d }; } catch {}
    return { applications: [], hidden: [] };
  }
  let db = load();
  const save = () => localStorage.setItem(STORE_KEY, JSON.stringify(db));

  /* ---------- state ---------- */
  let feed = { generated_at: null, jobs: [] };
  const ui = { view: 'jobs', type: 'all', roles: new Set(['swe', 'ai_ml']), q: '', age: 0, showHidden: false, aq: '', status: '' };

  const appliedJobIds = () => new Set(db.applications.map((a) => a.job_id).filter(Boolean));

  /* ---------- feed ---------- */
  async function loadFeed() {
    try {
      const r = await fetch(FEED_URL, { cache: 'no-store' });
      if (!r.ok) throw new Error(r.status);
      feed = await r.json();
    } catch (e) {
      if (window.SAMPLE_FEED) feed = window.SAMPLE_FEED;
      else showNotice(`Couldn't load ${FEED_URL}. Open the site through a web server (for example <code>python3 -m http.server</code> in this folder) rather than as a file.`);
    }
    feed.jobs = (feed.jobs || []).filter((j) => j && j.id && j.active !== false);
    if (feed.jobs.length && feed.jobs.every((j) => j.source === 'sample')) showNotice('Showing sample postings until the live job feed is connected.');
    const g = feed.generated_at ? new Date(feed.generated_at) : null;
    $('#updated').textContent = g && !isNaN(g) ? `Jobs updated ${g.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}` : '';
    render();
  }
  function showNotice(html) { const n = $('#feedNotice'); n.innerHTML = html; n.hidden = false; }

  /* ---------- jobs view ---------- */
  function filteredJobs() {
    const applied = appliedJobIds();
    const hidden = new Set(db.hidden);
    const q = ui.q.trim().toLowerCase();
    return feed.jobs
      .filter((j) => !applied.has(j.id))
      .filter((j) => ui.showHidden || !hidden.has(j.id))
      .filter((j) => ui.type === 'all' || j.job_type === ui.type)
      .filter((j) => ui.roles.has(j.role_category || 'other'))
      .filter((j) => !ui.age || daysAgo(j.date_posted) < ui.age)
      .filter((j) => !q || `${j.company} ${j.title} ${j.location} ${(j.tags || []).join(' ')}`.toLowerCase().includes(q))
      .sort((a, b) => (b.date_posted || '').localeCompare(a.date_posted || '') || a.company.localeCompare(b.company));
  }

  const PAGE = 150;
  let limit = PAGE;
  function renderJobs(keepLimit) {
    if (!keepLimit) limit = PAGE;
    const all = filteredJobs();
    const jobs = all.slice(0, limit);
    const hidden = new Set(db.hidden);
    let html = '', lastGroup = null;
    for (const j of jobs) {
      const g = groupLabel(j.date_posted);
      if (g !== lastGroup) { html += `<tr class="daterow"><td colspan="6">${esc(g)}</td></tr>`; lastGroup = g; }
      const url = safeUrl(j.url);
      const extra = [j.season, j.salary, j.sponsorship].filter(Boolean).map(esc).join(' · ');
      const isHidden = hidden.has(j.id);
      html += `<tr data-id="${esc(j.id)}" class="${isHidden ? 'hiddenjob' : ''}">
        <td class="age">${esc(ageLabel(j.date_posted))}${daysAgo(j.date_posted) <= 1 ? '<span class="new">NEW</span>' : ''}</td>
        <td class="co">${esc(j.company)}</td>
        <td><div class="title">${esc(j.title)}</div><div class="sub">${esc(ROLE_LABEL[j.role_category] || 'Other')}${extra ? ' · ' + extra : ''}</div></td>
        <td><span class="pill ${esc(j.job_type)}">${esc(TYPE_LABEL[j.job_type] || j.job_type)}</span></td>
        <td>${esc(j.location)}</td>
        <td class="right">
          ${url ? `<a class="btn small" href="${esc(url)}" target="_blank" rel="noopener" data-act="open">Apply ↗</a>` : ''}
          <button class="btn small primary" data-act="mark">Mark applied</button>
          <button class="linkbtn" data-act="${isHidden ? 'unhide' : 'hide'}" title="${isHidden ? 'Show again' : 'Not interested'}">${isHidden ? 'Unhide' : 'Hide'}</button>
        </td></tr>`;
    }
    $('#jobsBody').innerHTML = html;
    $('#jobsEmpty').hidden = all.length > 0;
    $('#matchCount').textContent = all.length ? `${all.length.toLocaleString()} matching` : '';
    $('#more').hidden = all.length <= limit;
    $('#more').textContent = `Show more (${(all.length - limit).toLocaleString()} left)`;
  }

  /* ---------- applied view ---------- */
  function renderSummary() {
    const counts = {};
    for (const a of db.applications) counts[a.status] = (counts[a.status] || 0) + 1;
    const active = db.applications.filter((a) => ACTIVE.has(a.status)).length;
    const cards = [['', 'Total', db.applications.length], ['_active', 'In progress', active],
      ...STATUSES.filter(([k]) => counts[k]).map(([k, l]) => [k, l, counts[k]])];
    $('#summary').innerHTML = cards.map(([k, l, n]) => `<div class="stat ${ui.status === k ? 'on' : ''}" data-status="${k}"><b>${n}</b><span>${esc(l)}</span></div>`).join('');
  }

  function renderApplied() {
    const q = ui.aq.trim().toLowerCase();
    const rows = db.applications
      .filter((a) => !ui.status || (ui.status === '_active' ? ACTIVE.has(a.status) : a.status === ui.status))
      .filter((a) => !q || `${a.company} ${a.title} ${a.location} ${a.notes} ${a.contact}`.toLowerCase().includes(q))
      .sort((a, b) => (b.applied_date || '').localeCompare(a.applied_date || '') || (b.created || 0) - (a.created || 0));
    $('#appliedBody').innerHTML = rows.map((a) => {
      const url = safeUrl(a.url);
      const dueSoon = a.next_date && daysAgo(a.next_date) >= -2 && ACTIVE.has(a.status);
      const opts = STATUSES.map(([k, l]) => `<option value="${k}" ${k === a.status ? 'selected' : ''}>${esc(l)}</option>`).join('');
      return `<tr data-app="${esc(a.uid)}">
        <td><div class="title">${url ? `<a href="${esc(url)}" target="_blank" rel="noopener" style="color:inherit">${esc(a.company)}</a>` : esc(a.company)}</div>
            <div class="sub">${esc(a.title)}${a.location ? ' · ' + esc(a.location) : ''}</div></td>
        <td><span class="pill ${esc(a.job_type)}">${esc(TYPE_LABEL[a.job_type] || a.job_type || '')}</span></td>
        <td class="age" title="${esc(a.applied_date)}">${esc(fmtDay(a.applied_date))}<div class="sub">${esc(ageLabel(a.applied_date))}</div></td>
        <td><select class="status s-${esc(a.status)}" data-act="status">${opts}</select>
            ${a.status_updated && a.status_updated !== a.applied_date ? `<div class="sub">since ${esc(fmtDay(a.status_updated))}</div>` : ''}</td>
        <td>${a.next_step || a.next_date ? `<div>${esc(a.next_step)}</div><div class="sub ${dueSoon ? 'due' : ''}">${esc(fmtDay(a.next_date))}</div>` : '<span class="muted">—</span>'}</td>
        <td><div class="notes">${esc(a.notes) || '<span class="muted">—</span>'}</div></td>
        <td class="right"><button class="btn small" data-act="edit">Edit</button><button class="linkbtn" data-act="delete" title="Remove from tracker">Remove</button></td>
      </tr>`;
    }).join('');
    $('#appliedEmpty').hidden = rows.length > 0;
    if (!db.applications.length) $('#appliedEmpty').textContent = 'Nothing here yet. Mark a job as applied from the Jobs tab and it shows up here.';
    else if (!rows.length) $('#appliedEmpty').textContent = 'No applications match.';
  }

  function render() {
    const applied = appliedJobIds();
    const hidden = new Set(db.hidden);
    $('#jobsCount').textContent = feed.jobs.filter((j) => !applied.has(j.id) && !hidden.has(j.id)).length;
    $('#appliedCount').textContent = db.applications.length;
    renderJobs(true); renderSummary(); renderApplied();
  }

  /* ---------- dialog ---------- */
  const dlg = $('#appDialog'), form = $('#appForm');
  form.status.innerHTML = STATUSES.map(([k, l]) => `<option value="${k}">${esc(l)}</option>`).join('');
  $('#statusFilter').innerHTML += STATUSES.map(([k, l]) => `<option value="${k}">${esc(l)}</option>`).join('');
  let editing = null; // { mode: 'new'|'edit', job?, app? }

  function openDialog(mode, src) {
    editing = { mode, src };
    const v = mode === 'edit' ? src : {
      company: src?.company || '', title: src?.title || '', job_type: src?.job_type || 'internship',
      location: src?.location || '', url: src?.url || '', applied_date: todayISO(), status: 'applied',
      next_step: '', next_date: '', contact: '', resume: '', notes: '',
    };
    for (const k of ['company', 'title', 'job_type', 'location', 'url', 'applied_date', 'status', 'next_step', 'next_date', 'contact', 'resume', 'notes']) form[k].value = v[k] || '';
    const fromFeed = mode === 'new' && src;
    $('#dlgTitle').textContent = mode === 'edit' ? 'Edit application' : fromFeed ? 'Did you apply?' : 'Add an application';
    $('#dlgSub').textContent = fromFeed ? `Confirm and it moves to your Applied list. You can change any of this later.` : mode === 'edit' ? '' : 'For jobs you found somewhere else.';
    $('#dlgSave').textContent = mode === 'edit' ? 'Save' : fromFeed ? 'Yes, I applied' : 'Add';
    dlg.showModal();
    (fromFeed ? form.applied_date : form.company).focus();
  }
  $('#dlgCancel').onclick = () => dlg.close();
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(form));
    const today = todayISO();
    if (editing.mode === 'edit') {
      const a = editing.src;
      if (a.status !== f.status) { a.history = [...(a.history || []), { status: f.status, date: today }]; a.status_updated = today; }
      Object.assign(a, f);
      toast('Saved');
    } else {
      const job = editing.src || {};
      db.applications.push({
        uid: (crypto.randomUUID ? crypto.randomUUID() : String(Date.now() + Math.random())),
        job_id: job.id || null, role_category: job.role_category || null, date_posted: job.date_posted || null,
        source: job.source || 'manual', created: Date.now(), ...f,
        status_updated: f.applied_date, history: [{ status: f.status, date: f.applied_date }],
      });
      toast(`Moved ${f.company} to Applied`, job.id ? () => { db.applications = db.applications.filter((a) => a.job_id !== job.id); save(); render(); } : null);
    }
    save(); dlg.close(); render();
  });

  /* ---------- events ---------- */
  $$('.tab').forEach((t) => t.onclick = () => {
    ui.view = t.dataset.view;
    $$('.tab').forEach((x) => x.classList.toggle('active', x === t));
    $('#view-jobs').hidden = ui.view !== 'jobs';
    $('#view-applied').hidden = ui.view !== 'applied';
  });
  let qTimer;
  $('#q').oninput = (e) => { clearTimeout(qTimer); qTimer = setTimeout(() => { ui.q = e.target.value; renderJobs(); }, 150); };
  $('#more').onclick = () => { limit += PAGE * 2; renderJobs(true); };
  $('#aq').oninput = (e) => { ui.aq = e.target.value; renderApplied(); };
  $('#age').onchange = (e) => { ui.age = +e.target.value; renderJobs(); };
  $('#showHidden').onchange = (e) => { ui.showHidden = e.target.checked; renderJobs(); };
  $$('#typeSeg button').forEach((b) => b.onclick = () => { ui.type = b.dataset.type; $$('#typeSeg button').forEach((x) => x.classList.toggle('on', x === b)); renderJobs(); });
  $$('#roleChips input').forEach((c) => c.onchange = () => { c.checked ? ui.roles.add(c.value) : ui.roles.delete(c.value); renderJobs(); });
  $('#statusFilter').onchange = (e) => { ui.status = e.target.value; renderSummary(); renderApplied(); };
  $('#summary').onclick = (e) => {
    const s = e.target.closest('.stat'); if (!s) return;
    ui.status = ui.status === s.dataset.status ? '' : s.dataset.status;
    $('#statusFilter').value = STATUS_LABEL[ui.status] ? ui.status : '';
    renderSummary(); renderApplied();
  };

  $('#jobsBody').onclick = (e) => {
    const btn = e.target.closest('[data-act]'); if (!btn) return;
    const id = btn.closest('tr').dataset.id;
    const job = feed.jobs.find((j) => j.id === id);
    const act = btn.dataset.act;
    if (act === 'mark') openDialog('new', job);
    if (act === 'hide') { db.hidden.push(id); save(); render(); toast(`Hid ${job.company}`, () => { db.hidden = db.hidden.filter((x) => x !== id); save(); render(); }); }
    if (act === 'unhide') { db.hidden = db.hidden.filter((x) => x !== id); save(); render(); }
  };

  $('#appliedBody').addEventListener('change', (e) => {
    if (e.target.dataset.act !== 'status') return;
    const a = db.applications.find((x) => x.uid === e.target.closest('tr').dataset.app);
    a.status = e.target.value; a.status_updated = todayISO();
    a.history = [...(a.history || []), { status: a.status, date: a.status_updated }];
    save(); render();
  });
  $('#appliedBody').onclick = (e) => {
    const btn = e.target.closest('[data-act]'); if (!btn || btn.dataset.act === 'status') return;
    const uid = btn.closest('tr').dataset.app;
    const a = db.applications.find((x) => x.uid === uid);
    if (btn.dataset.act === 'edit') openDialog('edit', a);
    if (btn.dataset.act === 'delete') {
      const i = db.applications.indexOf(a);
      db.applications.splice(i, 1); save(); render();
      toast(`Removed ${a.company}`, () => { db.applications.splice(i, 0, a); save(); render(); });
    }
  };
  $('#addManual').onclick = () => openDialog('new', null);

  /* ---------- export / backup ---------- */
  function download(name, text, type) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  $('#exportCsv').onclick = () => {
    const cols = ['company', 'title', 'job_type', 'location', 'applied_date', 'status', 'status_updated', 'next_step', 'next_date', 'contact', 'resume', 'url', 'notes'];
    const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const lines = [cols.join(','), ...db.applications.map((a) => cols.map((c) => cell(c === 'status' ? STATUS_LABEL[a.status] : a[c])).join(','))];
    download(`applications-${todayISO()}.csv`, lines.join('\n'), 'text/csv');
  };
  $('#backup').onclick = () => download(`findmeajob-backup-${todayISO()}.json`, JSON.stringify(db, null, 2), 'application/json');
  $('#restore').onchange = async (e) => {
    const file = e.target.files[0]; if (!file) return;
    try {
      const d = JSON.parse(await file.text());
      if (!Array.isArray(d.applications)) throw new Error('bad file');
      const have = new Set(db.applications.map((a) => a.uid));
      const added = d.applications.filter((a) => a.uid && !have.has(a.uid));
      db.applications.push(...added);
      db.hidden = [...new Set([...db.hidden, ...(d.hidden || [])])];
      save(); render(); toast(`Restored ${added.length} application${added.length === 1 ? '' : 's'}`);
    } catch { toast("That file isn't a findmeajob backup"); }
    e.target.value = '';
  };

  /* ---------- toast ---------- */
  let toastTimer;
  function toast(msg, undo) {
    const t = $('#toast');
    t.innerHTML = `<span>${esc(msg)}</span>${undo ? '<button>Undo</button>' : ''}`;
    t.hidden = false;
    if (undo) t.querySelector('button').onclick = () => { undo(); t.hidden = true; };
    clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), 5000);
  }

  // Keep tabs in sync if the tracker is open in two windows.
  window.addEventListener('storage', (e) => { if (e.key === STORE_KEY) { db = load(); render(); } });
  // Refresh the feed every 30 minutes while the page is open.
  setInterval(loadFeed, 30 * 60 * 1000);

  loadFeed();
})();
