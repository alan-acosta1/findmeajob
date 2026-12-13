# findmeajob web app

Static site (no build step): `index.html`, `styles.css`, `app.js`, and the feed at `data/jobs.json`.

## Run locally
    cd web && python3 -m http.server 8000
Then open http://localhost:8000. (Opening index.html as a file won't load the feed.)

## Host
Serve the `web/` folder with GitHub Pages. The scraper's scheduled GitHub Action rewrites
`web/data/jobs.json`; the page re-reads it on load and every 30 minutes while open.

## Features
- **Jobs**: newest first, grouped by day, NEW badge for the last 24h. Filter by Internship / Full time,
  SWE / AI-ML / Data / Other, posted-within, and search. "Apply" opens the posting; "Mark applied"
  confirms and moves it to Applied. "Hide" removes jobs you're not interested in (undo available).
- **Applied**: status (Applied, Online assessment, Phone screen, Interviewing, Final round, Offer,
  Rejected, No response, Withdrawn) changeable inline, applied date, next step + date (highlighted
  when due), contact/referral, resume version, notes, status history. Count tiles double as filters.
  Add jobs found elsewhere, export CSV, back up / restore as JSON.

## Data
Tracker data is saved in the browser (localStorage key `findmeajob.v1`), so it's per browser/device.
Use Backup / Restore to move it. Each application keeps its own copy of the job's details, so it stays
even after the posting leaves the feed.

## Feed schema
`{ generated_at, jobs: [{ id, title, company, location, remote?, job_type: "internship"|"fulltime",
role_category: "swe"|"ai_ml"|"data"|"other", url, date_posted: "YYYY-MM-DD", source, season?, salary?,
sponsorship?, tags?, active? }] }`
