# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

`dnipro-outages` (a trimmed fork of `Baskerville42/outage-data-ua`, MIT) collects the planned/emergency outage schedules of the Dnipro power-distribution operator (DTEK) and stores them as JSON in `data/dnipro.json`. Only the `dnipro` region is in scope. Docs, README and user-facing strings are in Ukrainian; code comments are in English. Plain Node.js (>=22; CI uses Node 26), no build step, no linter, no tests. The only dependency is `playwright` (Chromium), used only by the manual `fetch`; CI installs nothing.

## Commands

```sh
npm run collect   # what CI runs: other sources -> data/dnipro.json, no dependencies

# Manual, from a machine DTEK lets in; the only way to refresh `preset`
npm ci
npx playwright install --with-deps chromium
npm run fetch   # https://www.dtek-dnem.com.ua/ua/shutdowns -> outputs/dnipro.html (gitignored)
npm run parse   # outputs/dnipro.html -> data/dnipro.json
```

The source URL is hardcoded in `scripts/fetch.mjs`; no secrets are needed.

## Architecture

Pipeline: **collect → commit**, run by `.github/workflows/scheduled.yml` (triggered only via `workflow_dispatch`: an external cron calls the dispatch API every 5 minutes with a fine-grained token, because GitHub's built-in `schedule` never fired reliably — don't re-add a `schedule:` trigger). A single job runs `scripts/collect.mjs`, then commits `data/dnipro.json` to `main` only if `scripts/has_changes.mjs` reports a meaningful change (`meta.contentHash` or `lastUpdateStatus.ok` differ from `HEAD`); `lastUpdated` and attempt counters alone never trigger a commit. `data/` is committed by the bot — don't hand-edit it as part of code changes.

- **Fetch** (`scripts/fetch.mjs`, manual only): headless Chromium (uk-UA locale, Europe/Kyiv timezone) to get past anti-bot/WAF. HTML is "suspect" and retried if it is too small or lacks the `DisconSchedule.fact` / `DisconSchedule.preset` markers. Failures never fail the job.
- **Parse** (`scripts/parse_fact.js`, CommonJS, manual only): extracts the `DisconSchedule.fact` and `DisconSchedule.preset` JS objects. `fact`/`preset` are stored **as-is**, without normalization. `meta.contentHash` hashes only fact+preset. The "Шановні клієнти!" banner (`.m-attention__text`) is deliberately not parsed: the operator edits its text several times a day without changing the schedule, so it would only produce noise commits. On a parse error, only `lastUpdateStatus` is updated (e.g. 422 for a WAF page, 404 if the HTML file is missing) and previous `fact`/`preset` are kept. The parser always exits 0. Empty-record schema: `emptyRecord()` in `parse_fact.js`.
- **Collect** (`scripts/collect.mjs`): DTEK's page is not read in CI, because its WAF has blocked GitHub Actions since 2026-12-29. Takes today/tomorrow from `chaichuk/UA-power-outages-monitor`, or from YASNO's public API if that has nothing usable, replaces only `fact`. The output must keep exactly the format of a successful DTEK parse (`status: "parsed"`, `message: null`, no extra keys), because consumers depend on it; the source used is only in the run log. `fact.update` is the source's own time in DTEK's format, usually a few minutes later than DTEK's. If the schedule equals the stored one, `fact` and `contentHash` are kept so nothing is re-committed. The collector's freshness comes from its run commits (often empty), not from the file's own last change. About once an hour a run lacks Dnipro, so the newest usable run within 30 minutes is taken. YASNO answers live, so an old `updatedOn` only means no change since; it has no hours during emergency outages. Stale, incomplete (any stored group missing) or malformed data is rejected; if no source is usable, only `lastUpdateStatus` changes (`error`, 422).

## Data-handling invariants

- Missing fact data is **not** "power on"; never fill in or infer missing days/groups.
- "Tomorrow" is the next Kyiv calendar day (DST-aware). It must never fall back to today or another available date. Never relabel yesterday's data as today's.
- Keep the source's `fact.update`/`updateFact` timestamp distinct from the snapshot's `lastUpdated`.
- Date logic must not depend on host timezone.
