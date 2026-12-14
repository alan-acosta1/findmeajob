#!/usr/bin/env python3
"""findmeajob job feed builder.

Collects early-career SWE / AI-ML / data postings from public sources,
classifies them as internship or fulltime, dedupes, and writes a JSON feed
sorted newest first.

Sources (all public, no login or scraping of private pages):
  * SimplifyJobs GitHub lists (internships + new grad), JSON listings
  * vanshb03 GitHub lists (internships + new grad), JSON listings
  * speedyapply GitHub lists (SWE + AI, internships + new grad), Markdown tables
  * Company job boards via public ATS APIs (Greenhouse, Lever, Ashby),
    configured in companies.json

Standard library only. Usage:
  python3 pipeline/scrape.py --out web/data/jobs.json
"""
from __future__ import annotations

import argparse
import concurrent.futures as cf
import datetime as dt
import hashlib
import html
import json
import os
import re
import sys
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
UA = "findmeajob-feed/1.0 (personal job search aggregator)"
TODAY = dt.datetime.now(dt.timezone.utc).date()

RAW = "https://raw.githubusercontent.com"
SIMPLIFY_INTERN = f"{RAW}/SimplifyJobs/Summer2027-Internships/dev/.github/scripts/listings.json"
SIMPLIFY_NEWGRAD = f"{RAW}/SimplifyJobs/New-Grad-Positions/dev/.github/scripts/listings.json"
VANSH_INTERN = f"{RAW}/vanshb03/Summer2027-Internships/dev/.github/scripts/listings.json"
VANSH_NEWGRAD = f"{RAW}/vanshb03/New-Grad-2027/dev/.github/scripts/listings.json"
SPEEDY = [
    # (url, job_type, default role)
    (f"{RAW}/speedyapply/2027-SWE-College-Jobs/main/README.md", "internship", "swe"),
    (f"{RAW}/speedyapply/2027-SWE-College-Jobs/main/NEW_GRAD_USA.md", "fulltime", "swe"),
    (f"{RAW}/speedyapply/2027-AI-College-Jobs/main/README.md", "internship", "ai_ml"),
    (f"{RAW}/speedyapply/2027-AI-College-Jobs/main/NEW_GRAD_USA.md", "fulltime", "ai_ml"),
]

# ---------------------------------------------------------------- helpers

def log(*a):
    print(*a, file=sys.stderr, flush=True)


def fetch(url: str, timeout: int = 60) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "*/*"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def fetch_json(url: str):
    return json.loads(fetch(url))


def epoch_to_date(x) -> str | None:
    try:
        x = float(x)
        if x > 1e12:  # milliseconds
            x /= 1000
        return dt.datetime.fromtimestamp(x, dt.timezone.utc).date().isoformat()
    except (TypeError, ValueError, OSError):
        return None


def iso_to_date(s) -> str | None:
    if not s:
        return None
    try:
        return dt.datetime.fromisoformat(str(s).replace("Z", "+00:00")).date().isoformat()
    except ValueError:
        m = re.match(r"\d{4}-\d{2}-\d{2}", str(s))
        return m.group(0) if m else None


TRACKING_PARAMS = re.compile(r"^(utm_.*|ref|source|src|gh_src|lever-source.*|referrer|trk)$", re.I)


def clean_url(u: str) -> str:
    u = (u or "").strip()
    try:
        p = urllib.parse.urlsplit(u)
    except ValueError:
        return u
    q = [(k, v) for k, v in urllib.parse.parse_qsl(p.query, keep_blank_values=True)
         if not TRACKING_PARAMS.match(k)]
    return urllib.parse.urlunsplit((p.scheme, p.netloc, p.path, urllib.parse.urlencode(q), ""))


def norm(s: str) -> str:
    s = html.unescape(s or "").lower()
    s = re.sub(r"\b(inc|llc|ltd|corp|corporation|co)\b\.?", "", s)
    return re.sub(r"[^a-z0-9]+", " ", s).strip()


