# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

`dnipro-outages` (a trimmed fork of `Baskerville42/outage-data-ua`, MIT) scrapes the public page of the Dnipro power-distribution operator for planned/emergency outage schedules and stores them as JSON in `data/dnipro.json`. Only the `dnipro` region is in scope. Docs, README and user-facing strings are in Ukrainian; code comments are in English. Plain Node.js (>=18), no build step, no linter, no tests. The only dependency is `playwright` (Chromium).

## Commands

```sh
npm ci
npx playwright install --with-deps chromium   # needed for fetch

# Pipeline stages (normally run by CI)
npm run fetch   # https://www.dtek-dnem.com.ua/ua/shutdowns -> outputs/dnipro.html (gitignored)
npm run parse   # outputs/dnipro.html -> data/dnipro.json
```

The source URL is hardcoded in `scripts/fetch.mjs`; no secrets are needed.

## Architecture

Pipeline: **fetch → parse**, orchestrated by `.github/workflows/scheduled.yml` (triggered only via `workflow_dispatch`: an external cron calls the dispatch API every 5 minutes with a fine-grained token, because GitHub's built-in `schedule` never fired reliably — don't re-add a `schedule:` trigger; runs on `ubuntu-24.04` because Playwright 1.56 can't install Chromium on `ubuntu-latest`/26.04). A single job fetches and parses the Dnipro page, then commits `data/dnipro.json` to `main` only if `scripts/has_changes.mjs` reports a meaningful change (`meta.contentHash` or `lastUpdateStatus.ok` differ from `HEAD`); `lastUpdated` and attempt counters alone never trigger a commit. `data/` is committed by the bot — don't hand-edit it as part of code changes.

- **Fetch** (`scripts/fetch.mjs`): headless Chromium (uk-UA locale, Europe/Kyiv timezone) to get past anti-bot/WAF. HTML is "suspect" and retried if it is too small or lacks the `DisconSchedule.fact` / `DisconSchedule.preset` markers. Failures never fail the job.
- **Parse** (`scripts/parse_fact.js`, CommonJS): extracts the `DisconSchedule.fact` and `DisconSchedule.preset` JS objects. `fact`/`preset` are stored **as-is**, without normalization. `meta.contentHash` hashes only fact+preset. The "Шановні клієнти!" banner (`.m-attention__text`) is deliberately not parsed: the operator edits its text several times a day without changing the schedule, so it would only produce noise commits. On a parse error, only `lastUpdateStatus` is updated (e.g. 422 for a WAF page, 404 if the HTML file is missing) and previous `fact`/`preset` are kept. The parser always exits 0. Empty-record schema: `emptyRecord()` in `parse_fact.js`.

## Data-handling invariants

- Missing fact data is **not** "power on"; never fill in or infer missing days/groups.
- "Tomorrow" is the next Kyiv calendar day (DST-aware). It must never fall back to today or another available date. Never relabel yesterday's data as today's.
- Keep the source's `fact.update`/`updateFact` timestamp distinct from the snapshot's `lastUpdated`.
- Date logic must not depend on host timezone.
