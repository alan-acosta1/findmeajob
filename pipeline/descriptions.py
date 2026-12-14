"""Job descriptions and skills for the findmeajob feed. Standard library only.

For each job, read the posting's public description once:
  * Greenhouse, Lever, Ashby, Workday, SmartRecruiters, Workable: their public JSON APIs
  * anything else (including go.vansh.nyc short links, after following the redirect):
    the page's schema.org JobPosting data (application/ld+json), which most job sites
    publish for search engines. Pages that only render in JavaScript are skipped.

Outputs:
  * web/data/desc/<first 2 chars of id>.json  {id: description text}, loaded by the site on demand
  * job["skills"] (required) and job["skills_pref"] (only in nice-to-have sections),
    using the vocabulary in web/data/skills.json (shared with web/match.js)
  * pipeline/state/descriptions.json  {id: {"s": [...], "p": [...]} | {"miss": tries}}
    so each posting is fetched once and dead ends are retried at most 3 times.
"""
from __future__ import annotations

import concurrent.futures as cf
import glob
import html
import json
import os
import re
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

UA = "Mozilla/5.0 (compatible; findmeajob-feed/1.0; personal job search aggregator)"
MAX_CHARS = 7000      # per description; keeps the shards small and AI prompts cheap
MAX_TRIES = 3


def log(*a):
    print(*a, file=sys.stderr, flush=True)


def get(url: str, accept="application/json", timeout=20, limit=3_000_000):
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": accept, "Accept-Language": "en-US,en"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.geturl(), r.read(limit)


def get_json(url: str):
    return json.loads(get(url)[1])

# ------------------------------------------------------------------ text


BLOCK = re.compile(r"</?(p|div|br|li|ul|ol|h[1-6]|tr|section|article)\b[^>]*>", re.I)


def html_to_text(s: str) -> str:
    s = s or ""
    if "&lt;" in s:  # Greenhouse escapes its HTML
        s = html.unescape(s)
    s = re.sub(r"(?is)<(script|style)\b.*?</\1>", " ", s)
    s = re.sub(r"(?i)<li\b[^>]*>", "\n• ", s)
    s = BLOCK.sub("\n", s)
    s = re.sub(r"<[^>]+>", " ", s)
    return tidy(html.unescape(s))


def tidy(s: str) -> str:
    s = (s or "").replace("\r", "").replace("\xa0", " ")
    s = re.sub(r"[ \t\f\v]+", " ", s)
    s = re.sub(r" *\n *", "\n", s)
    s = re.sub(r"\n(?:• *\n)+", "\n", s)
    return re.sub(r"\n{3,}", "\n\n", s).strip()

# ---------------------------------------------------------------- skills


def load_vocab(path: str):
    with open(path) as f:
        v = json.load(f)
    return [(s["name"], re.compile(r"(?<![a-z0-9+#.])(?:%s)(?![a-z0-9+#])" % "|".join(s["re"]), re.I))
            for s in v["skills"]]


def find(text: str, matchers) -> list[str]:
    t = re.sub(r"\s+", " ", (text or "").lower())
    return [n for n, rx in matchers if rx.search(t)]


RE_PREF_HEAD = re.compile(r"\b(preferred|nice[- ]to[- ]have|bonus|desired|pluses|ideal(ly)?|stand out|extra credit|"
                          r"great to have|would be (a )?plus)\b", re.I)
RE_OTHER_HEAD = re.compile(r"\b(required|requirements|minimum|basic|qualifications|what you|who you are|you have|"
                           r"you will|you'll|responsibilit|about|role|benefits|compensation|pay|perks)\b", re.I)
RE_PLUS_LINE = re.compile(r"\b(is a plus|are a plus|a plus\b|preferred|nice to have|bonus)\b", re.I)


def split_skills(text: str, matchers):
    """(required, preferred-only): a skill counts as preferred only when every mention is in a
    nice-to-have section or on a line that says it's a plus."""
    req, pref = set(), set()
    mode = "req"
    for line in (text or "").split("\n"):
        l = line.strip(" •-*:")
        if not l:
            continue
        if len(l) < 70 and RE_PREF_HEAD.search(l):
            mode = "pref"
        elif len(l) < 70 and RE_OTHER_HEAD.search(l) and not line.lstrip().startswith("•"):
            mode = "req"
        found = find(l, matchers)
        (pref if mode == "pref" or RE_PLUS_LINE.search(l) else req).update(found)
    order = [n for n, _ in matchers]
    return [n for n in order if n in req], [n for n in order if n in pref and n not in req]

# --------------------------------------------------------------- sources


