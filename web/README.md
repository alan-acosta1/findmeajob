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

- **Resume match**: click **Add resume** (top right), upload a PDF or text file or paste it. Every job gets a
  match score from the skills it shares with the job description. Required skills count fully, nice-to-have ones
  half, generic ones (Git, Agile, testing) less, and a related skill you have (Java for Kotlin, AWS for GCP) earns
  half credit. `~` means no description was found, so the score is estimated from the title. Sort by best match and
  filter by minimum match. Click a score for details; the details box shows the full description.
- **Multiple resumes**: in the Resume box, **+ New resume** adds another (for example SWE and AI/ML), each with a
  name. The active one scores the jobs; switch with the picker at the top. AI ratings are kept per resume, so
  switching back brings them back. In the Tailor tab, **Save to my resumes** / **Save and use it** add a tailored
  version to the list, linked to its job, where you can rename, edit, export as PDF or delete it.
- **AI rating** (optional): in a job's match details (the description is filled in for you when the feed has it),
  - **Copy for Claude** (free) copies a prompt with your resume and the job and opens claude.ai to paste it.
  - **Rate with AI** gives a score, matched and missing skills, and tips. Each job is rated once and saved.
    Pick the engine under Resume › AI rating: **Ollama** (free, runs on your computer) or your own
    **Claude API key** (Claude Haiku 5.5, about $0.0005 a rating).
- **Tailor**: pick a rated job (or click **Tailor resume** in its details). **Tailor with AI** rewrites your resume
  for that job using the rating's tips, as a list of before/after changes you accept or reject one by one.
  The AI may only reword, reorder and emphasize what your resume already says; skills the job wants that
  your resume doesn't show are listed under "Consider adding (only if true)" instead. Changes that quote text
  not found in your resume are dropped. Copy the result or download it as .txt or .md. Each job keeps its own
  tailored version; your saved resume only changes if you click **Make this my main resume** (with undo).
  **Copy for Claude** does the same for free on claude.ai.
  **Instructions for the AI** (saved per job) steers it, for example "emphasize the robotics capstone, don't change
  Education"; the no-invented-facts rules still win. **Refine this version** reruns on the current result (your accepted
  changes and edits) with new instructions, so you can iterate; **Undo this refine** goes back one step.
  You can edit the result text, then click **PDF…** to preview it in a clean one-page resume layout (centered name,
  ruled section headings, bold role lines with dates on the right, bullets) and save it as a PDF through the browser's
  print window. The text stays real and selectable, so applicant tracking systems can read it. **PDF…** in the Resume
  box does the same for your saved resume.

## Setting up Ollama (free local AI ratings)
1. Install Ollama from https://ollama.com/download (Mac, Windows), or on Linux:
   `curl -fsSL https://ollama.com/install.sh | sh`
2. Download a model: `ollama pull qwen3.5:4b` (about 4 GB, runs on any recent Mac).
   16 GB+ of memory: `qwen3:8b` rates better. Enter the same name in the app's Model box.
3. Allow the site to call Ollama by setting `OLLAMA_ORIGINS` to the site's address
   (for this site, `https://alan-acosta1.github.io`; the app shows the exact value for wherever it is hosted):
   - Mac: in Terminal, stop any running Ollama with `pkill -f Ollama; pkill ollama`, then start it with
     `OLLAMA_ORIGINS="https://alan-acosta1.github.io" ollama serve` and leave that Terminal open while you use the site.
     Run both again after a reboot. "address already in use" means Ollama is still running (often the menu-bar
     app reopened): run the `pkill` line again, then `ollama serve`. (Quitting and reopening the menu-bar app
     doesn't reliably pick up the setting.)
   - Windows (PowerShell): `setx OLLAMA_ORIGINS "https://alan-acosta1.github.io"`, then quit Ollama from the tray and start it again.
   - Linux: `sudo systemctl edit ollama.service`, add
     `[Service]` and `Environment="OLLAMA_ORIGINS=https://alan-acosta1.github.io"`, then
     `sudo systemctl daemon-reload && sudo systemctl restart ollama`.
4. In the app, Resume › AI rating › Ollama › **Test connection**. If the browser asks to allow access to
   devices on your local network, allow it. In Chrome, if it still fails: the icon left of the address bar ›
   Site settings › Local network access › Allow, then reload. Chrome, Edge and Firefox work; Safari may block the call.

## Using your own Claude API key
Create a key at https://platform.claude.com/settings/keys (set a low spend limit), then paste it in
Resume › AI rating › Claude API key. The key is saved only in your browser's localStorage and sent only to
api.anthropic.com; it is never part of the site or this repository, so don't commit it anywhere.

## Data
Signed in (only when the site is served by `server/`): applications, hidden jobs and AI ratings are also saved to
your account in Postgres. See `server/README.md`.

Tracker data is saved in the browser (localStorage key `findmeajob.v1`), so it's per browser/device.
Use Backup / Restore to move it. The resume (`findmeajob.resume`) and AI settings, key and saved ratings
(`findmeajob.ai`) tailored versions (`findmeajob.tailored`) and the resume library (`findmeajob.resumes`) are kept in the same browser storage, separate from backups. Each application keeps its own copy of the job's details, so it stays
even after the posting leaves the feed.

## Feed schema
`{ generated_at, jobs: [{ id, title, company, location, remote?, job_type: "internship"|"fulltime",
role_category: "swe"|"ai_ml"|"data"|"other", url, date_posted: "YYYY-MM-DD", source, season?, salary?,
sponsorship?, tags?, skills?, skills_pref?, has_desc?, active? }] }`. `skills` lists required skills found in
the posting's description and `skills_pref` the nice-to-have ones; the vocabulary, weights and related-skill groups
are in `data/skills.json`. Descriptions themselves live in `data/desc/<first 2 characters of id>.json`
(`{ id: text }`), so the main feed stays small and the site loads a description only when you open a job.