def strip_md(s: str) -> str:
    s = re.sub(r"<[^>]+>", "", s or "")
    s = re.sub(r"\*\*|__|`", "", s)
    s = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", s)
    return html.unescape(s).strip()


# ---------------------------------------------------------- classification

RE_INTERN = re.compile(r"\b(intern|interns|internship|co-?op|summer (analyst|associate|student))\b", re.I)
RE_NEWGRAD = re.compile(
    r"\b(new ?grad|new graduate|graduate|university|campus|college|entry[- ]level|early[- ]career|"
    r"junior|jr\.?|associate|apprentice|residency|rotational|(engineer|developer|scientist)\s*(i|1)\b|"
    r"level\s*(i|1)\b|l1\b|l3\b|e3\b|swe ?i\b|grad\b|2026|2027)\b", re.I)
RE_SENIOR = re.compile(
    r"\b(senior|sr\.?|staff|principal|lead|manager|director|head|vp|architect|distinguished|"
    r"fellow|chief|(engineer|developer|scientist)\s*(ii|iii|iv|2|3|4)\b|level\s*(ii|iii|2|3))\b", re.I)

RE_AI = re.compile(
    r"\b(ai|a\.i\.|ml|machine learning|deep learning|llm|genai|generative|nlp|computer vision|"
    r"perception|applied scientist|research engineer|artificial intelligence|robotics|autonomy|"
    r"reinforcement learning|inference|foundation model\w*|neural)\b", re.I)
RE_DATA = re.compile(r"\b(data (scien\w*|engineer\w*|analy\w*|platform)|analytics|business intelligence)\b", re.I)
RE_SWE = re.compile(
    r"\b(software|swe|sde|developer|full[- ]?stack|front[- ]?end|back[- ]?end|web|mobile|ios|android|"
    r"platform|infrastructure|devops|site reliability|sre|cloud|systems software|security engineer|"
    r"programmer|applications? (engineer|developer)|forward deployed|embedded|firmware|cyber\w*|linux|"
    r"compiler|distributed|quantitative developer|tools)\b", re.I)
RE_NOT_TECH = re.compile(
    r"\b(sales|marketing|recruit\w*|account (executive|manager)|legal|finance|accounting|hr|"
    r"human resources|mechanical|electrical(?! .*software)|civil|chemical|manufacturing|"
    r"supply chain|nurse|clinical|designer|product manager|program manager|trader|trading|"
    r"editor|writer|journalis\w*|chemist\w*|biochem\w*|biolog\w*|technician|collector|"
    r"physician|pharmac\w*|attorney|paralegal|operations specialist|optical|radar|rf|"
    r"mechanical|hardware|propulsion|structures|avionics)\b", re.I)


def role_category(title: str, hint: str | None = None) -> str | None:
    """Return swe | ai_ml | data, or None to drop the posting."""
    t = title or ""
    if RE_NOT_TECH.search(t) and not RE_SWE.search(t) and not RE_AI.search(t):
        return None
    if RE_DATA.search(t):
        return "data"
    if RE_AI.search(t):
        return "ai_ml"
    if RE_SWE.search(t):
        return "swe"
    if RE_NOT_TECH.search(t):
        return None
    if hint in ("swe", "ai_ml", "data"):
        return hint
    return None


SIMPLIFY_CAT = {
    "software": "swe", "software engineering": "swe",
    "ai/ml/data": "ai_ml", "data science, ai & machine learning": "ai_ml",
}


def season_is_current(terms: list[str]) -> bool:
    """Drop internships whose every term is already in the past."""
    if not terms:
        return True
    order = {"winter": 0, "spring": 1, "summer": 2, "fall": 3}
    cur = (TODAY.year, 0 if TODAY.month <= 2 else 1 if TODAY.month <= 5 else 2 if TODAY.month <= 8 else 3)
    for t in terms:
        m = re.match(r"(winter|spring|summer|fall)\s+(\d{4})", t.strip(), re.I)
        if not m:
            return True  # N/A or unknown: keep
        key = (int(m.group(2)), order[m.group(1).lower()])
        if key >= cur or (m.group(1).lower() == "winter" and int(m.group(2)) >= TODAY.year):
            return True
    return False