RE_GH = re.compile(r"https?://(?:job-boards|boards)(\.eu)?\.greenhouse\.io/([^/?#]+)/jobs/(\d+)", re.I)
RE_GH_EMBED = re.compile(r"https?://boards(\.eu)?\.greenhouse\.io/embed/job_app\?(?=.*\bfor=([^&#]+))(?=.*\btoken=(\d+))", re.I)
RE_LEVER = re.compile(r"https?://jobs(\.eu)?\.lever\.co/([^/?#]+)/([0-9a-f-]{36})", re.I)
RE_ASHBY = re.compile(r"https?://jobs\.ashbyhq\.com/([^/?#]+)/([0-9a-f-]{36})", re.I)
RE_WORKDAY = re.compile(r"https?://([^./]+)\.(wd\d+)\.myworkdayjobs\.com/(?:[a-z]{2}-[A-Z]{2}/)?([^/?#]+)/job/([^?#]+?)(?:/apply[^?#]*)?(?:[?#].*)?$")
RE_SMART = re.compile(r"https?://(?:jobs|careers)\.smartrecruiters\.com/([^/?#]+)/(\d+)", re.I)
RE_WORKABLE = re.compile(r"https?://apply\.workable\.com/([^/?#]+)/j/([0-9A-Za-z]+)", re.I)

_boards: dict = {}
_boards_lock = threading.Lock()


def ashby_board(slug: str):
    with _boards_lock:
        ev = _boards.get(slug)
        if ev is None:
            ev = _boards[slug] = threading.Event()
            owner = True
        else:
            owner = False
    if owner:
        try:
            ev.data = get_json(f"https://api.ashbyhq.com/posting-api/job-board/{slug}")
        except Exception as e:  # remember the failure so other postings don't refetch
            ev.data = e
        ev.set()
    ev.wait(60)
    if isinstance(getattr(ev, "data", None), Exception) or not hasattr(ev, "data"):
        raise RuntimeError("ashby board unavailable")
    return ev.data


def from_api(url: str):
    """Description text from a known ATS API, '' if the API answered with no description,
    None if the URL isn't a known ATS."""
    m = RE_GH.match(url) or RE_GH_EMBED.match(url)
    if m:
        eu, slug, pid = m.groups()
        return html_to_text(get_json(f"https://boards-api{eu or ''}.greenhouse.io/v1/boards/{slug}/jobs/{pid}").get("content"))
    m = RE_LEVER.match(url)
    if m:
        eu, slug, pid = m.groups()
        d = get_json(f"https://api{eu or ''}.lever.co/v0/postings/{slug}/{pid}")
        parts = [html_to_text(d.get("description")) or d.get("descriptionPlain")]
        parts += [f"{x.get('text', '')}\n{html_to_text(x.get('content'))}" for x in d.get("lists") or []]
        parts.append(html_to_text(d.get("additional")) or d.get("additionalPlain"))
        return tidy("\n\n".join(p for p in parts if p))
    m = RE_ASHBY.match(url)
    if m:
        slug = urllib.parse.quote(urllib.parse.unquote(m.group(1)), safe="")
        pid = m.group(2).lower()
        for x in ashby_board(slug).get("jobs", []):
            if str(x.get("id", "")).lower() == pid:
                return html_to_text(x.get("descriptionHtml")) or tidy(x.get("descriptionPlain"))
        return ""
    m = RE_WORKDAY.match(url)
    if m:
        tenant, wd, site, path = m.groups()
        d = get_json(f"https://{tenant}.{wd}.myworkdayjobs.com/wday/cxs/{tenant}/{site}/job/{path}")
        return html_to_text((d.get("jobPostingInfo") or {}).get("jobDescription"))
    m = RE_SMART.match(url)
    if m:
        company, pid = m.groups()
        d = get_json(f"https://api.smartrecruiters.com/v1/companies/{company}/postings/{pid}")
        sec = ((d.get("jobAd") or {}).get("sections") or {})
        return tidy("\n\n".join(html_to_text((sec.get(k) or {}).get("text"))
                                for k in ("jobDescription", "qualifications", "additionalInformation")))
    m = RE_WORKABLE.match(url)
    if m:
        acct, code = m.groups()
        d = get_json(f"https://apply.workable.com/api/v2/accounts/{acct}/jobs/{code}")
        return tidy("\n\n".join(html_to_text(d.get(k)) for k in ("description", "requirements")))
    return None


def jsonld_description(page: str) -> str:
    for block in re.findall(r'(?is)<script[^>]+application/ld\+json[^>]*>(.*?)</script>', page):
        try:
            data = json.loads(block.strip())
        except ValueError:
            continue
        stack = [data]
        while stack:
            x = stack.pop()
            if isinstance(x, list):
                stack.extend(x)
            elif isinstance(x, dict):
                t = x.get("@type")
                if t == "JobPosting" or (isinstance(t, list) and "JobPosting" in t):
                    parts = [x.get(k) for k in ("description", "qualifications", "skills", "experienceRequirements")]
                    return tidy("\n\n".join(html_to_text(p) for p in parts if isinstance(p, str)))
                stack.extend(v for k, v in x.items() if k == "@graph")
    return ""


def describe(url: str) -> str:
    text = from_api(url)
    if text is not None:
        return text
    final, body = get(url, accept="text/html,application/xhtml+xml")
    if final != url:  # short link or redirect to a known ATS
        text = from_api(final)
        if text is not None:
            return text
    return jsonld_description(body.decode("utf-8", "replace"))

