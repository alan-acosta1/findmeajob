# findmeajob

A personal job board for SWE / AI-ML / data **summer internships** and **new grad full-time** roles, plus an application tracker.

- `web/`: the site (job board + "Applied" tracker + resume match scores and optional AI ratings; see `web/README.md`). Open it through any static server, e.g. `python3 -m http.server -d web`, then visit http://localhost:8000.
- `web/data/jobs.json`: the job feed, newest first. Rebuilt every 6 hours by GitHub Actions.
- `pipeline/scrape.py`: the feed builder (Python standard library only).
- `pipeline/companies.json`: company job boards pulled directly via public Greenhouse / Lever / Ashby APIs. Add `{"company": "...", "ats": "greenhouse|lever|ashby", "slug": "..."}` entries to cover more companies (the slug is the name in the board URL, e.g. `boards.greenhouse.io/<slug>`).

## Sources
- SimplifyJobs internship and new grad lists (GitHub)
- vanshb03 internship and new grad lists (GitHub)
- speedyapply SWE and AI college job lists (GitHub, USA)
- Company job boards in `pipeline/companies.json`

## Refreshing
- Automatic: `.github/workflows/refresh-jobs.yml` runs every 6 hours and commits the new feed.
- Manual: Actions tab -> "Refresh job feed" -> Run workflow, or locally `python3 pipeline/scrape.py`.

## Feed format
`{"generated_at", "count", "sources", "failed_sources", "jobs": [...]}`; each job has
`id, title, company, location, remote, job_type ("internship"|"fulltime"), role_category ("swe"|"ai_ml"|"data"), url, date_posted (YYYY-MM-DD), source, active` and optionally `season, salary, sponsorship, tags, skills`.
`skills_pref, has_desc` too. `pipeline/descriptions.py` reads each posting's public description once: Greenhouse, Lever, Ashby, Workday, SmartRecruiters and Workable through their JSON APIs, and other sites (including go.vansh.nyc short links) through the schema.org JobPosting data on the page. Text goes to `web/data/desc/*.json`; required and nice-to-have skills (vocabulary `web/data/skills.json`) go on the job. `pipeline/state/descriptions.json` remembers what was read, so each refresh only fetches new postings (up to 2,500 a run) and retries a dead end at most 3 times.
`id` is stable across refreshes (hash of company + title + job type), so tracker entries stay linked.