def make_job(*, title, company, locations, url, date_posted, job_type, source, hint=None,
             season=None, salary=None, sponsorship=None, tags=None, active=True):
    title = strip_md(title)
    company = strip_md(company)
    if not title or not company or not url:
        return None
    cat = role_category(title, hint)
    if cat is None:
        return None
    if job_type == "fulltime" and RE_SENIOR.search(title) and not RE_NEWGRAD.search(title):
        return None
    if isinstance(locations, str):
        locations = [locations]
    locations = [strip_md(l) for l in (locations or []) if l and strip_md(l)]
    loc = "; ".join(dict.fromkeys(locations)) or "Unspecified"
    job = {
        "title": title,
        "company": company,
        "location": loc,
        "remote": bool(re.search(r"\bremote\b", loc, re.I)),
        "job_type": job_type,
        "role_category": cat,
        "url": clean_url(url),
        "date_posted": date_posted,
        "source": source,
        "active": bool(active),
    }
    if season:
        job["season"] = season
    if salary:
        job["salary"] = salary
    if sponsorship and sponsorship not in ("Other", "N/A"):
        job["sponsorship"] = sponsorship
    if tags:
        job["tags"] = sorted(set(tags))
    return job


# ------------------------------------------------------------------ sources

def src_github_json(url: str, job_type: str, source: str):
    data = fetch_json(url)
    out = []
    for x in data:
        if not x.get("active") or not x.get("is_visible", True):
            continue
        terms = x.get("terms") or ([f"{x['season']}"] if x.get("season") else [])
        if job_type == "internship" and not season_is_current(x.get("terms") or []):
            continue
        hint = SIMPLIFY_CAT.get(str(x.get("category", "")).lower())
        cat_raw = str(x.get("category", "")).lower()
        if cat_raw in ("hardware", "product") and not RE_SWE.search(x.get("title", "")):
            continue
        tags = []
        if cat_raw == "quant":
            tags.append("Quant")
        for d in x.get("degrees") or []:
            if d in ("PhD", "Master's", "Masters", "MBA"):
                tags.append(d)
        season = ", ".join(t for t in terms if t and t != "N/A") or None
        j = make_job(
            title=x.get("title"), company=x.get("company_name"), locations=x.get("locations"),
            url=x.get("url"), date_posted=epoch_to_date(x.get("date_posted")) or TODAY.isoformat(),
            job_type=job_type, source=source, hint=hint, season=season,
            sponsorship=x.get("sponsorship"), tags=tags,
        )
        if j:
            out.append(j)
    return out


ROW_RE = re.compile(r"^\|(.+)\|\s*$")
HREF_RE = re.compile(r'href="([^"]+)"')


def src_speedyapply(url: str, job_type: str, hint: str):
    text = fetch(url).decode("utf-8", "replace")
    out = []
    header = None
    for line in text.splitlines():
        m = ROW_RE.match(line.strip())
        if not m:
            header = None if not line.strip() else header
            continue
        cells = [c.strip() for c in m.group(1).split("|")]
        if cells and cells[0].lower() == "company":
            header = [c.lower() for c in cells]
            continue
        if header is None or set(cells[0]) <= set("-: "):
            continue
        row = dict(zip(header, cells))
        links = HREF_RE.findall(row.get("posting", ""))
        if not links:
            continue
        age = re.match(r"(\d+)\s*d", row.get("age", ""))
        posted = (TODAY - dt.timedelta(days=int(age.group(1)))).isoformat() if age else TODAY.isoformat()
        j = make_job(
            title=row.get("position"), company=row.get("company"), locations=row.get("location"),
            url=html.unescape(links[0]), date_posted=posted, job_type=job_type,
            source="speedyapply GitHub", hint=hint, salary=strip_md(row.get("salary", "")) or None,
        )
        if j:
            out.append(j)
    return out


