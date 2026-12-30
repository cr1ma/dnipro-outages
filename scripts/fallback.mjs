// Fill data/dnipro.json from a backup source when the DTEK page could not be parsed.
// Runs after parse_fact.js and does nothing if that run succeeded, so DTEK stays the primary source.
// Usage:
//   node scripts/fallback.mjs [data/dnipro.json]
//
// Env:
//   GITHUB_TOKEN   # optional, only raises the api.github.com rate limit
//
// Source: https://github.com/chaichuk/UA-power-outages-monitor collects the same DTEK schedule
// and commits it to GitHub every 5 minutes. A region it failed to read is absent from its file, which
// happens about once an hour, so earlier runs are tried too while they are fresh enough.
//
// Notes:
// - Only `fact` is replaced. The source has no weekly template, so the last DTEK `preset` is kept.
// - The source does not publish DTEK's own update time, so `fact.update` is null.
// - Nothing is guessed: a stale, incomplete or malformed schedule is rejected and the error status stays.
// - Always exits 0.

import crypto from 'node:crypto';
import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

const REPO = 'chaichuk/UA-power-outages-monitor';
const FILE = 'artifacts/last-message.json';
// The DTEK page first, then YASNO, the supplier's copy of the same operator's schedule
const REGIONS = ['dnipropetrovska-oblast', 'dnipro-dnem'];
// Titles used by the source's main collector and by its cloud standby
const RUN_COMMIT = /^(Update last-message\.json|failover: )/;
const MAX_AGE_MS = 30 * 60_000;
const TIMEOUT_MS = 20_000;
const ATTEMPTS = 3;

const kyivFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Kyiv', hourCycle: 'h23',
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
});

function kyivParts(ms) {
  const p = Object.fromEntries(kyivFormat.formatToParts(ms).map(({ type, value }) => [type, value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}

function nextDate(date) {
  return new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
}

// Unix seconds of Kyiv midnight, the day key DTEK uses (UTC+2 in winter, UTC+3 in summer)
function kyivMidnight(date) {
  for (const offset of [2, 3]) {
    const ms = Date.parse(`${date}T00:00:00Z`) - offset * 3_600_000;
    const kyiv = kyivParts(ms);
    if (kyiv.date === date && kyiv.time === '00:00') return ms / 1000;
  }
  throw new Error(`Cannot resolve Kyiv midnight for ${date}`);
}

// 48 half-hour slots (1 = on, 2 = off) -> DTEK's 24 hourly values
function toHours(slots, label) {
  const hours = {};
  for (let h = 0; h < 24; h++) {
    const hh = String(h).padStart(2, '0');
    const pair = `${slots?.[`${hh}:00`]}${slots?.[`${hh}:30`]}`;
    const value = { 11: 'yes', 22: 'no', 21: 'first', 12: 'second' }[pair];
    if (!value) throw new Error(`Unknown state for ${label} at ${hh}:00`);
    hours[h + 1] = value;
  }
  return hours;
}

function readDay(schedule, date) {
  const groups = Object.keys(schedule).sort();
  if (!groups.length || !groups.every(g => /^\d+\.\d+$/.test(g))) throw new Error('Unexpected groups');
  return Object.fromEntries(groups.map(g => [`GPV${g}`, toHours(schedule[g][date], `${g} on ${date}`)]));
}

function buildFact(schedule, now) {
  const today = kyivParts(now).date;
  const tomorrow = nextDate(today);
  const todayKey = kyivMidnight(today);
  const data = { [todayKey]: readDay(schedule, today) };
  if (Object.values(schedule).some(days => Object.hasOwn(days, tomorrow))) {
    try {
      data[kyivMidnight(tomorrow)] = readDay(schedule, tomorrow);
    } catch (e) {
      console.warn(`[WARN] Tomorrow is incomplete and was left out: ${e.message}`);
    }
  }
  return { data, update: null, today: todayKey };
}

async function getJson(url, headers = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'dnipro-outages', ...headers },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
      return await res.json();
    } catch (e) {
      if (attempt >= ATTEMPTS) throw e;
      console.warn(`[WARN] Attempt ${attempt}/${ATTEMPTS} failed: ${e.message}`);
      await new Promise(r => setTimeout(r, 1000 * attempt));
    }
  }
}