# ------------------------------------------------------------------ store


def shard(jid: str) -> str:
    return jid[:2]


def load_store(desc_dir: str) -> dict:
    texts = {}
    for p in glob.glob(os.path.join(desc_dir, "*.json")):
        try:
            with open(p) as f:
                texts.update(json.load(f))
        except ValueError:
            pass
    return texts


def save_store(desc_dir: str, texts: dict):
    os.makedirs(desc_dir, exist_ok=True)
    shards = {}
    for jid, t in texts.items():
        shards.setdefault(shard(jid), {})[jid] = t
    for p in glob.glob(os.path.join(desc_dir, "*.json")):
        if os.path.basename(p)[:-5] not in shards:
            os.remove(p)
    for name, d in shards.items():
        with open(os.path.join(desc_dir, f"{name}.json"), "w") as f:
            # one job per line keeps git diffs small
            f.write("{\n" + ",\n".join(f"{json.dumps(k)}:{json.dumps(v, ensure_ascii=False)}" for k, v in sorted(d.items())) + "\n}\n")


def run(merged, *, desc_dir: str, state_path: str, vocab_path: str, max_fetch: int, workers: int = 16):
    """Adds skills to merged jobs, fetching up to max_fetch new descriptions."""
    matchers = load_vocab(vocab_path)
    state = {}
    if os.path.exists(state_path):
        with open(state_path) as f:
            state = json.load(f)
    texts = load_store(desc_dir)
    live = {j["id"] for j in merged}

    def need(jid):
        st = state.get(jid)
        if st is None:
            return True
        if "miss" in st:
            return st["miss"] < MAX_TRIES
        return jid not in texts

    # merged is newest first, so the backlog fills the newest postings first
    todo = [j for j in merged if j.get("url", "").startswith("http") and need(j["id"])][:max_fetch]

    def work(j):
        try:
            return j, describe(j["url"]), None
        except Exception as e:
            return j, None, e

    got = empty = failed = limited = 0
    hosts, errors = {}, {}

    def record(j, text, err):
        nonlocal got, empty, failed, limited
        jid = j["id"]
        host = urllib.parse.urlparse(j["url"]).netloc
        if isinstance(err, urllib.error.HTTPError) and err.code == 429:
            limited += 1  # rate limited: leave it for a later run
            return
        if text and len(text) > 200:
            text = text[:MAX_CHARS]
            texts[jid] = text
            req, pref = split_skills(text, matchers)
            state[jid] = {"s": req, "p": pref}
            got += 1
            hosts[host] = hosts.get(host, 0) + 1
        else:
            prev = state.get(jid, {}).get("miss", 0)
            state[jid] = {"miss": prev + 1}
            empty += err is None
            failed += err is not None
            if err is not None and host not in errors:
                errors[host] = f"{type(err).__name__}: {str(err)[:120]}"

    # Workday asks clients to slow down (HTTP 429): read its postings one at a time with a pause,
    # back off when told to, and stop for this run after repeated 429s. Everything else runs in parallel.
    slow = [j for j in todo if "myworkdayjobs.com" in j["url"]]
    fast = [j for j in todo if "myworkdayjobs.com" not in j["url"]]
    lock = threading.Lock()

    def slow_lane():
        strikes = 0
        for j in slow:
            r = work(j)
            err = r[2]
            if isinstance(err, urllib.error.HTTPError) and err.code == 429:
                strikes += 1
                with lock:
                    record(*r)
                if strikes >= 4:
                    break
                time.sleep(min(120, int(err.headers.get("Retry-After") or 0) or 20 * strikes))
                continue
            strikes = 0
            with lock:
                record(*r)
            time.sleep(1.5)

    t = threading.Thread(target=slow_lane, daemon=True)
    t.start()
    with cf.ThreadPoolExecutor(max_workers=workers) as ex:
        for r in ex.map(work, fast):
            with lock:
                record(*r)
    t.join(timeout=12 * 60)

    for k in [k for k in state if k not in live]:
        del state[k]
    for k in [k for k in texts if k not in live or "s" not in state.get(k, {})]:
        del texts[k]
    for j in merged:
        st = state.get(j["id"], {})
        if st.get("s"):
            j["skills"] = st["s"]
        if st.get("p"):
            j["skills_pref"] = st["p"]
        if j["id"] in texts:
            j["has_desc"] = True

    save_store(desc_dir, texts)
    with open(state_path, "w") as f:
        f.write("{\n" + ",\n".join(f"{json.dumps(k)}:{json.dumps(v)}" for k, v in sorted(state.items())) + "\n}\n")
    top = ", ".join(f"{h} {n}" for h, n in sorted(hosts.items(), key=lambda x: -x[1])[:8])
    log(f"[ok] descriptions: {got} new ({top}), {empty} without one, {failed} failed, {limited} rate limited; "
        f"{len(texts)} stored of {len(merged)} jobs")
    for h, e in sorted(errors.items())[:40]:
        log(f"     [miss] {h}: {e}")