def ats_job_type(title: str) -> str | None:
    if RE_INTERN.search(title):
        return "internship"
    if RE_SENIOR.search(title):
        return None
    if RE_NEWGRAD.search(title):
        return "fulltime"
    return None


def src_greenhouse(company: str, slug: str):
    data = fetch_json(f"https://boards-api.greenhouse.io/v1/boards/{slug}/jobs")
    out = []
    for x in data.get("jobs", []):
        jt = ats_job_type(x.get("title", ""))
        if not jt:
            continue
        posted = iso_to_date(x.get("first_published")) or iso_to_date(x.get("updated_at"))
        j = make_job(title=x.get("title"), company=company,
                     locations=(x.get("location") or {}).get("name"), url=x.get("absolute_url"),
                     date_posted=posted, job_type=jt, source="Greenhouse")
        if j:
            out.append(j)
    return out


def src_lever(company: str, slug: str):
    data = fetch_json(f"https://api.lever.co/v0/postings/{slug}?mode=json")
    out = []
    for x in data if isinstance(data, list) else []:
        title = x.get("text", "")
        jt = ats_job_type(title)
        commit = str((x.get("categories") or {}).get("commitment", "")).lower()
        if "intern" in commit:
            jt = "internship"
        if not jt:
            continue
        cats = x.get("categories") or {}
        locs = cats.get("allLocations") or [cats.get("location")]
        j = make_job(title=title, company=company, locations=locs, url=x.get("hostedUrl"),
                     date_posted=epoch_to_date(x.get("createdAt")), job_type=jt, source="Lever")
        if j:
            out.append(j)
    return out


def src_ashby(company: str, slug: str):
    data = fetch_json(f"https://api.ashbyhq.com/posting-api/job-board/{slug}")
    out = []
    for x in data.get("jobs", []):
        if x.get("isListed") is False:
            continue
        title = x.get("title", "")
        jt = ats_job_type(title)
        if str(x.get("employmentType", "")).lower() == "intern":
            jt = "internship"
        if not jt:
            continue
        locs = [x.get("location")] + [s.get("location") for s in x.get("secondaryLocations") or []]
        if x.get("isRemote"):
            locs.append("Remote")
        j = make_job(title=title, company=company, locations=locs,
                     url=x.get("jobUrl") or x.get("applyUrl"),
                     date_posted=iso_to_date(x.get("publishedAt")), job_type=jt, source="Ashby")
        if j:
            out.append(j)
    return out


ATS = {"greenhouse": src_greenhouse, "lever": src_lever, "ashby": src_ashby}

# ------------------------------------------------------ skills from postings
# For postings hosted on Greenhouse, Lever or Ashby, read the public job description
# once and keep only the skill names it mentions (vocabulary: web/data/skills.json, shared
# with the web app's resume matcher). Results are cached by job id in pipeline/state/skills.json,
# so each run only fetches postings it hasn't seen before.

RE_GH = re.compile(r"https?://(?:job-boards|boards)(\.eu)?\.greenhouse\.io/([^/?#]+)/jobs/(\d+)", re.I)
RE_GH_EMBED = re.compile(r"https?://boards(\.eu)?\.greenhouse\.io/embed/job_app\?(?=.*\bfor=([^&#]+))(?=.*\btoken=(\d+))", re.I)
RE_LEVER = re.compile(r"https?://jobs(\.eu)?\.lever\.co/([^/?#]+)/([0-9a-f-]{36})", re.I)
RE_ASHBY = re.compile(r"https?://jobs\.ashbyhq\.com/([^/?#]+)/([0-9a-f-]{36})", re.I)


