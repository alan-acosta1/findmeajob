/* findmeajob accounts: sign in with GitHub or Google and keep the Applied tracker, hidden jobs and
 * AI ratings in your account (Postgres, through the FastAPI server in server/).
 *
 * The API is either the server that serves these pages, or the one named in config.js (FMJ_API_BASE),
 * for example the site on GitHub Pages and the API on Render. With no API reachable, nothing shows and
 * the app keeps everything in localStorage exactly as before.
 *
 * Signing in on another domain: the server sends the browser back here with #login=<one-time code>;
 * we trade it at POST /auth/exchange for a session token, keep that in localStorage and send it as
 * "Authorization: Bearer <token>". (A cookie from the API's domain wouldn't be sent from this one.)
 *
 * How syncing works:
 *  - The first time a browser signs in to an account, what it had locally is uploaded (POST /api/import);
 *    rows the account already has win. After that the account is the source of truth.
 *  - Every save() in app.js calls changed(db). We compare with the last copy the server confirmed
 *    (`synced`) and send only the differences: PUT or DELETE per application and hidden job.
 *    A failed request leaves `synced` alone, so the next change, or coming back to the tab, retries it.
 *  - Coming back to the tab re-reads the account, so a change made on your phone shows up here. */
window.FMJAccount = (() => {
  'use strict';
  const SYNCED_USER_KEY = 'findmeajob.account';   // id of the account this browser last synced with
  const AI_KEY = 'findmeajob.ai';
  const TOKEN_KEY = 'findmeajob.token';
  const BASE = String(window.FMJ_API_BASE || '').replace(/\/+$/, '');   // '' = same server as the pages
  const url = (path) => (BASE ? `${BASE}/${path}` : path);
  const token = () => localStorage.getItem(TOKEN_KEY);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  let host = null;     // { getDb, setDb, reloadAI, toast } from app.js
  let user = null;
  let providers = [];
  let synced = null;   // { apps: Map(uid -> JSON), hidden: Set }
  let queue = Promise.resolve();
  let pending = 0, failed = false, lastPull = 0;

  async function api(path, opts = {}) {
    const t = token();
    const r = await fetch(url(path), {
      credentials: 'same-origin', ...opts,
      headers: { 'Content-Type': 'application/json', ...(t ? { Authorization: `Bearer ${t}` } : {}), ...(opts.headers || {}) },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    if (r.status === 401) { localStorage.removeItem(TOKEN_KEY); user = null; renderButton(); throw new Error('Signed out'); }
    if (r.status === 429) throw new Error('Too many requests, try again in a minute');
    if (!r.ok) throw new Error(`${r.status} ${(await r.text()).slice(0, 200)}`);
    return r.json();
  }

  /* ---------- header button ---------- */
  const PROVIDER_LABEL = { github: 'GitHub', google: 'Google' };
  function renderButton() {
    const el = document.getElementById('account');
    if (!el) return;
    el.hidden = false;
    if (!user) {
      el.innerHTML = providers.length
        ? `<details class="acct"><summary class="btn small">Sign in</summary><div class="acctmenu">
             <p class="muted small">Sign in to keep your applications, hidden jobs and AI ratings on every device.</p>
             ${providers.map((p) => `<a class="btn" href="${esc(url(`auth/${p}/login`))}">Continue with ${PROVIDER_LABEL[p] || esc(p)}</a>`).join('')}
           </div></details>`
        : '';
      return;
    }
    const pic = user.avatar_url ? `<img src="${esc(user.avatar_url)}" alt="" referrerpolicy="no-referrer">` : '';
    el.innerHTML = `<details class="acct"><summary class="btn small" title="${esc(user.email || '')}">${pic}<span>${esc(user.name || user.email || 'Account')}</span>${failed ? ' <span class="syncwarn" title="Some changes are not saved to your account yet">●</span>' : ''}</summary>
      <div class="acctmenu">
        <p class="small">Signed in${user.email ? ` as <b>${esc(user.email)}</b>` : ''}. Applications, hidden jobs and AI ratings are saved to your account.</p>
        <p class="muted small">Resumes, tailored versions and your API key stay in this browser.</p>
        <button type="button" class="btn" data-acct="logout">Sign out</button>
        <button type="button" class="btn ghost danger" data-acct="delete">Delete account…</button>
      </div></details>`;
  }
  document.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-acct]');
    if (!b) {  // click outside closes the menu
      const d = document.querySelector('#account details[open]');
      if (d && !d.contains(e.target)) d.open = false;
      return;
    }
    if (b.dataset.acct === 'logout') {
      await api('auth/logout', { method: 'POST' }).catch(() => {});
      forgetLocal();
      location.reload();
    }
    if (b.dataset.acct === 'delete') {
      if (!confirm('Delete your account and everything saved in it? This browser keeps its own copy.')) return;
      try { await api('api/account', { method: 'DELETE' }); localStorage.removeItem(SYNCED_USER_KEY); localStorage.removeItem(TOKEN_KEY); location.reload(); }
      catch (err) { host.toast(`Couldn't delete the account: ${err.message}`); }
    }
  });
  // On sign out, don't leave the account's tracker on a shared computer.
  function forgetLocal() { localStorage.removeItem(SYNCED_USER_KEY); localStorage.removeItem('findmeajob.v1'); localStorage.removeItem(TOKEN_KEY); }

  /* ---------- ratings: the browser keeps { ratings: {job: r}, history: {job: [r...]} } ---------- */
  function localRatings() {
    let ai = {}; try { ai = JSON.parse(localStorage.getItem(AI_KEY)) || {}; } catch { /* none */ }
    const out = [];
    for (const [job, r] of Object.entries(ai.ratings || {})) if (r) out.push(toServerRating(job, r));
    for (const [job, list] of Object.entries(ai.history || {})) for (const r of list || []) out.push(toServerRating(job, r));
    return out;
  }
  const toServerRating = (job_id, r) => ({ job_id, resume_hash: r.resume || '', score: Math.max(0, Math.min(100, Math.round(+r.score || 0))), details: r });
  function mergeRatings(list) {
    let ai = {}; try { ai = JSON.parse(localStorage.getItem(AI_KEY)) || {}; } catch { /* none */ }
    ai.ratings = ai.ratings || {}; ai.history = ai.history || {};
    let n = 0;
    for (const { job_id, resume_hash, details } of list) {
      const r = { ...details, resume: resume_hash || details.resume };
      const cur = ai.ratings[job_id];
      const hist = ai.history[job_id] || [];
      if (cur && (cur.resume || '') === (resume_hash || '')) continue;
      if (hist.some((h) => (h.resume || '') === (resume_hash || ''))) continue;
      if (!cur) ai.ratings[job_id] = r; else ai.history[job_id] = [...hist, r].slice(0, 5);
      n++;
    }
    if (n) { localStorage.setItem(AI_KEY, JSON.stringify(ai)); host.reloadAI(); }
  }

  /* ---------- tracker sync ---------- */
  function adopt(state) {
    const db = host.getDb();
    host.setDb({ ...db, applications: state.applications, hidden: state.hidden });
    synced = { apps: new Map(state.applications.map((a) => [a.uid, JSON.stringify(a)])), hidden: new Set(state.hidden) };
    mergeRatings(state.ratings || []);
    lastPull = Date.now();
  }

  async function pull() {
    const firstTime = localStorage.getItem(SYNCED_USER_KEY) !== String(user.id);
    if (firstTime) {
      const db = host.getDb();
      const res = await api('api/import', { method: 'POST', body: { applications: db.applications, hidden: db.hidden, ratings: localRatings() } });
      localStorage.setItem(SYNCED_USER_KEY, String(user.id));
      adopt(res);
      const n = res.added_applications;
      host.toast(n ? `Saved ${n} application${n === 1 ? '' : 's'} from this browser to your account` : 'Signed in. Your tracker is synced.');
    } else {
      adopt(await api('api/state'));
    }
  }

  function changed(db) {
    if (!user || !synced) return;
    const reqs = [];
    const now = new Map(db.applications.map((a) => [a.uid, JSON.stringify(a)]));
    for (const [uid, json] of now) if (synced.apps.get(uid) !== json) reqs.push(['PUT', `api/applications/${encodeURIComponent(uid)}`, JSON.parse(json), () => synced.apps.set(uid, json)]);
    for (const uid of synced.apps.keys()) if (!now.has(uid)) reqs.push(['DELETE', `api/applications/${encodeURIComponent(uid)}`, undefined, () => synced.apps.delete(uid)]);
    const hidden = new Set(db.hidden);
    for (const id of hidden) if (!synced.hidden.has(id)) reqs.push(['PUT', `api/hidden/${encodeURIComponent(id)}`, undefined, () => synced.hidden.add(id)]);
    for (const id of synced.hidden) if (!hidden.has(id)) reqs.push(['DELETE', `api/hidden/${encodeURIComponent(id)}`, undefined, () => synced.hidden.delete(id)]);
    for (const [method, path, body, done] of reqs) send(method, path, body, done);
  }

  // One request at a time, in order, so a quick "hide, undo" can't arrive backwards.
  function send(method, path, body, done) {
    pending++;
    queue = queue.then(() => api(path, { method, body }))
      .then(() => { done?.(); if (failed) { failed = false; renderButton(); } })
      .catch((err) => {
        console.warn('findmeajob sync', method, path, err);
        if (!failed && user) { failed = true; renderButton(); host.toast("Couldn't save to your account. It will retry."); }
      })
      .finally(() => { pending--; });
  }

  function rated(jobId, r) {
    if (!user) return;
    const s = toServerRating(jobId, r);
    send('PUT', `api/ratings/${encodeURIComponent(jobId)}`, { resume_hash: s.resume_hash, score: s.score, details: s.details });
  }

  // Back to the tab: retry what failed, then pick up changes from other devices.
  async function refresh() {
    if (!user || document.hidden || pending || document.querySelector('dialog[open]')) return;
    if (!synced) { try { await pull(); failed = false; renderButton(); } catch { /* still offline */ } return; }
    if (failed) { changed(host.getDb()); return; }
    if (Date.now() - lastPull < 30_000) return;
    try { adopt(await api('api/state')); } catch { /* offline: try again next time */ }
  }

  async function init(h) {
    host = h;
    // Back from signing in on the API's domain: #login=<code> or #signin=cancelled.
    const hash = new URLSearchParams(location.hash.slice(1));
    const code = hash.get('login'), cancelled = hash.get('signin') === 'cancelled';
    const flag = new URLSearchParams(location.search).get('signin');
    if (code || cancelled || flag) history.replaceState(null, '', location.pathname);
    if (cancelled || flag === 'cancelled') host.toast('Sign-in cancelled');
    try {
      // A free Render server sleeps when idle and can take up to a minute to wake, so wait for it.
      const r = await fetch(url('api/config'), { credentials: 'same-origin', signal: AbortSignal.timeout(90_000) });
      if (!r.ok || !(r.headers.get('content-type') || '').includes('json')) return;  // no API here
      providers = (await r.json()).providers || [];
    } catch { return; }
    if (code) {
      try {
        const res = await api('auth/exchange', { method: 'POST', body: { code } });
        localStorage.setItem(TOKEN_KEY, res.token);
      } catch (err) { host.toast(`Sign-in didn't finish: ${err.message}`); }
    }
    try { user = (await api('api/me')).user; } catch { user = null; }
    renderButton();
    if (!user) return;
    try { await pull(); } catch (err) { failed = true; renderButton(); host.toast(`Couldn't load your account: ${err.message}`); }
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('online', refresh);
  }

  return { init, changed, rated, get user() { return user; } };
})();
