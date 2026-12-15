/* findmeajob resume matching. Plain JS, no build step; app.js uses window.FMJMatch.
 * - Keyword match (free): skills vocabulary in data/skills.json, shared with pipeline/scrape.py.
 * - "Copy for Claude" (free): a ready-made prompt to paste into claude.ai.
 * - AI rating (optional), cached per job so a job is never rated twice. Either:
 *     Ollama: a free model running on your own computer (http://localhost:11434), or
 *     Claude: your own Anthropic API key, one Claude Haiku 5.5 call per job.
 * Everything is stored in this browser's localStorage only. */
window.FMJMatch = (() => {
  'use strict';

  const RESUME_KEY = 'findmeajob.resume';  // { text, name, saved }
  const AI_KEY = 'findmeajob.ai';          // { provider, apiKey, ollamaUrl, ollamaModel, ratings: { [jobId]: rating } }
  const MODEL = 'claude-haiku-5-5';
  const RESUME_CHARS = 6000;               // trimmed input keeps each rating well under a cent
  const DESC_CHARS = 5000;

  /* ---------- skills vocabulary ---------- */
  let matchers = [];
  let areas = {};
  const weight = {};   // skill -> weight (generic terms count less)
  const related = {};  // skill -> Set of related skills (half credit)
  async function loadVocab() {
    const r = await fetch('data/skills.json', { cache: 'no-cache' });
    const v = await r.json();
    for (const s of v.skills) weight[s.name] = s.w ?? 1;
    for (const g of v.related || []) for (const a of g) for (const b of g) if (a !== b) (related[a] ||= new Set()).add(b);
    matchers = v.skills.map((s) => [s.name, new RegExp(`(?<![a-z0-9+#.])(?:${s.re.join('|')})(?![a-z0-9+#])`, 'i')]);
    areas = Object.fromEntries(Object.entries(v.areas).map(([k, a]) => [k, {
      skills: a.skills,
      re: new RegExp(`(?<![a-z0-9])(?:${a.title.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?![a-z0-9])`, 'i'),
    }]));
  }
  const extract = (text) => {
    const t = String(text || '').toLowerCase().replace(/\s+/g, ' ');
    return matchers.filter(([, rx]) => rx.test(t)).map(([n]) => n);
  };

  /* ---------- resume ---------- */
  const clean = (s) => String(s || '').replace(/\r/g, '').replace(/[ \t\f\v]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
  let resume = null; // the active resume: { id, text, name, saved, skills:Set }
  // Library of resumes: { active, items: [{ id, name, text, saved, fromJob? }] }. The active one is mirrored
  // to RESUME_KEY, which everything else reads.
  const LIB_KEY = 'findmeajob.resumes';
  const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  function loadLib() {
    try { const l = JSON.parse(localStorage.getItem(LIB_KEY)); if (l && Array.isArray(l.items)) return l; } catch { /* rebuild */ }
    let r = null; try { r = JSON.parse(localStorage.getItem(RESUME_KEY)); } catch { /* none */ }
    const lib = { active: null, items: [] };
    if (r && r.text) { const id = newId(); lib.items.push({ id, name: niceName(r.name) || 'My resume', text: r.text, saved: r.saved || Date.now() }); lib.active = id; }
    localStorage.setItem(LIB_KEY, JSON.stringify(lib));
    return lib;
  }
  const niceName = (n) => String(n || '').replace(/\.(pdf|txt|md)$/i, '').trim();
  const saveLib = (lib) => localStorage.setItem(LIB_KEY, JSON.stringify(lib));
  function mirror(lib) {
    const it = lib.items.find((x) => x.id === lib.active);
    if (it) localStorage.setItem(RESUME_KEY, JSON.stringify({ id: it.id, text: it.text, name: it.name, saved: it.saved }));
    else localStorage.removeItem(RESUME_KEY);
    return loadResume();
  }
  function loadResume() {
    scoreCache.clear();
    try {
      const r = JSON.parse(localStorage.getItem(RESUME_KEY));
      if (r && r.text) { resume = { ...r, skills: new Set(extract(r.text)) }; return resume; }
    } catch {}
    resume = null; return null;
  }
  /** Save text into the active resume (or create the first one). */
  function saveResume(text, name) {
    text = clean(text);
    if (!text) return clearResume();
    const lib = loadLib();
    let it = lib.items.find((x) => x.id === lib.active);
    if (!it) { it = { id: newId() }; lib.items.push(it); lib.active = it.id; }
    Object.assign(it, { text, name: niceName(name) || it.name || 'My resume', saved: Date.now() });
    saveLib(lib); return mirror(lib);
  }
  /** Add a resume to the library; it becomes active only if use is true (or it's the first). */
  function addResume(name, text, extra = {}) {
    text = clean(text); if (!text) return null;
    const lib = loadLib(), id = newId();
    lib.items.push({ id, name: niceName(name) || 'Resume', text, saved: Date.now(), ...extra });
    if (extra.use || !lib.active) lib.active = id;
    delete lib.items[lib.items.length - 1].use;
    saveLib(lib); mirror(lib); return id;
  }
  const findResumeByText = (text) => { const t = clean(text); return loadLib().items.find((x) => x.text === t)?.id || null; };
  function updateResume(id, { name, text }) {
    const lib = loadLib(), it = lib.items.find((x) => x.id === id); if (!it) return null;
    if (name != null) it.name = niceName(name) || it.name;
    if (text != null) { const t = clean(text); if (t) { it.text = t; it.saved = Date.now(); } }
    saveLib(lib); return lib.active === id ? mirror(lib) : resume;
  }
  function useResume(id) { const lib = loadLib(); if (!lib.items.some((x) => x.id === id)) return resume; lib.active = id; saveLib(lib); return mirror(lib); }
  function deleteResume(id) {
    const lib = loadLib(); lib.items = lib.items.filter((x) => x.id !== id);
    if (lib.active === id) lib.active = lib.items[0]?.id || null;
    saveLib(lib); return mirror(lib);
  }
  /** Remove the active resume; the next one (if any) becomes active. */
  function clearResume() { const lib = loadLib(); return lib.active ? deleteResume(lib.active) : (localStorage.removeItem(RESUME_KEY), loadResume()); }
  const resumes = () => { const lib = loadLib(); return lib.items.map((x) => ({ ...x, active: x.id === lib.active })); };
  // Name of the resume a rating or tailored version was made with (by its text hash), if it is still in the library.
  const resumeNameFor = (hash) => resumes().find((x) => hashText(x.text) === hash)?.name || '';

  async function readFile(file) {
    if (/\.pdf$/i.test(file.name) || file.type === 'application/pdf') {
      const pdfjs = await import('./vendor/pdfjs/pdf.min.mjs');
      pdfjs.GlobalWorkerOptions.workerSrc = new URL('vendor/pdfjs/pdf.worker.min.mjs', location.href).href;
      const pdf = await pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
      const pages = [];
      for (let i = 1; i <= pdf.numPages; i++) {
        const c = await (await pdf.getPage(i)).getTextContent();
        let line = '', out = [];
        for (const it of c.items) { line += it.str; if (it.hasEOL) { out.push(line); line = ''; } else if (it.str && !/\s$/.test(it.str)) line += ' '; }
        if (line) out.push(line);
        pages.push(out.join('\n'));
      }
      return clean(pages.join('\n'));
    }
    return clean(await file.text());
  }

  /* ---------- keyword score ---------- */
  const scoreCache = new Map();
  function jobAreas(job) {
    const found = Object.keys(areas).filter((k) => k !== 'swe' && areas[k].re.test(job.title || ''));
    if (found.length) return found;
    return [{ ai_ml: 'ml', data: 'data' }[job.role_category] || 'swe'];
  }
  /** Keyword match, or null with no resume:
   *  { score 0-100, basis: 'posting'|'title', matched[], partial[[skill, via]], missing[], missingPref[] }
   *  With a description: required skills count fully, nice-to-have ones half, generic terms (Git, Agile…)
   *  less, and a related skill you do have (Java for Kotlin, AWS for GCP) earns half credit. */
  function score(job) {
    if (!resume) return null;
    if (scoreCache.has(job.id)) return scoreCache.get(job.id);
    const have = resume.skills;
    const ar = jobAreas(job);
    const strength = (a) => Math.min(1, areas[a].skills.filter((s) => have.has(s)).length / 4);
    const areaFit = ar.reduce((s, a) => s + strength(a), 0) / ar.length;
    const req = [...new Set([...(job.skills || []), ...extract(job.title)])];
    const pref = (job.skills_pref || []).filter((s) => !req.includes(s));
    const via = (s) => [...(related[s] || [])].find((r) => have.has(r));
    let res;
    if ((job.skills || []).length + pref.length >= 2) {
      let got = 0, total = 0;
      const matched = [], partial = [], missing = [], missingPref = [];
      for (const [list, mult] of [[req, 1], [pref, 0.5]]) {
        for (const s of list) {
          const w = (weight[s] ?? 1) * mult;
          total += w;
          if (have.has(s)) { got += w; matched.push(s); }
          else if (via(s)) { got += w / 2; partial.push([s, via(s)]); }
          else (mult === 1 ? missing : missingPref).push(s);
        }
      }
      // A posting that names only one or two skills can't prove a perfect fit: count at least
      // 6 skills' worth, filling the gap with skills typical for this kind of role.
      const typical = [...new Set(ar.flatMap((a) => areas[a].skills))].filter((s) => !req.includes(s) && !pref.includes(s));
      const fit = got / Math.max(total, 6);
      if (total < 6) missingPref.push(...typical.filter((s) => !have.has(s)).slice(0, 4));
      res = { score: Math.round(100 * (0.75 * Math.pow(fit, 0.75) + 0.25 * areaFit)), basis: 'posting', matched, partial, missing, missingPref };
    } else {
      const typical = [...new Set(ar.flatMap((a) => areas[a].skills))];
      res = { score: Math.round(100 * (0.3 + 0.42 * areaFit)), basis: 'title', matched: typical.filter((s) => have.has(s)),
        partial: [], missing: typical.filter((s) => !have.has(s)).slice(0, 5), missingPref: [] };
    }
    scoreCache.set(job.id, res);
    return res;
  }

  /* ---------- job descriptions (data/desc/<first 2 chars of id>.json, loaded on demand) ---------- */
  const shards = new Map();
  async function description(job) {
    if (!job?.has_desc) return '';
    const key = job.id.slice(0, 2);
    if (!shards.has(key)) shards.set(key, fetch(`data/desc/${key}.json`).then((r) => (r.ok ? r.json() : {})).catch(() => ({})));
    return (await shards.get(key))[job.id] || '';
  }

  /* ---------- prompt (shared by Copy for Claude and the API call) ---------- */
  const jobBlock = (job, desc) => [
    `Company: ${job.company}`, `Role: ${job.title}`,
    `Type: ${job.job_type === 'fulltime' ? 'Full-time (new grad)' : 'Internship'}`,
    `Location: ${job.location || 'Unspecified'}`,
    job.url ? `Posting: ${job.url}` : '',
    !desc && job.skills?.length ? `Skills the posting asks for: ${job.skills.join(', ')}` : '',
    !desc && job.skills_pref?.length ? `Nice to have: ${job.skills_pref.join(', ')}` : '',
    desc ? `Job description:\n${clean(desc).slice(0, DESC_CHARS)}` : '',
  ].filter(Boolean).join('\n');

  const INSTRUCTIONS = 'Rate how well this resume fits this job for an early-career candidate. Be honest and specific. ' +
    'Give a 0-100 fit score, a one-sentence verdict, the skills/experience from the resume that match, the important requirements that are missing, ' +
    'and up to 3 short, concrete tips to improve the resume or application for this role.';

  function copyPrompt(job, desc) {
    return `${INSTRUCTIONS}${desc ? '' : ' If you can, open the posting link to read the full job description first.'}\n\n` +
      `<job>\n${jobBlock(job, desc)}\n</job>\n\n<resume>\n${(resume?.text || '').slice(0, RESUME_CHARS)}\n</resume>`;
  }

  /* ---------- AI rating (own API key) ---------- */
  const AI_DEFAULTS = { provider: 'none', apiKey: '', ollamaUrl: 'http://localhost:11434', ollamaModel: 'qwen3.5:4b', ratings: {} };
  function loadAI() {
    try {
      const a = JSON.parse(localStorage.getItem(AI_KEY));
      if (a) return { ...AI_DEFAULTS, ...(a.apiKey && !a.provider ? { provider: 'claude' } : {}), ...a };
    } catch {}
    return { ...AI_DEFAULTS };
  }
  let ai = loadAI();
  const saveAI = () => localStorage.setItem(AI_KEY, JSON.stringify(ai));
  function setSettings(o) {
    ai = loadAI();
    for (const k of ['provider', 'apiKey', 'ollamaUrl', 'ollamaModel']) if (k in o) ai[k] = String(o[k] ?? '').trim();
    ai.ollamaUrl = (ai.ollamaUrl || AI_DEFAULTS.ollamaUrl).replace(/\/+$/, '');
    ai.ollamaModel = ai.ollamaModel || AI_DEFAULTS.ollamaModel;
    saveAI();
  }
  const settings = () => ({ provider: ai.provider, apiKey: ai.apiKey, ollamaUrl: ai.ollamaUrl, ollamaModel: ai.ollamaModel });
  const aiReady = () => (ai.provider === 'claude' && !!ai.apiKey) || ai.provider === 'ollama';
  // Ratings remember which resume they were made with; a new resume means a new rating.
  function hashText(t = '') {
    let h = 5381;
    for (let i = 0; i < t.length; i++) h = ((h << 5) + h + t.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36);
  }
  const resumeHash = () => hashText(resume?.text || '');
  const isCurrent = (r) => !!r && (!r.resume || r.resume === resumeHash());  // older ratings have no hash
  /** The saved rating for this job with the current resume, or null. */
  const rating = (id) => (isCurrent(ai.ratings[id]) ? ai.ratings[id] : (ai.history?.[id] || []).find((r) => r.resume === resumeHash()) || null);
  /** A saved rating made with an earlier resume, or null. */
  const oldRating = (id) => (rating(id) ? null : ai.ratings[id] || null);

  const SCHEMA = {
    type: 'object', additionalProperties: false,
    required: ['score', 'verdict', 'matched', 'missing', 'tips'],
    properties: {
      score: { type: 'integer', description: 'Fit from 0 (no fit) to 100 (excellent fit)' },
      verdict: { type: 'string', description: 'One sentence' },
      matched: { type: 'array', items: { type: 'string' }, description: 'Up to 8 matching skills or experiences, a few words each' },
      missing: { type: 'array', items: { type: 'string' }, description: 'Up to 6 missing requirements, a few words each' },
      tips: { type: 'array', items: { type: 'string' }, description: 'Up to 3 short tips' },
    },
  };

  const SYSTEM = 'You are a concise, candid career coach who screens resumes for software, AI/ML and data roles.';
  const userPrompt = (job, desc) => `${INSTRUCTIONS}\n\n<job>\n${jobBlock(job, desc)}\n</job>\n\n<resume>\n${resume.text.slice(0, RESUME_CHARS)}\n</resume>`;

  /** req: { system, user, schema, maxTokens } -> { text, by, tokens, cost } */
  async function callClaude(req) {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': ai.apiKey,
        'anthropic-version': '2026-10-21',
        'anthropic-dangerous-direct-browser-access': 'true',  // the key goes only to Anthropic, straight from this browser
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: req.maxTokens || 1200,
        thinking: { type: 'disabled' },            // cheapest: no reasoning tokens
        output_config: { effort: 'low', format: { type: 'json_schema', schema: req.schema } },
        system: req.system,
        messages: [{ role: 'user', content: req.user }],
      }),
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) {
      if (r.status === 401) throw new Error('The API key was rejected. Check it in Resume settings.');
      if (r.status === 429) throw new Error('Rate limited by the API. Try again in a minute.');
      throw new Error(body?.error?.message || `HTTP ${r.status}`);
    }
    if (body.stop_reason === 'refusal') throw new Error('Claude declined this one.');
    if (body.stop_reason === 'max_tokens') throw new Error('The answer was cut off. Try again.');
    const u = body.usage || {};
    return {
      text: (body.content || []).filter((b) => b.type === 'text').map((b) => b.text).join(''),
      by: 'Claude Haiku 5.5', tokens: (u.input_tokens || 0) + (u.output_tokens || 0),
      cost: ((u.input_tokens || 0) * 0.10 + (u.output_tokens || 0) * 0.50) / 1e6,
    };
  }

  const ollamaHelp = () => `Couldn't reach Ollama at ${ai.ollamaUrl}. Make sure it's running and allows this site (see "How to set up Ollama" in Resume settings).`;
  const OLLAMA_TIMEOUT = 600000;  // ms; thinking models on a laptop can take several minutes
  async function callOllama(req, { signal, onProgress } = {}) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort('timeout'), OLLAMA_TIMEOUT);
    signal?.addEventListener('abort', () => ctl.abort('cancel'));
    const send = () => fetch(`${ai.ollamaUrl}/api/chat`, {
      method: 'POST', signal: ctl.signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: ai.ollamaModel, stream: true, format: req.schema,
        ...(req.think === false ? { think: false } : {}),
        options: { temperature: 0, num_ctx: req.numCtx || 8192 },
        messages: [{ role: 'system', content: req.system }, { role: 'user', content: `${req.user}\n\nAnswer only with JSON.` }],
      }),
    });
    try {
      let r;
      try { r = await send(); } catch (e) { if (ctl.signal.aborted) throw e; throw new Error(ollamaHelp()); }
      if (!r.ok) {
        const body = await r.json().catch(() => ({}));
        if (r.status === 404 || /not found/i.test(body.error || '')) throw new Error(`Ollama doesn't have the model "${ai.ollamaModel}". Run: ollama pull ${ai.ollamaModel}`);
        if (r.status === 403) throw new Error(ollamaHelp());
        throw new Error(body.error || `Ollama error ${r.status}`);
      }
      // Stream so the page can show progress; collect the answer text.
      const reader = r.body.getReader(), dec = new TextDecoder();
      let buf = '', text = '', thinking = '', n = 0, last = {};
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
          if (!line) continue;
          const m = JSON.parse(line);
          if (m.error) throw new Error(m.error);
          text += m.message?.content || '';
          thinking += m.message?.thinking || '';
          n++; last = m;
          onProgress?.(n);
        }
      }
      if (req.think === false && !text.trim() && thinking.trim()) text = thinking;  // some models put the answer there
      return { text, done_reason: last.done_reason, by: `Ollama ${ai.ollamaModel}`, tokens: (last.prompt_eval_count || 0) + (last.eval_count || 0), cost: 0 };
    } catch (e) {
      if (ctl.signal.aborted) {
        throw new Error(ctl.signal.reason === 'cancel' ? 'Canceled.'
          : `Ollama took longer than ${OLLAMA_TIMEOUT / 60000} minutes. Close other apps or try a smaller model.`);
      }
      throw e;
    } finally { clearTimeout(timer); }
  }

  /** Checks that Ollama answers from this page and has the chosen model. Returns a message. */
  async function testOllama() {
    let r;
    try { r = await fetch(`${ai.ollamaUrl}/api/tags`); } catch { throw new Error(ollamaHelp()); }
    if (!r.ok) throw new Error(ollamaHelp());
    const names = ((await r.json()).models || []).map((m) => m.name);
    const want = ai.ollamaModel.includes(':') ? ai.ollamaModel : `${ai.ollamaModel}:latest`;
    if (!names.includes(want) && !names.includes(ai.ollamaModel)) {
      throw new Error(`Ollama is running, but "${ai.ollamaModel}" isn't installed. Run: ollama pull ${ai.ollamaModel}` + (names.length ? ` (installed: ${names.join(', ')})` : ''));
    }
    return `Connected. Ollama is running ${ai.ollamaModel}.`;
  }

  async function rate(job, desc, opts = {}) {
    if (!opts.force && rating(job.id)) return rating(job.id);   // saved: same job, same resume
    if (!resume) throw new Error('Add your resume first.');
    if (!aiReady()) throw new Error('Choose an AI option in Resume settings first.');
    const got = await callAI({ system: SYSTEM, user: userPrompt(job, desc), schema: SCHEMA }, opts);
    const out = parseJSON(got.text);
    const list = (x, n) => (Array.isArray(x) ? x : []).slice(0, n).map(String);
    const res = {
      score: Math.max(0, Math.min(100, Math.round(+out.score || 0))), verdict: String(out.verdict || ''),
      matched: list(out.matched, 8), missing: list(out.missing, 6), tips: list(out.tips, 3),
      with_description: !!desc, by: got.by, resume: resumeHash(), resumeName: resume.name || '', at: new Date().toISOString(), tokens: got.tokens, cost: got.cost,
    };
    ai = loadAI();  // another tab may have added ratings meanwhile
    const before = ai.ratings[job.id];
    if (before && before.resume && before.resume !== res.resume) {  // keep the other resume's rating for when you switch back
      ai.history = ai.history || {};
      ai.history[job.id] = [before, ...(ai.history[job.id] || []).filter((r) => r.resume !== before.resume && r.resume !== res.resume)].slice(0, 5);
    }
    ai.ratings[job.id] = res; saveAI();
    window.FMJAccount?.rated(job.id, res);  // signed in: keep it in the account too
    return res;
  }
  const callAI = (req, opts) => (ai.provider === 'ollama' ? callOllama(req, opts) : callClaude(req));
  // Lenient: strip thinking and code fences, then take the outermost {...}.
  function looseJSON(text) {
    const t = String(text || '').replace(/<think>[\s\S]*?<\/think>/g, '').replace(/```(?:json)?/g, '').trim();
    try { return JSON.parse(t); } catch { /* fall through */ }
    const a = t.indexOf('{'), b = t.lastIndexOf('}');
    if (a >= 0 && b > a) { try { return JSON.parse(t.slice(a, b + 1)); } catch { /* fall through */ } }
    return null;
  }
  function parseJSON(text) {
    try { return JSON.parse(text.replace(/<think>[\s\S]*?<\/think>/g, '').trim().replace(/^```(?:json)?\s*|\s*```$/g, '')); }
    catch { throw new Error('Got an unreadable answer. Try again.'); }
  }

  /* ---------- tailor the resume for one job ---------- */
  const TAILOR_KEY = 'findmeajob.tailored';  // { [jobId]: { resume, base, at, by, summary, changes: [{ before, after, why, ok }], consider: [] } }
  const TAILOR_SYSTEM = 'You are a careful resume editor for early-career software, AI/ML and data candidates. You never invent facts.';
  const TAILOR_RULES = [
    'Suggest edits that tailor this resume to the job. Rules:',
    '- Only rephrase, reorder or emphasize what the resume already says. Never invent skills, tools, employers, titles, dates, degrees, numbers, metrics or results.',
    '- Each "before" must be copied exactly, character for character, from the resume: one full line or bullet.',
    '- Each "after" must state the same facts as its "before", worded to match the job (use the job\'s keywords only where the resume already supports them).',
    '- Make 3 to 8 changes, most important first. Keep bullets concise and start them with strong verbs.',
    '- Skills or experience the job wants that the resume does not show go in consider_adding, to add only if true. Do not put them in the edits.',
  ].join('\n');
  const TAILOR_SCHEMA = {
    type: 'object', additionalProperties: false, required: ['summary', 'changes', 'consider_adding'],
    properties: {
      summary: { type: 'string', description: 'One or two sentences on how the edits target this job' },
      changes: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['before', 'after', 'why'],
        properties: { before: { type: 'string' }, after: { type: 'string' }, why: { type: 'string', description: 'A few words' } } } },
      consider_adding: { type: 'array', items: { type: 'string' }, description: 'Up to 6 items, a few words each' },
    },
  };
  // extra = { instructions, text }: the user's own steering, and the text to edit (the current tailored version when refining).
  const tailorUser = (job, desc, extra = {}) => {
    const r = rating(job.id) || oldRating(job.id);
    const ins = String(extra.instructions || '').trim().slice(0, 1500);
    return `${TAILOR_RULES}\n\n<job>\n${jobBlock(job, desc)}\n</job>\n\n` +
      (r ? `<earlier_review>\nScore ${r.score}. ${r.verdict}\nMissing: ${r.missing.join('; ')}\nTips: ${r.tips.join(' | ')}\n</earlier_review>\n\n` : '') +
      (ins ? `<candidate_instructions>\n${ins}\n</candidate_instructions>\nFollow the candidate's instructions above. If one conflicts with the rules (for example, asks you to add a skill or number the resume doesn't show), follow the rules and mention it in the summary.\n\n` : '') +
      `<resume>\n${String(extra.text || resume.text).slice(0, RESUME_CHARS)}\n</resume>`;
  };
  const tailorCopyPrompt = (job, desc, extra) => `${tailorUser(job, desc, extra)}\n\nShow each edit as BEFORE / AFTER / WHY, then the full tailored resume, then a "Consider adding (only if true)" list.`;
  const NOTES_KEY = 'findmeajob.tailorNotes';  // { [jobId]: instructions text }
  const tailorNote = (id) => { try { return (JSON.parse(localStorage.getItem(NOTES_KEY)) || {})[id] || ''; } catch { return ''; } };
  function saveTailorNote(id, text) {
    let all = {}; try { all = JSON.parse(localStorage.getItem(NOTES_KEY)) || {}; } catch { /* reset */ }
    if (text && text.trim()) all[id] = text; else delete all[id];
    localStorage.setItem(NOTES_KEY, JSON.stringify(all));
  }
  function loadTailored() { try { return JSON.parse(localStorage.getItem(TAILOR_KEY)) || {}; } catch { return {}; } }
  const tailored = (id) => loadTailored()[id] || null;
  function saveTailored(id, t) { const all = loadTailored(); if (t) all[id] = t; else delete all[id]; localStorage.setItem(TAILOR_KEY, JSON.stringify(all)); }

  // Find a "before" in the resume even if spacing or bullet characters differ slightly.
  const esc_re = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  function locate(text, before) {
    const b = before.trim().replace(/^[•\-*·]\s*/, '');
    if (!b) return null;
    const i = text.indexOf(b);
    if (i >= 0) return [i, i + b.length];
    const m = new RegExp(b.split(/\s+/).map(esc_re).join('\\s+')).exec(text);
    if (m) return [m.index, m.index + m[0].length];
    // Last try: same words in the same order, ignoring case, punctuation and bullet characters.
    const words = b.match(/[A-Za-z0-9]+/g);
    if (!words || words.length < 3) return null;
    const w = new RegExp(words.map(esc_re).join('[^A-Za-z0-9]+'), 'i').exec(text);
    return w ? [w.index, w.index + w[0].length] : null;
  }
  /** Resume text with the accepted changes applied. */
  function applyChanges(text, changes) {
    for (const c of changes) {
      if (!c.ok) continue;
      const at = locate(text, c.before);
      if (at) text = text.slice(0, at[0]) + c.after.trim().replace(/^[•\-*·]\s*/, '') + text.slice(at[1]);
    }
    return text;
  }

  const pick = (o, keys) => { for (const k of keys) if (o && typeof o[k] === 'string' && o[k].trim()) return o[k]; return ''; };
  async function tailor(job, desc, opts = {}) {
    if (!resume) throw new Error('Add your resume first.');
    if (!aiReady()) throw new Error('Choose an AI option in Resume settings first.');
    const text = opts.text || resume.text, instructions = String(opts.instructions || '').trim();
    const got = await callAI({ system: TAILOR_SYSTEM, user: tailorUser(job, desc, { instructions, text }), schema: TAILOR_SCHEMA, maxTokens: 4000, numCtx: 16384, think: false }, opts);
    const out = looseJSON(got.text);
    const list = out && (out.changes || out.edits || out.suggestions);
    if (!Array.isArray(list)) {
      const err = new Error(got.done_reason === 'length'
        ? 'The AI ran out of room before finishing. Try again, or try a bigger model such as qwen3:8b.'
        : got.text.trim() ? "The AI's answer wasn't in the expected format. Try again." : 'The AI returned an empty answer. Try again.');
      err.raw = got.text; throw err;
    }
    const all = list.map((c) => ({
      before: pick(c, ['before', 'original', 'old', 'from']), after: pick(c, ['after', 'revised', 'new', 'to', 'rewrite']),
      why: pick(c, ['why', 'reason', 'rationale']), ok: true,
    })).filter((c) => c.before.trim() && c.after.trim() && c.before.trim() !== c.after.trim());
    const changes = all.filter((c) => locate(text, c.before));  // only edits to text that is really there
    const t = {
      resume: resumeHash(), resumeName: resume.name || '', base: text, instructions, refined: !!opts.text, prev: opts.prev || undefined, job: { company: job.company, title: job.title, url: job.url, location: job.location },
      at: new Date().toISOString(), by: got.by, summary: String(out.summary || ''), changes,
      unplaced: all.filter((c) => !changes.includes(c)).map(({ before, after, why }) => ({ before, after, why })),
      skipped: all.length - changes.length, consider: (Array.isArray(out.consider_adding) ? out.consider_adding : []).slice(0, 6).map(String),
      cost: got.cost, raw: changes.length ? undefined : got.text,
    };
    saveTailored(job.id, t);
    return t;
  }

  const spent = () => Object.values(ai.ratings).reduce((s, r) => s + (r.cost || 0), 0);

  return {
    loadVocab, extract, readFile, loadResume, saveResume, clearResume, resumes, addResume, findResumeByText, updateResume, useResume, deleteResume, resumeNameFor, LIB_KEY, get resume() { return resume; },
    score, description, copyPrompt, rate, tailor, tailored, saveTailored, applyChanges, tailorCopyPrompt, tailorNote, saveTailorNote, tailoredIds: () => Object.keys(loadTailored()), resumeHash, rating, oldRating, ratedIds: () => Object.keys(ai.ratings), settings, setSettings, aiReady, testOllama,
    get ratedCount() { return Object.keys(ai.ratings).length; }, spent,
    reloadAI() { ai = loadAI(); }, RESUME_KEY, AI_KEY,
  };
})();