def load_skill_matchers(path: str):
    with open(path) as f:
        vocab = json.load(f)
    return [(s["name"], re.compile(r"(?<![a-z0-9+#.])(?:%s)(?![a-z0-9+#])" % "|".join(s["re"]), re.I))
            for s in vocab["skills"]]


def html_to_text(s: str) -> str:
    s = html.unescape(html.unescape(s or ""))  # Greenhouse double-escapes its HTML
    s = re.sub(r"<[^>]+>", " ", s)
    return re.sub(r"\s+", " ", s).strip()


def extract_skills(text: str, matchers) -> list[str]:
    text = re.sub(r"\s+", " ", (text or "").lower())
    return [name for name, rx in matchers if rx.search(text)]


def description_source(url: str):
    """(kind, api_url_or_board, posting_id) for postings whose description is publicly readable."""
    m = RE_GH.match(url or "") or RE_GH_EMBED.match(url or "")
    if m:
        eu, slug, pid = m.groups()
        return "gh", f"https://boards-api{eu or ''}.greenhouse.io/v1/boards/{slug}/jobs/{pid}", pid
    m = RE_LEVER.match(url or "")
    if m:
        eu, slug, pid = m.groups()
        return "lever", f"https://api{eu or ''}.lever.co/v0/postings/{slug}/{pid}", pid
    m = RE_ASHBY.match(url or "")
    if m:
        slug, pid = m.groups()
        slug = urllib.parse.quote(urllib.parse.unquote(slug), safe="")
        return "ashby", f"https://api.ashbyhq.com/posting-api/job-board/{slug}", pid.lower()
    return None


def description_text(kind: str, data, pid: str) -> str | None:
    if kind == "gh":
        return html_to_text(data.get("content"))
    if kind == "lever":
        parts = [data.get("descriptionPlain"), data.get("additionalPlain")]
        parts += [f"{x.get('text', '')} {html_to_text(x.get('content'))}" for x in data.get("lists") or []]
        return " ".join(p for p in parts if p)
    if kind == "ashby":
        for x in data.get("jobs", []):
            if str(x.get("id", "")).lower() == pid or pid in str(x.get("jobUrl", "")).lower():
                return x.get("descriptionPlain") or html_to_text(x.get("descriptionHtml"))
    return None


def add_skills(merged, cache: dict, matchers, max_fetch: int):
    """Set job['skills'] from the cache, fetching descriptions for up to max_fetch new postings."""
    todo = []
    for j in merged:  # merged is newest first, so the backlog fills newest postings first
        if j["id"] in cache:
            continue
        src = description_source(j.get("url"))
        if src:
            todo.append((j["id"], *src))
    todo = todo[:max_fetch]
    boards = {}  # one request per Ashby board, shared by its postings

    def work(item):
        jid, kind, api, pid = item
        if kind == "ashby":
            if api not in boards:
                boards[api] = fetch_json(api)
            data = boards[api]
        else:
            data = fetch_json(api)
        text = description_text(kind, data, pid)
        return jid, (extract_skills(text, matchers) if text else None)

    got = failed = 0
    # Ashby boards first and serially per board so each board is fetched once.
    ashby = [t for t in todo if t[1] == "ashby"]
    other = [t for t in todo if t[1] != "ashby"]
    with cf.ThreadPoolExecutor(max_workers=16) as ex:
        by_board = {}
        for t in ashby:
            by_board.setdefault(t[2], []).append(t)
        futs = [ex.submit(lambda items: [work(t) for t in items], items) for items in by_board.values()]
        futs += [ex.submit(lambda t: [work(t)], t) for t in other]
        for fut in cf.as_completed(futs):
            try:
                results = fut.result()
            except Exception:
                failed += 1  # retried on the next run
                continue
            for jid, skills in results:
                if skills is None:
                    failed += 1
                    continue
                cache[jid] = skills
                got += 1
    live = {j["id"] for j in merged}
    for k in [k for k in cache if k not in live]:
        del cache[k]
    for j in merged:
        if cache.get(j["id"]):
            j["skills"] = cache[j["id"]]
    log(f"[ok] skills: {got} new postings read, {failed} failed, {sum(1 for j in merged if j.get('skills'))} jobs with skills")


