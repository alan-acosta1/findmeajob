/* findmeajob: job board + application tracker. Plain JS, no build step.
 * Feed: data/jobs.json  ->  { generated_at, jobs: [{ id, title, company, location, remote, job_type,
 *        role_category, url, date_posted, source, season?, salary?, sponsorship?, tags?, active? }] }
 * Tracker data lives in localStorage (use Backup/Restore to move it between browsers). When the site is served
 * by the server in server/ and you sign in, account.js also keeps it in your account. */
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
  const save = () => { localStorage.setItem(STORE_KEY, JSON.stringify(db)); window.FMJAccount?.changed(db); };

  /* ---------- state ---------- */
  let feed = { generated_at: null, jobs: [] };
  const ui = { view: 'jobs', type: 'all', roles: new Set(['swe', 'ai_ml']), q: '', age: 0, showHidden: false, aq: '', status: '', sort: 'new', minMatch: 0 };
  const M = window.FMJMatch;
  let panelJobId = null;  // job shown in the side panel, highlighted in the list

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
    updateMatchUI();
    $('#updated').textContent = g && !isNaN(g) ? `Jobs updated ${g.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}` : '';
    render();
  }
  function showNotice(html) { const n = $('#feedNotice'); n.innerHTML = html; n.hidden = false; }

  /* ---------- jobs view ---------- */
  const anyRating = (id) => M.rating(id) || M.oldRating(id);
  function ratedJobs() {
    const applied = appliedJobIds();
    const ids = new Set(M.ratedIds());
    return feed.jobs.filter((j) => ids.has(j.id) && !applied.has(j.id));
  }
  function filteredJobs() {
    const applied = appliedJobIds();
    const hidden = new Set(db.hidden);
    const q = ui.q.trim().toLowerCase();
    if (ui.view === 'rated') {  // every job you rated, best AI score first; only search applies
      return ratedJobs()
        .filter((j) => !q || `${j.company} ${j.title} ${j.location}`.toLowerCase().includes(q))
        .sort((a, b) => anyRating(b.id).score - anyRating(a.id).score || (b.date_posted || '').localeCompare(a.date_posted || ''));
    }
    return feed.jobs
      .filter((j) => !applied.has(j.id))
      .filter((j) => ui.showHidden || !hidden.has(j.id))
      .filter((j) => ui.type === 'all' || j.job_type === ui.type)
      .filter((j) => ui.roles.has(j.role_category || 'other'))
      .filter((j) => !ui.age || daysAgo(j.date_posted) < ui.age)
      .filter((j) => !q || `${j.company} ${j.title} ${j.location} ${(j.tags || []).join(' ')} ${(j.skills || []).join(' ')}`.toLowerCase().includes(q))
      .filter((j) => !ui.minMatch || !M.resume || bestScore(j) >= ui.minMatch)
      .sort(ui.sort === 'match' && M.resume
        ? (a, b) => bestScore(b) - bestScore(a) || (b.date_posted || '').localeCompare(a.date_posted || '')
        : (a, b) => (b.date_posted || '').localeCompare(a.date_posted || '') || a.company.localeCompare(b.company));
  }
  // An AI rating, when there is one, beats the keyword estimate.
  const bestScore = (j) => M.rating(j.id)?.score ?? M.score(j)?.score ?? 0;
  const band = (n) => (n >= 75 ? 'hi' : n >= 50 ? 'mid' : 'lo');
  function matchBadge(j) {
    if (!M.resume) return '';
    const k = M.score(j), r = anyRating(j.id), stale = r && !M.rating(j.id);
    const tip = k.basis === 'posting'
      ? `Keyword match with the posting. You have: ${[...k.matched, ...k.partial.map(([s]) => s + ' (related)')].join(', ') || 'none'}. Missing: ${k.missing.join(', ') || 'none'}.`
      : `Estimated from the job title (no description available). Click for details.`;
    return `<button class="match m-${band(k.score)}" data-act="match" title="${esc(tip)}">${k.basis === 'title' ? '~' : ''}${k.score}% match</button>` +
      (r ? `<button class="match ai m-${band(r.score)}${stale ? ' stale' : ''}" data-act="match" title="${esc(`${stale ? `Rated with ${r.resumeName ? `"${r.resumeName}"` : 'another resume'}. ` : ''}AI rating by ${r.by || 'AI'}: ${r.verdict}`)}">AI ${r.score}${stale ? ' (old)' : ''}</button>` : '');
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
      const g = (ui.sort === 'match' && M.resume) || ui.view === 'rated' ? lastGroup : groupLabel(j.date_posted);
      if (g !== lastGroup) { html += `<tr class="daterow"><td colspan="6">${esc(g)}</td></tr>`; lastGroup = g; }
      const url = safeUrl(j.url);
      const extra = [j.season, j.salary, j.sponsorship].filter(Boolean).map(esc).join(' · ');
      const isHidden = hidden.has(j.id);
      html += `<tr data-id="${esc(j.id)}" class="${isHidden ? 'hiddenjob' : ''}${panelJobId === j.id ? ' current' : ''}">
        <td class="age">${esc(ageLabel(j.date_posted))}${daysAgo(j.date_posted) <= 1 ? '<span class="new">NEW</span>' : ''}</td>
        <td class="co">${esc(j.company)}</td>
        <td><div class="title">${esc(j.title)}${matchBadge(j)}</div><div class="sub">${esc(ROLE_LABEL[j.role_category] || 'Other')}${extra ? ' · ' + extra : ''}</div></td>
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
    $('#jobsEmpty').textContent = ui.view === 'rated' ? 'No rated jobs yet. Click a match score, then Rate with AI.' : 'No jobs match these filters.';
    $('#ratedCount').textContent = ratedJobs().length;
    $('#tailorCount').textContent = tailorJobs().length;
    const old = ui.view === 'rated' ? all.filter((j) => !M.rating(j.id)).length : 0;
    $('#ratedHint').hidden = !old;
    $('#ratedHint').textContent = old ? `${old} of these were rated with your previous resume; open one and click "Rate with new resume" to update it.` : '';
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
    $('#view-jobs').hidden = ui.view !== 'jobs' && ui.view !== 'rated';
    $('#view-jobs').classList.toggle('rated-view', ui.view === 'rated');
    $('#view-applied').hidden = ui.view !== 'applied';
    $('#view-tailor').hidden = ui.view !== 'tailor';
    if (ui.view === 'tailor') { if (mdlg.open) mdlg.close(); renderTailor(); } else renderJobs();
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
    if (act === 'match') openMatch(job);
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

  /* ---------- resume + match ---------- */
  function updateMatchUI() {
    const has = !!M.resume;
    $('#resumeBtn').textContent = has ? 'Resume ✓' : 'Add resume';
    $('#resumeBtn').classList.toggle('primary', !has);
    $('#sort').hidden = $('#minMatch').hidden = !has;
    $('#resumeHint').hidden = has || !feed.jobs.length;
    const list = M.resumes(), q = $('#resumeQuick');
    q.hidden = list.length < 2;
    q.innerHTML = list.map((r) => `<option value="${esc(r.id)}"${r.active ? ' selected' : ''}>${esc(r.name)}</option>`).join('');
  }
  // Switching the active resume rescores every job; ratings and tailored versions made with it come back.
  function afterResumeSwitch() {
    updateMatchUI(); renderJobs(true);
    if (ui.view === 'tailor') renderTailor();
    if (mdlg.open && matchJob) renderMatch();
  }
  $('#resumeQuick').onchange = (e) => { M.useResume(e.target.value); afterResumeSwitch(); toast(`Scoring jobs against "${M.resume.name}"`); };
  $('#sort').onchange = (e) => { ui.sort = e.target.value; renderJobs(); };
  $('#minMatch').onchange = (e) => { ui.minMatch = +e.target.value; renderJobs(); };

  const rdlg = $('#resumeDialog');
  let provider = 'none';
  const skillChips = (list, cls = '') => list.map((x) => `<span class="chip ${cls}">${esc(x)}</span>`).join('');
  function showResumeSkills() {
    const found = M.extract($('#resumeText').value);
    $('#resumeSkills').innerHTML = found.length
      ? `<div class="muted small">Skills found (${found.length}):</div>${skillChips(found)}`
      : `<div class="muted small">No skills detected yet.</div>`;
  }
  function setProvider(p) {
    provider = p;
    $$('#provider button').forEach((b) => b.classList.toggle('on', b.dataset.p === p));
    $$('#resumeDialog .pbox').forEach((b) => (b.hidden = b.dataset.for !== p));
  }
  let editId = null;  // resume being edited in the dialog; null = a new one
  function fillResumePick() {
    const list = M.resumes();
    $('#rPick').innerHTML = list.map((r) => `<option value="${esc(r.id)}">${esc(r.name)}${r.active ? ' (active)' : ''}${r.fromJob ? ' · tailored' : ''}</option>`).join('') +
      (editId === null ? '<option value="" selected>New resume</option>' : '');
    if (editId) $('#rPick').value = editId;
    $('#rPick').closest('label').hidden = !list.length;
    $('#rNew').hidden = !list.length;
    $('#resumeClear').hidden = !editId;
  }
  function editResume(id) {
    editId = id;
    const r = M.resumes().find((x) => x.id === id);
    $('#resumeText').value = r?.text || ''; $('#rName').value = r?.name || '';
    delete $('#resumeText').dataset.name; $('#resumeFile').value = '';
    fillResumePick(); showResumeSkills();
  }
  $('#rPick').onchange = (e) => editResume(e.target.value || null);
  $('#rNew').onclick = () => { editResume(null); $('#rName').focus(); };
  function openResume(id) {
    M.reloadAI();
    const st = M.settings();
    editResume((typeof id === 'string' && id) || M.resumes().find((r) => r.active)?.id || null);
    $('#apiKey').value = st.apiKey;
    $('#ollamaUrl').value = st.ollamaUrl;
    $('#ollamaModel').value = st.ollamaModel;
    $('#ollamaStatus').textContent = '';
    $$('#resumeDialog .origin').forEach((e) => (e.textContent = location.origin));
    setProvider(st.provider);
    $('#aiBox').open = st.provider !== 'none';
    $('#aiSpent').textContent = M.ratedCount ? `${M.ratedCount} job${M.ratedCount === 1 ? '' : 's'} rated so far${M.spent() ? `, about $${M.spent().toFixed(3)} spent on Claude` : ''}.` : '';
    rdlg.showModal();
  }
  $('#resumeBtn').onclick = openResume;
  $('#resumeHintBtn').onclick = openResume;
  $('#resumeCancel').onclick = () => rdlg.close();
  $$('#provider button').forEach((b) => (b.onclick = () => setProvider(b.dataset.p)));
  let skTimer;
  $('#resumeText').oninput = () => { clearTimeout(skTimer); skTimer = setTimeout(showResumeSkills, 200); };
  $('#resumeFile').onchange = async (e) => {
    const f = e.target.files[0]; if (!f) return;
    $('#resumeSkills').innerHTML = '<div class="muted small">Reading file…</div>';
    try {
      const text = await M.readFile(f);
      if (!text) throw new Error('empty');
      $('#resumeText').value = text; $('#resumeText').dataset.name = f.name;
      if (!$('#rName').value.trim()) $('#rName').value = f.name.replace(/\.(pdf|txt|md)$/i, '');
    } catch (err) {
      console.error(err);
      toast("Couldn't read that file. Try pasting the text instead.");
    }
    showResumeSkills();
  };
  const aiFields = () => ({ provider, apiKey: $('#apiKey').value, ollamaUrl: $('#ollamaUrl').value, ollamaModel: $('#ollamaModel').value });
  $('#ollamaTest').onclick = async () => {
    M.setSettings(aiFields());
    const st = $('#ollamaStatus');
    st.textContent = 'Checking…'; st.className = 'muted small';
    try { st.textContent = await M.testOllama(); st.className = 'small ok'; } catch (err) { st.textContent = err.message; st.className = 'small bad'; }
  };
  $('#resumeForm').addEventListener('submit', (e) => {
    e.preventDefault();
    M.setSettings(aiFields());
    const had = !!M.resume, text = $('#resumeText').value, name = $('#rName').value.trim() || $('#resumeText').dataset.name || '';
    let r = null;
    if (text.trim()) {
      if (editId) { M.updateResume(editId, { name, text }); r = M.useResume(editId); }
      else { M.addResume(name || `Resume ${M.resumes().length + 1}`, text, { use: true }); r = M.resume; }
    }
    rdlg.close();
    if (r && !had) { ui.sort = 'match'; $('#sort').value = 'match'; }
    afterResumeSwitch();
    toast(r ? `Saved "${r.name}". ${r.skills.size} skills found; jobs are scored against it.` : 'Saved');
  });
  $('#resumeClear').onclick = () => {
    const gone = M.resumes().find((x) => x.id === editId); if (!gone) return;
    const wasActive = gone.active;
    M.deleteResume(editId); rdlg.close();
    if (!M.resume) { ui.sort = 'new'; ui.minMatch = 0; $('#sort').value = 'new'; $('#minMatch').value = '0'; }
    afterResumeSwitch();
    toast(`Deleted "${gone.name}"`, () => { const { id, active, ...rest } = gone; M.addResume(gone.name, gone.text, { ...rest, use: wasActive }); afterResumeSwitch(); });
  };

  const mdlg = $('#matchDialog');
  let matchJob = null;
  new MutationObserver(() => document.body.classList.toggle('panel-open', mdlg.open)).observe(mdlg, { attributes: true, attributeFilter: ['open'] });
  function renderMatch() {
    const j = matchJob, k = M.score(j), cur = M.rating(j.id), old = cur ? null : M.oldRating(j.id), r = cur || old;
    $('#mKeyword').innerHTML = `<div class="mhead"><span class="big m-${band(k.score)}">${k.basis === 'title' ? '~' : ''}${k.score}%</span>
      <span><b>Keyword match</b> (free)<br><span class="muted small">${k.basis === 'posting' ? 'Skills in the posting compared with your resume. Required skills count most; nice-to-haves and generic ones less.' : 'No description for this job, so this is estimated from the job title and the skills typical for it.'}</span></span></div>
      ${k.matched.length ? `<div class="small">You have: ${skillChips(k.matched, 'yes')}</div>` : ''}
      ${k.partial.length ? `<div class="small">Related: ${skillChips(k.partial.map(([s, v]) => `${s} (you know ${v})`), 'part')}</div>` : ''}
      ${k.missing.length ? `<div class="small">${k.basis === 'posting' ? 'Required, not on your resume' : 'Often asked for'}: ${skillChips(k.missing, 'no')}</div>` : ''}
      ${k.missingPref.length ? `<div class="small">Nice to have or common for this role: ${skillChips(k.missingPref, 'no')}</div>` : ''}`;
    if (r) {
      $('#mAI').innerHTML = `<div class="mhead"><span class="big m-${band(r.score)}">${r.score}</span>
        <span><b>AI rating</b> <span class="muted small">by ${esc(r.by || 'AI')}${r.with_description ? ', with the description' : ''}, ${esc(fmtDay(r.at.slice(0, 10)))}${old ? ` · <b>made with ${r.resumeName || M.resumeNameFor(r.resume) ? `"${esc(r.resumeName || M.resumeNameFor(r.resume))}"` : 'a different resume'}</b>` : ` · saved${M.resumes().length > 1 ? ` for "${esc(M.resume.name)}"` : ''}`}</span><br>${esc(r.verdict)}</span></div>
        ${r.matched.length ? `<div class="small">Matches: ${skillChips(r.matched, 'yes')}</div>` : ''}
        ${r.missing.length ? `<div class="small">Missing: ${skillChips(r.missing, 'no')}</div>` : ''}
        ${r.tips.length ? `<ul class="tips">${r.tips.map((t) => `<li>${esc(t)}</li>`).join('')}</ul>` : ''}`;
    } else if (!M.aiReady()) {
      $('#mAI').innerHTML = `<p class="muted small">Want an AI opinion? <b>Copy for Claude</b> is free: it copies a prompt with your resume and this job, then opens claude.ai for you to paste it.
        Or set up free local ratings with Ollama (or a Claude API key) in <button type="button" class="linkbtn strong" id="mSettings">Resume settings</button>.</p>`;
      $('#mSettings').onclick = () => { mdlg.close(); openResume(); $('#aiBox').open = true; };
    } else $('#mAI').innerHTML = '';
    $('#mTailor').hidden = !r && !M.tailored(j.id);
    $('#mRate').hidden = !M.aiReady();
    if (!ratingRun) $('#mRate').textContent = cur ? 'Re-rate' : old ? 'Rate with new resume' : 'Rate with AI';
    $('#mRate').disabled = !!ratingRun && ratingRun.job !== j;
    if (ratingRun && ratingRun.job !== j) $('#mRate').textContent = 'Another job is being rated…';
    $('#mRate').classList.toggle('primary', !cur);
  }
  let matchDesc = '';
  function openMatch(job) {
    if (!M.resume) return openResume();
    M.reloadAI();
    matchJob = job;
    $('#mTitle').textContent = `${job.company}: ${job.title}`;
    $('#mSub').textContent = [TYPE_LABEL[job.job_type], job.location].filter(Boolean).join(' · ');
    const url = safeUrl(job.url);
    $('#mOpen').hidden = !url; if (url) $('#mOpen').href = url;
    $('#mDesc').value = ''; matchDesc = '';
    $('#mDescLabel').textContent = job.has_desc ? 'Job description (loading…)' : 'Job description (not available for this posting; paste it for a sharper AI rating)';
    renderMatch();
    panelJobId = job.id;
    if (!mdlg.open) mdlg.show();   // side panel: the job list stays usable next to it
    mdlg.scrollTop = 0;
    $$('#jobsBody tr.current').forEach((t) => t.classList.remove('current'));
    $(`#jobsBody tr[data-id="${CSS.escape(job.id)}"]`)?.classList.add('current');
    if (job.has_desc) {
      M.description(job).then((d) => {
        if (matchJob !== job) return;
        matchDesc = d; $('#mDesc').value = d;
        $('#mDescLabel').textContent = d ? 'Job description (from the posting; used by Copy for Claude and Rate with AI)' : 'Job description (paste it for a sharper AI rating)';
        renderMatch();
      });
    }
  }
  $('#mClose').onclick = () => mdlg.close();
  mdlg.addEventListener('close', () => { panelJobId = null; $$('#jobsBody tr.current').forEach((t) => t.classList.remove('current')); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && mdlg.open && !document.querySelector('dialog[open]:modal')) mdlg.close(); });
  $('#mCopy').onclick = async () => {
    const text = M.copyPrompt(matchJob, $('#mDesc').value.trim());
    try { await navigator.clipboard.writeText(text); }
    catch { const t = document.createElement('textarea'); t.value = text; document.body.append(t); t.select(); document.execCommand('copy'); t.remove(); }
    toast('Prompt copied. Paste it into the claude.ai tab.');
    window.open('https://claude.ai/new', '_blank', 'noopener');
  };
  let ratingRun = null;  // { job, ctl } while a rating runs; it keeps going if you open another job
  $('#mRate').onclick = async () => {
    const b = $('#mRate');
    if (ratingRun) { if (ratingRun.job === matchJob) ratingRun.ctl.abort(); return; }  // doubles as Cancel
    const job = matchJob, run = ratingRun = { job, ctl: new AbortController() };
    const started = Date.now();
    let n = 0;
    const tick = (k) => {
      if (k) n = k;
      if (matchJob === job) b.textContent = `Rating… ${Math.round((Date.now() - started) / 1000)}s${n ? ` · ${n} tokens` : ''} (click to cancel)`;
    };
    tick();
    const timer = setInterval(tick, 1000);
    try {
      const r = await M.rate(job, matchJob === job ? $('#mDesc').value.trim() : await M.description(job),
        { signal: run.ctl.signal, onProgress: tick, force: !!M.rating(job.id) || !!M.oldRating(job.id) });
      if (matchJob !== job || !mdlg.open) toast(`Rated ${job.company}: ${r.score}`);
    } catch (err) {
      toast(err.message);
    } finally {
      clearInterval(timer); ratingRun = null;
      if (mdlg.open) renderMatch();
      renderJobs(true);
    }
  };



  /* ---------- tailor view ---------- */
  // Jobs you can tailor for: every rated job, plus any job you already tailored (even if it left the feed).
  function tailorJobs() {
    const byId = new Map(feed.jobs.map((j) => [j.id, j]));
    const ids = new Set([...M.ratedIds(), ...M.tailoredIds()]);
    return [...ids].map((id) => byId.get(id) || (M.tailored(id) && { id, ...M.tailored(id).job, gone: true })).filter(Boolean)
      .sort((a, b) => (!!M.tailored(b.id) - !!M.tailored(a.id)) || ((anyRating(b.id)?.score ?? -1) - (anyRating(a.id)?.score ?? -1)));
  }
  let tailorId = null, tailorRun = null, tq = '';
  const tailorErr = {};  // jobId -> { message, raw } from the last failed try, shown in the page
  const tailorJob = () => tailorJobs().find((j) => j.id === tailorId) || null;
  function openTailor(job) {
    tailorId = job.id;
    $$('.tab').find((t) => t.dataset.view === 'tailor').click();
  }
  function renderTailor() {
    const jobs = tailorJobs();
    if (!tailorId || !jobs.some((j) => j.id === tailorId)) tailorId = jobs[0]?.id || null;
    const q = tq.toLowerCase();
    $('#tJobs').innerHTML = jobs.filter((j) => !q || `${j.company} ${j.title}`.toLowerCase().includes(q)).map((j) => {
      const r = anyRating(j.id), t = M.tailored(j.id);
      return `<button class="titem${j.id === tailorId ? ' on' : ''}" data-id="${esc(j.id)}">
        <span class="tco">${esc(j.company)}</span><span class="ttl">${esc(j.title)}</span>
        <span class="tmeta">${r ? `<span class="match m-${band(r.score)}">AI ${r.score}</span>` : ''}${t ? '<span class="chip yes">tailored</span>' : ''}${j.gone ? '<span class="muted small">no longer listed</span>' : ''}</span>
      </button>`;
    }).join('') || '<p class="muted small">No rated jobs yet. Open a job\'s match score and click <b>Rate with AI</b> (or use <b>Copy for Claude</b>). Rated jobs show up here.</p>';
    $('#tailorCount').textContent = jobs.length;
    renderTailorMain();
  }
  $('#tJobs').onclick = (e) => { const b = e.target.closest('.titem'); if (b) { tailorId = b.dataset.id; renderTailor(); } };
  $('#tq').oninput = (e) => { tq = e.target.value; renderTailor(); };

  function renderTailorMain() {
    const m = $('#tMain'), j = tailorJob();
    if (!M.resume) { m.innerHTML = '<p class="muted">Add your resume first: click <b>Resume</b> at the top.</p>'; return; }
    if (!j) { m.innerHTML = ''; return; }
    const r = anyRating(j.id), t = M.tailored(j.id), running = tailorRun && tailorRun.id === j.id;
    const activeFrom = M.resumes().find((x) => x.active)?.fromJob;
    const stale = t && t.resume !== M.resumeHash() && activeFrom?.id !== j.id;  // using the version saved from this job isn't "stale"
    const url = safeUrl(j.url);
    let html = `<div class="thead"><div><h2>${esc(j.company)}: ${esc(j.title)}</h2>
      <p class="muted small">${r ? `AI rating ${r.score}: ${esc(r.verdict)}` : 'Not rated yet. Tailoring works better after a rating, since it uses the rating\'s tips.'}</p></div>
      <div class="tbtns">${url ? `<a class="btn ghost small" href="${esc(url)}" target="_blank" rel="noopener">Posting ↗</a>` : ''}
        <button class="btn small" id="tCopy" title="Free: copies a prompt with your resume, this job and the rating's tips, then opens claude.ai">Copy for Claude</button>
      </div></div>`;
    if (r?.tips?.length) html += `<details class="ttips"><summary>The rating's tips this uses</summary><ul class="tips">${r.tips.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></details>`;
    if (!M.aiReady()) html += `<p class="muted small">To tailor here, set up free local AI with Ollama (or a Claude API key) in <button type="button" class="linkbtn strong" id="tSettings">Resume settings</button>. Or use <b>Copy for Claude</b> for free.</p>`;
    html += `<p class="muted small guard">The AI may only reword, reorder and emphasize what your resume already says. It must not add skills, jobs or numbers. Check every change before you use it. Your saved resume stays the same unless you click <b>Make this my main resume</b>.</p>`;
    const runLabel = t ? (stale ? `Tailor "${esc(M.resume.name || 'this resume')}"` : 'Re-tailor from scratch') : 'Tailor with AI';
    html += `<div class="steer">
      <label for="tIns"><b>Instructions for the AI</b> <span class="muted small">optional, saved for this job</span></label>
      <textarea id="tIns" rows="3" placeholder="e.g. Emphasize the robotics capstone and computer vision. Keep bullets short. Don't change Education.">${esc(M.tailorNote(j.id))}</textarea>
      ${M.aiReady() ? `<div class="steerbtns">
        ${t ? `<button class="btn small${stale ? '' : ' primary'}" id="tRefine" ${running && tailorRun.refine === false ? 'disabled' : ''}>${running && tailorRun.refine ? 'Refining… (click to cancel)' : 'Refine this version'}</button>` : ''}
        <button class="btn small${t && !stale ? '' : ' primary'}" id="tRun" ${running && tailorRun.refine ? 'disabled' : ''}>${running && !tailorRun.refine ? 'Tailoring… (click to cancel)' : runLabel}</button>
        <span class="muted small">${t ? '<b>Refine</b> edits the current result below (your accepted changes and edits) using your instructions. <b>Re-tailor</b> starts over from your saved resume.' : 'Your instructions go to the AI with the job and the rating\'s tips.'}</span>
      </div>` : ''}
    </div>`;
    const err = !running && tailorErr[j.id];
    if (err) html += `<div class="terr"><b>Tailoring didn't work.</b> ${esc(err.message)}
      ${err.raw ? `<details><summary>Show what the AI sent back</summary><pre>${esc(err.raw.slice(0, 20000))}</pre></details>` : ''}</div>`;
    if (running) html += '<p class="muted">Working on it. Local models can take a minute or two. The result shows up here when it finishes.</p>';
    if (!t) {
      html += running || err ? '' : '<p class="muted">No tailored version for this job yet.</p>';
      m.innerHTML = html; wireTailor(j); return;
    }
    const base = t.base || M.resume.text;
    const result = t.edited ?? M.applyChanges(base, t.changes);
    const nOk = t.changes.filter((c) => c.ok).length;
    html += `<div class="tsum"><b>Tailored version</b> <span class="muted small">by ${esc(t.by || 'AI')}, ${esc(fmtDay(t.at.slice(0, 10)))}${stale ? ` · <b>made from ${t.resumeName || M.resumeNameFor(t.resume) ? `"${esc(t.resumeName || M.resumeNameFor(t.resume))}"` : 'a different resume'}</b>` : ''}</span>
      ${t.refined ? ' <span class="chip">refined</span>' : ''}${t.prev ? ' <button type="button" class="linkbtn" id="tUndoRefine">Undo this refine</button>' : ''}
      ${t.instructions ? `<p class="muted small">Your instructions: ${esc(t.instructions)}</p>` : ''}
      ${t.summary ? `<p>${esc(t.summary)}</p>` : ''}</div>
      <h3>Changes <span class="muted small">${nOk} of ${t.changes.length} accepted</span></h3>
      <ol class="changes">${t.changes.map((c, i) => `<li class="${c.ok ? '' : 'off'}">
        <label class="accept"><input type="checkbox" data-i="${i}" ${c.ok ? 'checked' : ''}> Accept</label>
        <div class="before">${esc(c.before)}</div><div class="after">${esc(c.after)}</div>
        ${c.why ? `<div class="why muted small">${esc(c.why)}</div>` : ''}</li>`).join('') || '<li class="muted">None of the AI\'s edits matched a line in your resume, so nothing was applied. You can still read them below, or try Re-tailor.</li>'}</ol>`;
    if (t.unplaced?.length) html += `<details class="unplaced"${t.changes.length ? '' : ' open'}><summary>${t.unplaced.length} suggestion${t.unplaced.length === 1 ? '' : 's'} not applied: the AI quoted text that isn't in your resume</summary>
      <ol class="changes">${t.unplaced.map((c) => `<li><div class="before nostrike">${esc(c.before)}</div><div class="after">${esc(c.after)}</div>${c.why ? `<div class="why muted small">${esc(c.why)}</div>` : ''}</li>`).join('')}</ol></details>`;
    if (!t.changes.length && !t.unplaced?.length && t.raw) html += `<details open><summary>What the AI sent back</summary><pre class="raw">${esc(t.raw.slice(0, 20000))}</pre></details>`;
    if (t.consider?.length) html += `<h3>Consider adding <span class="muted small">only if it's true for you</span></h3><div>${skillChips(t.consider, 'no')}</div>`;
    html += `<h3>Result <span class="muted small">${t.edited != null ? 'with your edits · <button type="button" class="linkbtn" id="tReset">Undo my edits</button>' : 'you can edit this text before you download it'}</span></h3>
      <textarea id="tResult" rows="18" spellcheck="true">${esc(result)}</textarea>
      <div class="actions"><button class="btn small" id="tCopyRes">Copy</button>
        <button class="btn small primary" id="tPdf" title="Preview it in a resume layout, then save as PDF">PDF…</button>
        <button class="btn small" id="tTxt">Download .txt</button><button class="btn small" id="tMd">Download .md</button>
        <span class="spacer"></span>
        <button class="btn small ghost" id="tDel">Delete this version</button>
        <button class="btn small" id="tSaveLib" title="Keep this version in your resumes, next to your others">Save to my resumes</button>
        <button class="btn small primary" id="tUseLib" title="Save it to your resumes and score jobs against it">Save and use it</button></div>`;
    m.innerHTML = html; wireTailor(j, t, result);
  }
  const fileName = (j, ext) => `resume-${String(j.company || 'job').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}.${ext}`;
  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); }
    catch { const t = document.createElement('textarea'); t.value = text; document.body.append(t); t.select(); document.execCommand('copy'); t.remove(); }
  }
  function wireTailor(j, t, result) {
    const on = (id, f) => { const el = $('#' + id); if (el) el.onclick = f; };
    on('tSettings', () => { openResume(); $('#aiBox').open = true; });
    on('tCopy', async () => {
      const res = $('#tResult');
      await copyText(M.tailorCopyPrompt(j, j.gone ? '' : await M.description(j), { instructions: $('#tIns').value, text: res ? res.value : '' }));
      toast('Prompt copied. Paste it into the claude.ai tab.');
      window.open('https://claude.ai/new', '_blank', 'noopener');
    });
    let noteTimer;
    $('#tIns').oninput = (e) => { clearTimeout(noteTimer); noteTimer = setTimeout(() => M.saveTailorNote(j.id, e.target.value), 300); };
    const saveNote = () => { clearTimeout(noteTimer); M.saveTailorNote(j.id, $('#tIns').value); };
    on('tRun', () => { saveNote(); runTailor(j, false); });
    on('tRefine', () => { saveNote(); runTailor(j, true); });
    if (!t) return;
    on('tUndoRefine', () => { M.saveTailored(j.id, t.prev); renderTailorMain(); toast('Went back to the version before this refine', () => { M.saveTailored(j.id, t); renderTailorMain(); }); });
    $$('#tMain .changes input').forEach((c) => c.onchange = () => {
      const edited = t.edited;
      t.changes[+c.dataset.i].ok = c.checked; delete t.edited; M.saveTailored(j.id, t); renderTailorMain();
      if (edited != null) toast('Your text edits were replaced by the updated changes.', () => { t.changes[+c.dataset.i].ok = !c.checked; t.edited = edited; M.saveTailored(j.id, t); renderTailorMain(); });
    });
    const cur = () => $('#tResult').value;
    let editTimer;
    $('#tResult').oninput = () => {
      clearTimeout(editTimer);
      editTimer = setTimeout(() => { const had = t.edited != null; t.edited = cur(); M.saveTailored(j.id, t); if (!had) renderTailorMain(); }, 400);
    };
    on('tReset', () => { delete t.edited; M.saveTailored(j.id, t); renderTailorMain(); });
    on('tCopyRes', async () => { await copyText(cur()); toast('Tailored resume copied'); });
    on('tPdf', () => openPdf(cur(), j));
    on('tTxt', () => download(fileName(j, 'txt'), cur(), 'text/plain'));
    on('tMd', () => download(fileName(j, 'md'), cur(), 'text/markdown'));
    on('tDel', () => { M.saveTailored(j.id, null); renderTailor(); toast('Deleted the tailored version', () => { M.saveTailored(j.id, t); renderTailor(); }); });
    const toLib = (use) => {
      const prevActive = M.resumes().find((r) => r.active)?.id;
      const existing = M.findResumeByText(cur());
      if (existing) {  // already in your resumes: don't make a copy
        if (use) { M.useResume(existing); afterResumeSwitch(); }
        toast(use ? 'Now using this version. Switch back any time at the top.' : 'This version is already in your resumes',
          use && prevActive !== existing ? () => { M.useResume(prevActive); afterResumeSwitch(); } : null);
        return;
      }
      const taken = new Set(M.resumes().map((r) => r.name));
      let name = `Tailored: ${j.company}`; for (let k = 2; taken.has(name); k++) name = `Tailored: ${j.company} (${k})`;
      const id = M.addResume(name, cur(), { fromJob: { id: j.id, company: j.company, title: j.title }, use });
      afterResumeSwitch();
      toast(use ? `Saved and now using "${name}". Switch back any time at the top.` : `Saved as "${name}" in your resumes`,
        () => { M.deleteResume(id); if (prevActive) M.useResume(prevActive); afterResumeSwitch(); });
    };
    on('tSaveLib', () => toLib(false));
    on('tUseLib', () => toLib(true));
  }
  /* PDF: preview the text in a resume layout, then print it to PDF (real text, made in the browser). */
  const pdlg = $('#pdfDialog');
  function openPdf(text, j) {
    const name = window.FMJResumePDF.parse(text).name || 'Resume';
    const title = `${name} Resume${j ? ` - ${j.company}` : ''}`;
    const frame = $('#pdfFrame');
    frame.onload = () => window.FMJResumePDF.fit(frame.contentDocument);
    frame.srcdoc = window.FMJResumePDF.html(text, title);
    pdlg.showModal();
  }
  $('#pdfPrint').onclick = () => { const w = $('#pdfFrame').contentWindow; w.focus(); w.print(); };
  $('#pdfClose').onclick = () => pdlg.close();
  $('#resumePdf').onclick = () => { const t = $('#resumeText').value.trim(); if (t) openPdf(t); else toast('Add your resume text first.'); };

  async function runTailor(j, refine) {
    if (tailorRun) { if (tailorRun.id === j.id) tailorRun.ctl.abort(); else toast('Another job is being tailored. Wait for it to finish.'); return; }
    const prevT = refine ? M.tailored(j.id) : null;
    const text = refine ? $('#tResult')?.value : '';
    if (refine && (!prevT || !text)) return;
    const run = tailorRun = { id: j.id, ctl: new AbortController(), refine: !!refine };
    const started = Date.now();
    let n = 0;
    const tick = (k) => {
      if (k) n = k;
      const b = $(refine ? '#tRefine' : '#tRun');
      if (b && tailorId === j.id) b.textContent = `${refine ? 'Refining' : 'Tailoring'}… ${Math.round((Date.now() - started) / 1000)}s${n ? ` · ${n} tokens` : ''} (click to cancel)`;
    };
    delete tailorErr[j.id];
    renderTailorMain(); tick();
    const timer = setInterval(tick, 1000);
    try {
      const t = await M.tailor(j, j.gone ? '' : await M.description(j), {
        signal: run.ctl.signal, onProgress: tick, instructions: M.tailorNote(j.id),
        ...(refine ? { text, prev: { ...prevT, prev: undefined } } : {}),
      });
      toast(`${refine ? 'Refined' : 'Tailored'} for ${j.company}: ${t.changes.length} change${t.changes.length === 1 ? '' : 's'} to review`);
    } catch (err) {
      if (err.message !== 'Canceled.') tailorErr[j.id] = { message: err.message, raw: err.raw || '' };
      toast(err.message);
    } finally {
      clearInterval(timer); tailorRun = null;
      if (ui.view === 'tailor') renderTailor();
    }
  }
  $('#mTailor').onclick = () => openTailor(matchJob);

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
  window.addEventListener('storage', (e) => {
    if (e.key === STORE_KEY) { db = load(); render(); }
    if (e.key === M.RESUME_KEY || e.key === M.LIB_KEY) { M.loadResume(); afterResumeSwitch(); }
    if (e.key === M.AI_KEY) { M.reloadAI(); renderJobs(true); }
    if (ui.view === 'tailor' && [M.RESUME_KEY, M.AI_KEY, 'findmeajob.tailored'].includes(e.key)) renderTailor();
  });
  // Refresh the feed every 30 minutes while the page is open.
  setInterval(loadFeed, 30 * 60 * 1000);

  // Accounts (only when served by the FastAPI server): load the account's tracker into the page.
  window.FMJAccount?.init({
    getDb: () => db,
    setDb: (d) => { db = { hidden: [], ...d }; localStorage.setItem(STORE_KEY, JSON.stringify(db)); render(); },
    reloadAI: () => { M.reloadAI(); if (feed.jobs.length) render(); },
    toast,
  });

  M.loadVocab().then(() => M.loadResume()).catch((e) => console.warn('skills vocabulary', e))
    .finally(() => { if (M.resume) { ui.sort = 'match'; $('#sort').value = 'match'; } loadFeed(); });
})();