// Collector runs that are fresh enough, newest first
async function listRuns(now) {
  // The file has no timestamp and may stay the same for hours, but every collector run leaves
  // a commit (an empty one if nothing changed), so such commits tell how fresh it is.
  const token = process.env.GITHUB_TOKEN;
  const commits = await getJson(
    `https://api.github.com/repos/${REPO}/commits?per_page=20`,
    token ? { Authorization: `Bearer ${token}` } : {},
  );
  return commits
    .filter(c => RUN_COMMIT.test(c.commit.message) && /^[0-9a-f]{40}$/.test(c.sha))
    .map(c => ({ sha: c.sha, updatedAt: Date.parse(c.commit.committer.date) }))
    .filter(run => now - run.updatedAt <= MAX_AGE_MS)
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

// Use the newest run that has a complete schedule for today
export async function fallback(record, now) {
  const runs = await listRuns(now);
  if (!runs.length) throw new Error(`No collector run in the last ${MAX_AGE_MS / 60_000} min`);
  for (const { sha, updatedAt } of runs) {
    // Reading the file at an exact commit also avoids the raw CDN cache
    const body = await getJson(`https://raw.githubusercontent.com/${REPO}/${sha}/${FILE}`);
    try {
      return applyFallback(record, { body, updatedAt }, now);
    } catch (e) {
      console.warn(`[WARN] Run ${new Date(updatedAt).toISOString()} skipped: ${e.message}`);
    }
  }
  throw new Error(`None of ${runs.length} recent runs is usable`);
}

function pickFact(body, now) {
  for (const id of REGIONS) {
    const region = body?.regions?.find(r => r.cpu === id);
    if (!region) {
      console.warn(`[WARN] ${id}: not in the backup source`);
      continue;
    }
    try {
      return { id, fact: buildFact(region.schedule ?? {}, now) };
    } catch (e) {
      console.warn(`[WARN] ${id}: ${e.message}`);
    }
  }
  throw new Error('No usable schedule for today');
}

export function applyFallback(record, { body, updatedAt }, now) {
  const age = now - updatedAt;
  if (age > MAX_AGE_MS) throw new Error(`Backup is stale: ${Math.round(age / 60_000)} min old`);

  const { id, fact } = pickFact(body, now);
  const sameDay = Number(record.fact?.today) === fact.today;
  const unchanged = sameDay && isDeepStrictEqual(record.fact.data, fact.data);

  // A run older than the stored data may still hold the previous version of the schedule
  const storedAt = Date.parse(record.meta?.source?.updatedAt ?? record.lastUpdated);
  if (sameDay && !unchanged && updatedAt <= storedAt) {
    throw new Error('Backup is older than the stored data');
  }

  const at = new Date(now).toISOString();
  const reason = record.lastUpdateStatus?.message;
  const result = {
    ...record,
    lastUpdated: at,
    lastUpdateStatus: {
      ...record.lastUpdateStatus,
      status: 'fallback',
      ok: true,
      code: 200,
      message: `DTEK unavailable (${reason}), schedule taken from ${REPO}`,
      at,
    },
  };
  // Same schedule: keep the stored copy with its real `fact.update` and hash, so nothing is re-committed
  if (unchanged) return { result, id, unchanged };

  result.fact = fact;
  result.meta = {
    ...record.meta,
    contentHash: crypto.createHash('sha256')
      .update(`${JSON.stringify(fact)}|${JSON.stringify(record.preset)}`).digest('hex'),
    source: {
      name: REPO,
      url: `https://github.com/${REPO}`,
      region: id,
      updatedAt: new Date(updatedAt).toISOString(),
    },
  };
  return { result, id, unchanged };
}

async function main() {
  const file = process.argv[2] || 'data/dnipro.json';
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (record.lastUpdateStatus?.ok) {
    console.log('[INFO] DTEK data is fine, fallback not needed');
    return;
  }
  const { result, id, unchanged } = await fallback(record, Date.now());
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(result, null, 2));
  fs.renameSync(`${file}.tmp`, file);
  const days = Object.entries(result.fact.data).map(([k, g]) => `${kyivParts(k * 1000).date}: ${Object.keys(g).length} groups`);
  console.log(`[OK] Fallback ${REPO} (${id}), schedule ${unchanged ? 'unchanged' : 'updated'}; ${days.join(', ')}`);
}

if (import.meta.main ?? process.argv[1]?.endsWith('fallback.mjs')) {
  try {
    await main();
  } catch (e) {
    console.warn(`[WARN] Fallback not applied: ${e.message}`);
  }
}