# -------------------------------------------------------------- pipeline


def job_id(j) -> str:
    key = f"{norm(j['company'])}|{norm(j['title'])}|{j['job_type']}"
    return hashlib.sha1(key.encode()).hexdigest()[:16]


SOURCE_RANK = {"Greenhouse": 0, "Lever": 0, "Ashby": 0, "SimplifyJobs GitHub": 1,
               "vanshb03 GitHub": 2, "speedyapply GitHub": 3}


def merge(jobs, first_seen):
    """Dedupe on company+title+job_type. Identical postings in several cities
    (e.g. 10 'Software Engineering Intern' reqs at one company) collapse into one
    row with all locations; the newest posting's link is kept."""
    groups = {}
    for j in jobs:
        jid = job_id(j)
        j["id"] = jid
        if not j.get("date_posted"):
            j["date_posted"] = first_seen.get(jid) or TODAY.isoformat()
        groups.setdefault(jid, []).append(j)
    out = []
    for jid, g in groups.items():
        # Best record: newest date, then most authoritative source.
        g.sort(key=lambda j: (j["date_posted"], -SOURCE_RANK.get(j["source"], 9)), reverse=True)
        best = dict(g[0])
        locs = []
        for j in g:
            for l in j["location"].split("; "):
                if l != "Unspecified" and l not in locs:
                    locs.append(l)
        best["location"] = "; ".join(locs[:8]) + (f" (+{len(locs) - 8} more)" if len(locs) > 8 else "") or "Unspecified"
        best["remote"] = any(j["remote"] for j in g)
        for f in ("season", "salary", "sponsorship"):
            if f not in best:
                v = next((j[f] for j in g if j.get(f)), None)
                if v:
                    best[f] = v
        tags = sorted({t for j in g for t in j.get("tags", [])})
        if tags:
            best["tags"] = tags
        srcs = sorted({j["source"] for j in g})
        if len(srcs) > 1:
            best["source"] = ", ".join(srcs)
        out.append(best)
    return out


