// Fetch the DTEK Dnipro shutdowns page using a real headless browser (Playwright) to bypass anti-bot/WAF.
// Retries when anti-bot returns a lightweight placeholder page without schedule data.
// Usage:
//   node scripts/fetch.mjs        # writes outputs/dnipro.html
//
// Env overrides:
//   MAX_FETCH_RETRY=3           # attempts (default 3)
//   MIN_HTML_BYTES=1500         # minimal acceptable HTML size (default 1500)
//   FETCH_BACKOFF_MS=2000       # base backoff in ms (default 2000)
//
// Notes:
// - Requires: Node.js 18+, Playwright (Chromium): `npx playwright install --with-deps chromium`
// - On failure it still saves whatever HTML it got, so the parser can record the error status.

import fs from 'node:fs/promises';
import path from 'node:path';

const URL = 'https://www.dtek-dnem.com.ua/ua/shutdowns';
const OUT_FILE = path.join('outputs', 'dnipro.html');

let chromium;
try {
  ({ chromium } = await import('playwright'));
} catch (err) {
  console.error('[ERROR] Playwright is not installed. Install with: npm ci && npx playwright install --with-deps chromium');
  process.exit(2);
}

const MAX_RETRY = Number(process.env.MAX_FETCH_RETRY || 3);
const MIN_BYTES = Number(process.env.MIN_HTML_BYTES || 1500);
const BACKOFF_MS = Number(process.env.FETCH_BACKOFF_MS || 2000);

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function isSuspectHtml(html) {
  if (!html) return true;
  // Heuristic: anti-bot pages are very small and do not contain the expected markers
  const hasMarkers = html.includes('DisconSchedule.fact') && html.includes('DisconSchedule.preset');
  return html.length < MIN_BYTES || !hasMarkers;
}

async function backoff(attempt) {
  if (attempt < MAX_RETRY) {
    await sleep(BACKOFF_MS * attempt + Math.floor(Math.random() * 400));
  }
}

async function fetchWithRetry(ctx) {
  let lastHtml = '';
  for (let attempt = 1; attempt <= MAX_RETRY; attempt++) {
    const page = await ctx.newPage();
    try {
      console.log(`[INFO] (PW) Attempt ${attempt}/${MAX_RETRY} url=${URL}`);
      await page.goto(URL, { waitUntil: 'networkidle', timeout: 120_000 });
      // Small extra wait to let client-side scripts settle if any
      await page.waitForTimeout(500);
      const html = await page.content();
      lastHtml = html;
      if (!isSuspectHtml(html)) {
        return { ok: true, html, bytes: html.length, attempt };
      }
      const reason = `${html.length} bytes${html.length < MIN_BYTES ? ' < MIN_HTML_BYTES' : ''}${html.includes('DisconSchedule.fact') ? '' : ', missing DisconSchedule.fact'}${html.includes('DisconSchedule.preset') ? '' : ', missing DisconSchedule.preset'}`;
      console.warn(`[WARN] (PW) Suspect HTML on attempt ${attempt}/${MAX_RETRY}: ${reason}`);
      await backoff(attempt);
    } catch (e) {
      console.warn(`[WARN] (PW) Error on attempt ${attempt}/${MAX_RETRY}: ${e?.message || e}`);
      await backoff(attempt);
    } finally {
      await page.close();
    }
  }
  return { ok: false, html: lastHtml, bytes: lastHtml.length, attempt: MAX_RETRY };
}

await fs.mkdir(path.dirname(OUT_FILE), { recursive: true });

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({
  userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
  locale: 'uk-UA',
  timezoneId: 'Europe/Kyiv',
});

const res = await fetchWithRetry(context);
if (res.ok) {
  await fs.writeFile(OUT_FILE, res.html);
  console.log(`[OK] (PW) Saved ${OUT_FILE} (${res.bytes} bytes)`);
} else {
  // Save whatever we could fetch for diagnostics; the parser will record the error status
  await fs.writeFile(OUT_FILE, res.html || '<!-- empty -->');
  console.warn(`[WARN] (PW) Saved suspect HTML after ${res.attempt} attempts (${res.bytes} bytes)`);
}

await browser.close();