FIELD_ORDER = ["id", "title", "company", "location", "remote", "job_type", "role_category", "url",
               "date_posted", "source", "season", "salary", "sponsorship", "tags", "skills", "active"]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=os.path.join(HERE, "..", "web", "data", "jobs.json"))
    ap.add_argument("--state", default=os.path.join(HERE, "state", "first_seen.json"))
    ap.add_argument("--companies", default=os.path.join(HERE, "companies.json"))
    ap.add_argument("--no-ats", action="store_true", help="skip company job board APIs")
    ap.add_argument("--skills-state", default=os.path.join(HERE, "state", "skills.json"))
    ap.add_argument("--skills-vocab", default=os.path.join(HERE, "..", "web", "data", "skills.json"))
    ap.add_argument("--max-desc-fetch", type=int, default=1500,
                    help="most new job descriptions to read per run (0 skips skill extraction)")
    ap.add_argument("--max-age-days", type=int, default=240,
                    help="drop postings older than this many days")
    args = ap.parse_args()

    tasks = [
        ("SimplifyJobs internships", src_github_json, (SIMPLIFY_INTERN, "internship", "SimplifyJobs GitHub")),
        ("SimplifyJobs new grad", src_github_json, (SIMPLIFY_NEWGRAD, "fulltime", "SimplifyJobs GitHub")),
        ("vanshb03 internships", src_github_json, (VANSH_INTERN, "internship", "vanshb03 GitHub")),
        ("vanshb03 new grad", src_github_json, (VANSH_NEWGRAD, "fulltime", "vanshb03 GitHub")),
    ]
    for url, jt, hint in SPEEDY:
        tasks.append((f"speedyapply {hint} {jt}", src_speedyapply, (url, jt, hint)))
    if not args.no_ats and os.path.exists(args.companies):
        with open(args.companies) as f:
            for c in json.load(f):
                tasks.append((f"{c['ats']}:{c['slug']}", ATS[c["ats"]], (c["company"], c["slug"])))

    jobs, stats, failed = [], {}, []
    with cf.ThreadPoolExecutor(max_workers=12) as ex:
        futs = {ex.submit(fn, *a): name for name, fn, a in tasks}
        for fut in cf.as_completed(futs):
            name = futs[fut]
            try:
                got = fut.result()
                stats[name] = len(got)
                jobs.extend(got)
            except Exception as e:  # one bad source must not kill the run
                failed.append(name)
                log(f"[warn] {name}: {type(e).__name__}: {e}")

    first_seen = {}
    if os.path.exists(args.state):
        with open(args.state) as f:
            first_seen = json.load(f)

    merged = merge(jobs, first_seen)
    cutoff = (TODAY - dt.timedelta(days=args.max_age_days)).isoformat()
    merged = [j for j in merged if j["date_posted"] >= cutoff]
    for j in merged:  # clamp future dates (timezone skew)
        j["date_posted"] = min(j["date_posted"], TODAY.isoformat())
        first_seen.setdefault(j["id"], j["date_posted"])
    merged.sort(key=lambda j: (j["date_posted"], j["company"].lower(), j["title"].lower()), reverse=True)

    skills_cache = {}
    if os.path.exists(args.skills_state):
        with open(args.skills_state) as f:
            skills_cache = json.load(f)
    if args.max_desc_fetch > 0 and os.path.exists(args.skills_vocab):
        try:
            add_skills(merged, skills_cache, load_skill_matchers(args.skills_vocab), args.max_desc_fetch)
        except Exception as e:  # skills are a bonus; never fail the feed over them
            log(f"[warn] skills: {type(e).__name__}: {e}")
    merged = [{k: j[k] for k in FIELD_ORDER if k in j} for j in merged]

    # Safety net: never overwrite a good feed with a near-empty one.
    if len(merged) < 200 and os.path.exists(args.out):
        log(f"[error] only {len(merged)} jobs collected; keeping previous feed")
        sys.exit(1)

    feed = {
        "generated_at": dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z"),
        "count": len(merged),
        "sources": dict(sorted(stats.items())),
        "failed_sources": sorted(failed),
        "jobs": merged,
    }
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    # One job per line so git stores small diffs between refreshes.
    jobs_out = feed.pop("jobs")
    head = json.dumps(feed, ensure_ascii=False, separators=(",", ":"))[:-1]
    with open(args.out, "w") as f:
        f.write(head + ',"jobs":[\n')
        f.write(",\n".join(json.dumps(j, ensure_ascii=False, separators=(",", ":")) for j in jobs_out))
        f.write("\n]}\n")
    # Keep state bounded: forget ids not seen for a year.
    keep_after = (TODAY - dt.timedelta(days=365)).isoformat()
    first_seen = {k: v for k, v in first_seen.items() if v >= keep_after}
    os.makedirs(os.path.dirname(os.path.abspath(args.state)), exist_ok=True)
    with open(args.state, "w") as f:
        json.dump(first_seen, f, sort_keys=True, indent=0)
    with open(args.skills_state, "w") as f:
        f.write("{\n" + ",\n".join(f"{json.dumps(k)}:{json.dumps(v)}" for k, v in sorted(skills_cache.items())) + "\n}\n")

    by = {}
    for j in merged:
        by[(j["job_type"], j["role_category"])] = by.get((j["job_type"], j["role_category"]), 0) + 1
    log(f"[ok] {len(merged)} jobs from {len(jobs)} raw postings; {len(failed)} sources failed")
    for k, v in sorted(by.items()):
        log(f"     {k[0]:10s} {k[1]:6s} {v}")


if __name__ == "__main__":
    main()
